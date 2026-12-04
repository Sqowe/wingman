/**
 * Tests for the lock the windows of a profile share.
 *
 * The lock is what keeps two windows from changing the device list at the
 * same moment. What matters: only one window holds it at a time, a lock
 * whose holder is gone does not block for ever, a live holder is never
 * followed, and when two windows find the same abandoned lock, only one of
 * them gets it — nothing is ever deleted to take it.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { StoreLock, currentBootId, type StoreLockOptions } from './store-lock';

const dirs: string[] = [];

/**
 * Whether a file can be made unreadable for the tests: not on Windows, whose
 * permissions work differently, and not as root, who reads everything.
 */
const canDenyAccess = process.platform !== 'win32' && process.getuid?.() !== 0;

/** A process id that is not running — the holder of an abandoned lock. */
const DEAD_PID = 0x7fffffff;

/**
 * The boot the tests run in.
 *
 * Given to every lock, so that "an earlier boot" does not depend on whether
 * the platform names its boots.
 */
const BOOT = 'test-boot-1';

/** A lock of the tests' boot. */
function makeLock(dir: string, options: StoreLockOptions = {}): StoreLock {
  return new StoreLock(dir, 'devices', { bootId: async () => BOOT, ...options });
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-lock-'));
  dirs.push(dir);
  return dir;
}

/** The directory the generations of the `devices` lock live in. */
function lockDir(dir: string): string {
  return path.join(dir, 'devices.lock.d');
}

/** Write a generation by hand — a window that took the lock and is now gone, or alive. */
function writeGeneration(dir: string, n: number, pid: number, boot = BOOT): void {
  fs.mkdirSync(lockDir(dir), { recursive: true });
  fs.writeFileSync(path.join(lockDir(dir), String(n)), `${pid}\n${Date.now() - 3_600_000}\n${boot}\n`, 'utf8');
}

/** Let a generation go by hand. */
function releaseGeneration(dir: string, n: number): void {
  fs.writeFileSync(path.join(lockDir(dir), `${n}.released`), '', 'utf8');
}

/** A seam that pauses a waiter until the test lets it go on. */
function pauseSeam(): {
  options: StoreLockOptions;
  pausedAt: Promise<void>;
  proceed: () => void;
} {
  let paused!: () => void;
  let proceed!: () => void;
  const pausedAt = new Promise<void>((resolve) => {
    paused = resolve;
  });
  const mayProceed = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  return {
    options: {
      onBeforeTakeover: async () => {
        paused();
        await mayProceed;
      },
    },
    pausedAt,
    proceed,
  };
}

