/**
 * A lock the windows of one profile share.
 *
 * The device list is one secret, and the secret storage has no
 * compare-and-swap: two windows that change it at the same moment can
 * overwrite each other. The lock is what keeps them apart.
 *
 * ## Generations
 *
 * The lock is a directory, `<name>.lock.d`, of numbered **generations**. A
 * generation is a file named by its number that says who took it — the
 * process, when, and the boot it was started in. It is published whole: the
 * content is written under a name of its own and then hard-linked into place,
 * so a reader never sees half of it. The **newest** generation is the lock:
 *
 *  - it is **held** while its holder is alive and has not let it go;
 *  - it is **free** once its holder has let it go — a `<n>.released` file
 *    beside it — or once the holder is gone: its process is not alive, or it
 *    belongs to an earlier boot.
 *
 * A window takes a free lock by creating the **next** generation with a hard
 * link, which fails when the file is already there. So exactly one window
 * wins each generation — and **nothing is ever removed to take the lock**. A
 * generation whose holder died is not deleted and made again; it is followed
 * by the next one. There is no "check, then delete" anywhere, so no window
 * can delete a lock another window has just taken.
 *
 * A holder that is alive is never followed, however long it holds the lock:
 * a window that is waiting for the secret storage is slow, not gone, and
 * following it would let two windows write at once. While a generation is
 * held, no newer one can be made — making one needs the newest to be free.
 *
 * **Following needs proof.** A generation is followed only on positive
 * evidence: its release mark, a holder process that the system says does
 * not exist, a holder from an earlier boot, or content that is not a lock
 * record at all. A generation that cannot be **read** — a permission
 * problem, an I/O error — proves nothing, and the window waits.
 *
 * **A release that could not be written is not lost.** The window
 * remembers it and writes the mark again on its next attempt; until then
 * it treats its own generation as let go, so that it cannot lock itself
 * out, while the other windows wait for the mark as they should.
 *
 * The boot is the one the **operating system** names (`currentBootId`), never
 * one derived from the wall clock: a clock that is corrected — by NTP, or by
 * hand — must not make a live holder look as if it belonged to another boot.
 * Where the system names no boot, only the holder's process decides.
 *
 * ## Fencing
 *
 * The holder checks that its generation is still the newest before it
 * writes anything ({@link StoreLock.owns}). With the rules above a live
 * holder is never followed, so the check fails only when this window was
 * taken for gone — and then it has not written anything yet.
 *
 * ## Tidying
 *
 * The holder of generation `n` removes the generations below `n`: they are
 * of no use to anybody once a newer one exists. A window that read the
 * directory while it was being tidied may count too low and make a
 * generation below the newest; it checks, after the link, that its
 * generation **is** the newest, and lets it go otherwise.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';

/** How long a window waits for the lock between tries. */
const LOCK_RETRY_MS = 25;

/** How many times a window tries before it gives up. */
const LOCK_MAX_ATTEMPTS = 400;

/** A generation's file name: its number. */
const GENERATION = /^[0-9]{1,15}$/;

/** A generation's "let go" mark. */
const RELEASED = /^([0-9]{1,15})\.released$/;

/** A file being published: `tmp.<pid>.<random>`. */
const TEMPORARY = /^tmp\.([0-9]+)\.[0-9a-f]+$/;

/** What a generation says about its holder. */
interface LockOwner {
  pid: number;
  taken: number;
  /** The boot the holder was started in — empty when it is not known. */
  boot: string;
}

/** What reading a generation found. */
type OwnerRead =
  /** A lock record. */
  | { kind: 'owner'; owner: LockOwner }
  /** The file is not there: it was tidied away, so a newer one exists. */
  | { kind: 'gone' }
  /** The file is there and is not a lock record — not one of ours. */
  | { kind: 'rubbish' }
  /** The file could not be read: nothing is known about its holder. */
  | { kind: 'unknown'; error: unknown };

/**
 * A lock over one directory in the extension's global storage.
 *
 * One lock per name, so that the device list and anything else that needs
 * one do not wait for each other.
 */
export class StoreLock {
  private readonly _dir: string;
  /** The generation we hold. */
  private _held?: number;
  /** Generations this window let go whose release mark could not be written. */
  private readonly _pendingRelease = new Set<number>();
  /** Where the lock's own lines go. */
  private readonly _log?: (line: string) => void;
  /** The boot this window runs in — read when the lock is first taken. */
  private _boot = '';
  /** Where the boot comes from: the operating system, or a test. */
  private readonly _bootId: () => Promise<string>;

  /**
   * Called just before a generation whose holder is gone is followed.
   *
   * A seam for the tests: it is where a waiter can be paused between
   * deciding that the holder is gone and making the next generation, so
   * that the race with another window doing the same can be exercised
   * deterministically.
   */
  private readonly _onBeforeTakeover?: () => Promise<void> | void;

  constructor(directory: string, name: string, options: StoreLockOptions = {}) {
    this._dir = path.join(directory, `${name}.lock.d`);
    this._onBeforeTakeover = options.onBeforeTakeover;
    this._bootId = options.bootId ?? currentBootId;
    this._log = options.log;
  }

