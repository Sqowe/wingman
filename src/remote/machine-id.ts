/**
 * The machine id — one per VS Code profile, shared by every window.
 *
 * The relay binds a host to a machine at the upgrade, and the machine owns
 * the device list: a phone paired with one window is paired with the machine,
 * and every window announces the same list. So the id has to be **the same**
 * in every window of a profile — otherwise the relay sees two machines, and
 * a phone paired with one is unknown to the other.
 *
 * `globalState` would be the obvious place for it, and it cannot do the job:
 * two windows that start for the first time at the same moment would each
 * read "not set" and each write their own id, and the machine would then be
 * two machines. `globalState` is also cached per extension host, so the loser
 * of that race never sees the winner's value.
 *
 * So the id lives in a file under the extension's global storage — one per
 * extension, per profile — and it is created with an **exclusive link**: the
 * file's content is written in full before the link, so a reader never sees a
 * half-written id, and exactly one window wins the race. The losers read what
 * the winner wrote.
 *
 * **The id is never invented.** A window that cannot read the file — because
 * the storage is broken, or because the file holds something that is not an
 * id — reports that, rather than falling back to an id of its own: an id that
 * was never written down would make this window a machine of its own, which
 * is exactly the failure the file exists to prevent.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

/** The name of the file the machine id lives in. */
export const MACHINE_ID_FILE = 'machine-id';

/** What a machine id looks like: 32 hexadecimal characters. */
const MACHINE_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * The machine id of this profile — read from the storage directory, or
 * created on the first call.
 *
 * Throws when the id cannot be established: a storage directory that cannot
 * be read or written, or a file that holds something else. The caller turns
 * that into a message the user can act on.
 */
export function resolveMachineId(storageDir: string): string {
  return createMachineId(storageDir);
}

function createMachineId(storageDir: string): string {
  const file = path.join(storageDir, MACHINE_ID_FILE);

  const existing = readId(file);
  if (existing !== null) return existing;

  const id = randomBytes(16).toString('hex');
  const temp = path.join(
    storageDir,
    `.${MACHINE_ID_FILE}.${process.pid}.${randomBytes(4).toString('hex')}`,
  );
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(temp, id, 'utf8');
  try {
    // The link is the whole point: it fails when the file already exists, and
    // it publishes the content in one step — the file is never seen empty by
    // a reader. A `rename` would have been the obvious choice, and it would
    // have let the last writer win: two different ids, and no way to tell
    // which one the other windows use.
    fs.linkSync(temp, file);
    return id;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new Error(
        `the machine id could not be created (${file}): ${String(err)}`,
      );
    }
    // Somebody else won the race. Their id is the machine's — and it is
    // already there in full, because the link publishes the content whole.
    const theirs = readId(file);
    if (theirs !== null) return theirs;
    // The file exists and holds nothing. `readId` says so by throwing, and
    // that is the right answer: the file is **not** removed here. Removing it
    // would be a race of its own — another window may have replaced it with
    // a good id in the meantime, and the removal would take that id away.
    throw new Error(
      `the machine id file (${file}) holds nothing. ` +
        'Delete it and restart VS Code.',
    );
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch {
      // A leftover temp file is litter, not a broken id.
    }
  }
}

/**
 * The id in the file.
 *
 * Null when the file is not there. A file that holds nothing, a file that
 * holds something that is **not** an id, and a file that cannot be read at
 * all are errors: an id that was never written down would make this window a
 * machine of its own, which is exactly the failure the file exists to
 * prevent.
 */
function readId(file: string): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw new Error(
      `the machine id could not be read (${file}): ${String(err)}. ` +
        'Remote Control cannot start without it.',
    );
  }
  const trimmed = text.trim();
  if (trimmed === '') {
    throw new Error(
      `the machine id file (${file}) holds nothing. ` +
        'Delete it and restart VS Code.',
    );
  }
  if (!MACHINE_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `the machine id in ${file} is not a machine id. ` +
        'Delete the file and restart VS Code.',
    );
  }
  return trimmed;
}