async function settle(ms = 150): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('StoreLock', () => {
  it('lets one window take it, and give it back', async () => {
    const dir = tempDir();
    const lock = makeLock(dir);
    await lock.acquire();
    expect(lock.generation).toBe(1);
    expect(lock.owns()).toBe(true);
    lock.release();
    expect(lock.owns()).toBe(false);
    expect(fs.existsSync(path.join(lockDir(dir), '1.released'))).toBe(true);
  });

  it('keeps a second window out until the first lets go', async () => {
    const dir = tempDir();
    const first = makeLock(dir);
    const second = makeLock(dir);
    await first.acquire();

    let secondGot = false;
    const waiting = second.acquire().then(() => {
      secondGot = true;
    });
    await settle(120);
    expect(secondGot).toBe(false);

    first.release();
    await waiting;
    expect(secondGot).toBe(true);
    expect(second.generation).toBe(2);
    second.release();
  });

  it('follows a generation whose holder is gone', async () => {
    const dir = tempDir();
    // A window that was killed while holding the lock: the process is gone.
    writeGeneration(dir, 1, DEAD_PID);

    const lock = makeLock(dir);
    await lock.acquire();
    expect(lock.generation).toBe(2);
    expect(lock.owns()).toBe(true);
    lock.release();
  });

  it('does not take a live lock that followed the abandoned one in between', async () => {
    const dir = tempDir();
    writeGeneration(dir, 1, DEAD_PID);

    // The waiter decides that generation 1 is abandoned and is **paused**
    // before it makes the next one.
    const seam = pauseSeam();
    const waiter = makeLock(dir, seam.options);
    let waiterGot = false;
    const waiting = waiter.acquire().then(() => {
      waiterGot = true;
    });
    await seam.pausedAt;

    // A live window follows the abandoned generation in the meantime.
    const live = makeLock(dir);
    await live.acquire();
    expect(live.generation).toBe(2);

    // The waiter resumes: the generation it meant to make is taken, and the
    // live holder is not followed. Nothing was deleted to get here.
    seam.proceed();
    await settle();
    expect(waiterGot).toBe(false);
    expect(live.owns()).toBe(true);
    expect(waiter.owns()).toBe(false);

    live.release();
    await waiting;
    expect(waiter.generation).toBe(3);
    waiter.release();
  });

  it('lets only one of two windows follow the same abandoned generation', async () => {
    const dir = tempDir();
    writeGeneration(dir, 1, DEAD_PID);

    // Both windows have decided the holder is gone, and both are paused at
    // the moment before they make the next generation.
    const firstSeam = pauseSeam();
    const secondSeam = pauseSeam();
    const first = makeLock(dir, firstSeam.options);
    const second = makeLock(dir, secondSeam.options);
    const got: string[] = [];
    const firstWaiting = first.acquire().then(() => got.push('first'));
    const secondWaiting = second.acquire().then(() => got.push('second'));
    await Promise.all([firstSeam.pausedAt, secondSeam.pausedAt]);

    // They go on at the same moment.
    firstSeam.proceed();
    secondSeam.proceed();
    await settle();

    // Exactly one of them holds the lock; the other waits for it.
    expect(got).toHaveLength(1);
    expect(first.owns() !== second.owns()).toBe(true);
    const winner = first.owns() ? first : second;
    expect(winner.generation).toBe(2);

    winner.release();
    await Promise.all([firstWaiting, secondWaiting]);
    expect(got).toHaveLength(2);
    const loser = winner === first ? second : first;
    expect(loser.generation).toBe(3);
    expect(loser.owns()).toBe(true);
    loser.release();
  });

  it('stops owning the lock when a newer generation appears', async () => {
    // The fencing: a window that was taken for gone finds out before it
    // writes anything.
    const dir = tempDir();
    const lock = makeLock(dir);
    await lock.acquire();
    writeGeneration(dir, 2, process.pid);
    expect(lock.owns()).toBe(false);
    lock.release();
  });

  it('follows a lock from an earlier boot, whatever its process id says', async () => {
    const dir = tempDir();
    // This process is alive, but the generation was made before the machine
    // was booted — its process id means nothing.
    writeGeneration(dir, 1, process.pid, 'earlier-boot');

    const lock = makeLock(dir);
    await lock.acquire();
    expect(lock.generation).toBe(2);
    lock.release();
  });

  it('does not follow a holder that is alive, however old its lock is', async () => {
    const dir = tempDir();
    // This process is alive, so the lock is not abandoned — however old it
    // is. A window that is waiting for the secret storage is slow, not gone.
    writeGeneration(dir, 1, process.pid);

    const lock = makeLock(dir);
    let acquired = false;
    const waiting = lock.acquire().then(() => {
      acquired = true;
    });
    await settle();
    expect(acquired).toBe(false);
    expect(lock.owns()).toBe(false);

    // The holder lets go: the waiter gets the next generation.
    releaseGeneration(dir, 1);
    await waiting;
    expect(lock.generation).toBe(2);
    lock.release();
  });

  it('follows a generation that cannot be read', async () => {
    // Ours are published whole, so one that cannot be read is not one of
    // ours, and rubbish must not block the list for ever.
    const dir = tempDir();
    fs.mkdirSync(lockDir(dir), { recursive: true });
    fs.writeFileSync(path.join(lockDir(dir), '1'), 'not a lock', 'utf8');

    const lock = makeLock(dir);
    await lock.acquire();
    expect(lock.generation).toBe(2);
    lock.release();
  });

  it('tidies what is older than its generation, and the files of dead windows', async () => {
    const dir = tempDir();
    writeGeneration(dir, 1, DEAD_PID);
    releaseGeneration(dir, 1);
    writeGeneration(dir, 2, DEAD_PID);
    // A window that died while publishing left its file behind.
    fs.writeFileSync(path.join(lockDir(dir), `tmp.${DEAD_PID}.abcd1234`), 'x', 'utf8');

    const lock = makeLock(dir);
    await lock.acquire();
    expect(lock.generation).toBe(3);
    expect(fs.readdirSync(lockDir(dir)).sort()).toEqual(['3']);
    lock.release();
    expect(fs.readdirSync(lockDir(dir)).sort()).toEqual(['3', '3.released']);
  });

  it('keeps a live holder’s lock when the wall clock is corrected', async () => {
    const dir = tempDir();
    // The holder is alive and of this boot — the boot the operating system
    // names, not one the test made up.
    const holder = new StoreLock(dir, 'devices');
    await holder.acquire();

    // The clock is corrected — by NTP, or by hand — by an hour.
    const realNow = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(realNow + 3_600_000);

    const other = new StoreLock(dir, 'devices');
    let acquired = false;
    const waiting = other.acquire().then(() => {
      acquired = true;
    });
    await settle();
    expect(acquired).toBe(false);
    expect(holder.owns()).toBe(true);
    expect(other.owns()).toBe(false);

    vi.restoreAllMocks();
    holder.release();
    await waiting;
    expect(acquired).toBe(true);
    other.release();
  });

  it('lets the process decide when the boot is not known', async () => {
    const dir = tempDir();
    // A live holder from a platform that names no boot.
    writeGeneration(dir, 1, process.pid, '');

    const lock = makeLock(dir);
    let acquired = false;
    const waiting = lock.acquire().then(() => {
      acquired = true;
    });
    await settle();
    expect(acquired).toBe(false);

    releaseGeneration(dir, 1);
    await waiting;
    lock.release();
  });

  it.skipIf(!canDenyAccess)('waits when the newest generation cannot be read', async () => {
    // A read that fails proves nothing about the holder: the generation is
    // not followed — even one whose record, could it be read, would name a
    // dead process.
    const dir = tempDir();
    writeGeneration(dir, 1, DEAD_PID);
    const file = path.join(lockDir(dir), '1');
    fs.chmodSync(file, 0o000);
    const lines: string[] = [];
    const lock = makeLock(dir, { log: (line) => lines.push(line) });
    let acquired = false;
    const waiting = lock.acquire().then(() => {
      acquired = true;
    });
    await settle();
    expect(acquired).toBe(false);
    expect(lock.owns()).toBe(false);
    // No newer generation was made.
    expect(fs.readdirSync(lockDir(dir)).filter((n) => /^[0-9]+$/.test(n))).toEqual(['1']);
    expect(lines.some((line) => /could not be read/.test(line))).toBe(true);

    // The record can be read again: it names a dead holder, and only now is
    // the generation followed.
    fs.chmodSync(file, 0o644);
    await waiting;
    expect(lock.generation).toBe(2);
    lock.release();
  });

  it.skipIf(!canDenyAccess)('writes a release again that could not be written', async () => {
    const dir = tempDir();
    const lines: string[] = [];
    const lock = makeLock(dir, { log: (line) => lines.push(line) });
    await lock.acquire();

    // The directory cannot be written at the moment the lock is let go.
    fs.chmodSync(lockDir(dir), 0o555);
    expect(lock.release()).toBe(false);
    fs.chmodSync(lockDir(dir), 0o755);
    expect(fs.existsSync(path.join(lockDir(dir), '1.released'))).toBe(false);
    expect(lines.some((line) => /could not be marked/.test(line))).toBe(true);

    // Another window waits: the mark is missing, and this window is alive.
    const other = makeLock(dir);
    let otherGot = false;
    const otherWaiting = other.acquire().then(() => {
      otherGot = true;
    });
    await settle(100);
    expect(otherGot).toBe(false);

    // The next release writes what was owed, and the other window goes on.
    expect(lock.release()).toBe(true);
    await otherWaiting;
    expect(other.generation).toBe(2);
    other.release();
  });

  it.skipIf(!canDenyAccess)('does not lock itself out after a release it could not write', async () => {
    const dir = tempDir();
    const lock = makeLock(dir);
    await lock.acquire();
    fs.chmodSync(lockDir(dir), 0o555);
    expect(lock.release()).toBe(false);
    fs.chmodSync(lockDir(dir), 0o755);

    // The same window takes the lock again: it writes the release it owes
    // first, and does not wait for itself.
    await lock.acquire();
    expect(lock.generation).toBe(2);
    expect(fs.existsSync(path.join(lockDir(dir), '1.released'))).toBe(false); // tidied
    lock.release();
  });

  it('reads the boot id the operating system names', async () => {
    const id = await currentBootId();
    if (process.platform === 'linux' || process.platform === 'darwin') {
      expect(id).toMatch(/^[0-9A-Za-z-]{1,64}$/);
    } else {
      expect(id).toBe('');
    }
    // Read once: the same id on every call.
    expect(await currentBootId()).toBe(id);
  });
});