  /** The directory the generations live in. */
  public get directory(): string {
    return this._dir;
  }

  /** The generation this window holds, if any. */
  public get generation(): number | undefined {
    return this._held;
  }

  /**
   * Take the lock, and wait for it if another window holds it.
   *
   * Throws when the lock could not be taken — the caller must not write
   * without it.
   */
  public async acquire(): Promise<void> {
    if (this._held !== undefined) return;
    fs.mkdirSync(this._dir, { recursive: true });
    this._boot = await this._bootId();
    // A release that could not be written before is written now.
    for (const n of [...this._pendingRelease]) this._writeRelease(n);

    for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
      const newest = this._newest();
      if (newest > 0) {
        const state = this._state(newest);
        if (state === 'held' || state === 'unknown') {
          await sleep(LOCK_RETRY_MS);
          continue;
        }
        if (state === 'gone') {
          // Tidied away while we looked: a newer generation exists.
          continue;
        }
        if (state === 'abandoned') await this._onBeforeTakeover?.();
      }

      const next = newest + 1;
      if (!this._publish(next)) {
        // Another window made that generation first. Look again.
        continue;
      }
      // Ours — if it is the newest. A window that read the directory while
      // it was being tidied may have counted too low, and a generation below
      // the newest is not the lock.
      if (this._newest() !== next) {
        this._writeRelease(next);
        continue;
      }
      this._held = next;
      this._tidy(next);
      return;
    }
    throw new Error(`the lock (${this._dir}) could not be taken`);
  }

  /**
   * Whether the lock is still ours.
   *
   * A lock that was followed is not a lock. A window that checks before it
   * writes has not lost anything yet.
   */
  public owns(): boolean {
    if (this._held === undefined) return false;
    try {
      return this._newest() === this._held && !this._isReleased(this._held);
    } catch {
      return false;
    }
  }

  /**
   * Give the lock back.
   *
   * Returns false when the release mark could not be written. The lock is
   * let go in this window either way; the mark is written again on the next
   * attempt, and the other windows wait for it until then.
   */
  public release(): boolean {
    const held = this._held;
    this._held = undefined;
    if (held !== undefined) this._pendingRelease.add(held);
    // Every release this window still owes is written — the one just made,
    // and any whose mark could not be written before.
    let written = true;
    for (const n of [...this._pendingRelease]) {
      if (!this._writeRelease(n)) written = false;
    }
    return written;
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /** The newest generation in the directory — 0 when there is none. */
  private _newest(): number {
    let newest = 0;
    for (const name of fs.readdirSync(this._dir)) {
      if (!GENERATION.test(name)) continue;
      const n = Number.parseInt(name, 10);
      if (n > newest) newest = n;
    }
    return newest;
  }

  /**
   * Where a generation stands.
   *
   *  - `released` — its release mark is there (or this window owes one it
   *    could not write); the next generation may be made.
   *  - `gone` — the file is not there: it was tidied away because a newer
   *    generation exists, and the caller looks again.
   *  - `abandoned` — positive evidence that nobody holds it: a holder process
   *    the system says does not exist (`ESRCH`), a holder from another known
   *    boot, or content that is not a lock record at all (ours are published
   *    whole, so that is not one of ours).
   *  - `unknown` — the file is there and could not be read. That proves
   *    nothing about the holder, and the caller **waits**.
   *  - `held` — a live holder; the caller waits.
   */
  private _state(n: number): 'held' | 'released' | 'abandoned' | 'gone' | 'unknown' {
    // Our own generation, let go though its mark could not be written.
    if (this._pendingRelease.has(n)) return 'released';
    if (this._isReleased(n)) return 'released';
    const read = this._readOwner(n);
    switch (read.kind) {
      case 'gone':
        return 'gone';
      case 'rubbish':
        return 'abandoned';
      case 'unknown':
        this._log?.(
          `the lock's generation ${n} could not be read — waiting: ${String(read.error)}`,
        );
        return 'unknown';
      case 'owner':
        return this._isAbandoned(read.owner) ? 'abandoned' : 'held';
    }
  }

  /**
   * Make a generation: publish our record under it.
   *
   * Returns false when the generation is already there — another window
   * made it first.
   */
  private _publish(n: number): boolean {
    const temp = path.join(this._dir, `tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    fs.writeFileSync(temp, `${process.pid}\n${Date.now()}\n${this._boot}\n`, 'utf8');
    try {
      fs.linkSync(temp, path.join(this._dir, String(n)));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw new Error(`the lock could not be taken (${this._dir}): ${String(err)}`);
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {
        // A leftover file is litter; the holder tidies it.
      }
    }
  }

  /**
   * Mark a generation as let go.
   *
   * A mark that cannot be written is remembered and written again on the
   * next attempt: without it the other windows wait for this one's process
   * to end.
   */
  private _writeRelease(n: number): boolean {
    try {
      fs.writeFileSync(path.join(this._dir, `${n}.released`), '', 'utf8');
      this._pendingRelease.delete(n);
      return true;
    } catch (err) {
      this._pendingRelease.add(n);
      this._log?.(
        `the lock's generation ${n} could not be marked as let go — it is tried again: ${String(err)}`,
      );
      return false;
    }
  }

  private _isReleased(n: number): boolean {
    return fs.existsSync(path.join(this._dir, `${n}.released`));
  }

  /**
   * Remove what nobody needs any more: the generations below ours, and the
   * files of windows that died while publishing.
   *
   * Only what is **older** than our generation is removed, and only after
   * ours is in place: the newest generation is never removed, so the number
   * of the lock never goes back.
   */
  private _tidy(held: number): void {
    let names: string[];
    try {
      names = fs.readdirSync(this._dir);
    } catch {
      return;
    }
    for (const name of names) {
      let remove = false;
      if (GENERATION.test(name)) {
        remove = Number.parseInt(name, 10) < held;
      } else {
        const released = RELEASED.exec(name);
        if (released) {
          remove = Number.parseInt(released[1] ?? '', 10) < held;
        } else {
          const temporary = TEMPORARY.exec(name);
          if (temporary) remove = !processIsAlive(Number.parseInt(temporary[1] ?? '', 10));
        }
      }
      if (!remove) continue;
      try {
        fs.unlinkSync(path.join(this._dir, name));
      } catch {
        // Another window tidied it first.
      }
    }
  }

  /**
   * Who holds a generation.
   *
   * Only a missing file and content that is not a lock record are treated as
   * facts; any other failure to read is reported as **unknown** — it proves
   * nothing about the holder, and the caller waits.
   */
  private _readOwner(n: number): OwnerRead {
    let content: string;
    try {
      content = fs.readFileSync(path.join(this._dir, String(n)), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'gone' };
      return { kind: 'unknown', error: err };
    }
    const text = content.split('\n');
    const pid = Number.parseInt(text[0] ?? '', 10);
    const taken = Number.parseInt(text[1] ?? '', 10);
    const boot = sanitizeBootId(text[2] ?? '');
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(taken)) return { kind: 'rubbish' };
    return { kind: 'owner', owner: { pid, taken, boot } };
  }

  /**
   * Whether a holder is gone.
   *
   * Only when its **process is gone**. A holder that is alive may simply be
   * slow — waiting for the secret storage — and following it would let two
   * windows write at the same time.
   *
   * A holder from an **earlier boot** is gone whatever its process id says:
   * the id may have been given to another program in the meantime. The boots
   * are compared only when **both** are known — an unknown boot proves
   * nothing, and the process decides.
   */
  private _isAbandoned(owner: LockOwner): boolean {
    if (owner.boot !== '' && this._boot !== '' && owner.boot !== this._boot) return true;
    return !processIsAlive(owner.pid);
  }
}

/** The boot id, read once per process. */
let bootIdPromise: Promise<string> | undefined;

/**
 * Which boot this is, as the operating system names it — or '' when it
 * names none.
 *
 * Linux has `/proc/sys/kernel/random/boot_id`, macOS has
 * `kern.bootsessionuuid`. Both are fixed for the life of the boot: unlike a
 * boot time derived from the wall clock, a clock correction does not change
 * them. Elsewhere (Windows) there is no id to be had cheaply, and the empty
 * id means "unknown": only the holder's process then decides.
 *
 * Read **asynchronously** and once: the host's event loop is not blocked, and
 * the id cannot change while the process runs.
 */
export function currentBootId(): Promise<string> {
  bootIdPromise ??= readBootId().catch(() => '');
  return bootIdPromise;
}

async function readBootId(): Promise<string> {
  if (process.platform === 'linux') {
    const text = await fs.promises.readFile('/proc/sys/kernel/random/boot_id', 'utf8');
    return sanitizeBootId(text);
  }
  if (process.platform === 'darwin') {
    return new Promise((resolve) => {
      execFile(
        '/usr/sbin/sysctl',
        ['-n', 'kern.bootsessionuuid'],
        { timeout: 2000 },
        (err, stdout) => {
          resolve(err ? '' : sanitizeBootId(String(stdout)));
        },
      );
    });
  }
  return '';
}

/**
 * A boot id as it may stand in a lock file — one short line of letters,
 * digits and dashes — or '' when it is anything else.
 */
function sanitizeBootId(text: string): string {
  const id = text.trim();
  return /^[0-9A-Za-z-]{1,64}$/.test(id) ? id : '';
}

/**
 * Whether a process is alive.
 *
 * Only the system's plain "no such process" (`ESRCH`) counts as dead: any
 * other answer — `EPERM`, a process of somebody else's, among them — proves
 * nothing, and a holder that may be alive is not followed.
 */
function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** A short sleep. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** How a lock is set up. */
export interface StoreLockOptions {
  /**
   * Called just before a generation whose holder is gone is followed.
   *
   * A seam for the tests: it is where a waiter can be paused between
   * deciding that the holder is gone and making the next generation, so
   * that the race with another window doing the same can be exercised
   * deterministically.
   */
  onBeforeTakeover?: () => Promise<void> | void;
  /**
   * Which boot this is. The operating system's by default; the tests give
   * their own, so that "an earlier boot" does not depend on the platform.
   */
  bootId?: () => Promise<string>;
  /** Where the lock's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}
