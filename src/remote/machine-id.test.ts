/**
 * Unit tests for the machine id.
 *
 * The id has to be **the same in every window of a profile**, and the two
 * ways it can fail are tested here: a second window that finds the file
 * already there, and two windows that reach the file at the same moment.
 *
 * The second one is tested with **real processes**: the race is between
 * windows of the same VS Code, and an in-process fake cannot reproduce it —
 * the whole point of the exclusive link is that it works across processes.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';
import { MACHINE_ID_FILE, resolveMachineId } from './machine-id';

const execFileAsync = promisify(execFile);

const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-machine-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** The project root — the directory that holds `src/remote/machine-id.ts`. */
function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'src', 'remote', 'machine-id.ts'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cannot find the project root');
}

describe('resolveMachineId', () => {
  it('creates an id when the storage is empty', () => {
    const dir = tempDir();
    const id = resolveMachineId(dir);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.existsSync(path.join(dir, MACHINE_ID_FILE))).toBe(true);
  });

  it('returns the same id on a second call', () => {
    const dir = tempDir();
    expect(resolveMachineId(dir)).toBe(resolveMachineId(dir));
  });

  it('returns the id another window already wrote', () => {
    const dir = tempDir();
    // Another window got there first — the file is already there.
    fs.writeFileSync(path.join(dir, MACHINE_ID_FILE), 'a'.repeat(32), 'utf8');
    expect(resolveMachineId(dir)).toBe('a'.repeat(32));
  });

  it('gives two different profiles two different ids', () => {
    expect(resolveMachineId(tempDir())).not.toBe(resolveMachineId(tempDir()));
  });

  it('leaves no temporary file behind', () => {
    const dir = tempDir();
    resolveMachineId(dir);
    const leftovers = fs.readdirSync(dir).filter((name) => name !== MACHINE_ID_FILE);
    expect(leftovers).toEqual([]);
  });

  it('refuses a file that holds nothing', () => {
    const dir = tempDir();
    // A state this code cannot produce — the link publishes the content in
    // one step — but something outside could have written it. The file is
    // **not** removed: another window may have replaced it with a good id in
    // the meantime, and removing it would take that id away.
    fs.writeFileSync(path.join(dir, MACHINE_ID_FILE), '', 'utf8');
    expect(() => resolveMachineId(dir)).toThrow(/holds nothing/);
    // And the file is still there, for the user to delete.
    expect(fs.existsSync(path.join(dir, MACHINE_ID_FILE))).toBe(true);
  });

  it('creates the directory when it is not there yet', () => {
    const dir = path.join(tempDir(), 'nested', 'globalStorage');
    const id = resolveMachineId(dir);
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.existsSync(path.join(dir, MACHINE_ID_FILE))).toBe(true);
  });

  it('refuses a file that holds something else', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, MACHINE_ID_FILE), 'not an id', 'utf8');
    // A window that cannot establish the machine's id must say so — an id of
    // its own would make this window a machine of its own.
    expect(() => resolveMachineId(dir)).toThrow(/not a machine id/);
  });

  it('refuses a file it cannot read', () => {
    const dir = tempDir();
    // A directory where the file should be: it cannot be read as an id.
    fs.mkdirSync(path.join(dir, MACHINE_ID_FILE));
    expect(() => resolveMachineId(dir)).toThrow(/could not be read/);
  });
});

describe('resolveMachineId — two windows at once', () => {
  it('gives every process the same id, and leaves one file behind', async () => {
    const storage = tempDir();
    const barrierDir = tempDir();
    const helper = await buildHelper();

    // Six processes, released together, all asking for the id of the same
    // profile for the first time.
    const count = 6;
    const go = path.join(barrierDir, 'go');
    const runs = Array.from({ length: count }, () =>
      execFileAsync(process.execPath, [helper, storage, barrierDir], { cwd: repoRoot() }),
    );
    // Every process is waiting at the barrier; only then are they released.
    await waitForBarrier(barrierDir, count);
    fs.writeFileSync(go, 'go', 'utf8');

    const results = await Promise.all(runs);
    const ids = results.map((r) => r.stdout.trim());
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);

    // One file in the storage, and no litter beside it.
    expect(fs.readdirSync(storage)).toEqual([MACHINE_ID_FILE]);
    expect(fs.readFileSync(path.join(storage, MACHINE_ID_FILE), 'utf8').trim()).toBe(ids[0]);
  }, 30_000);

  it('fails the same way in every process when the file holds nothing', async () => {
    const storage = tempDir();
    const barrierDir = tempDir();
    const helper = await buildHelper();

    // A file that holds nothing — a state the code cannot produce, but one
    // that must not be "repaired" by removing it: another window may have
    // replaced it with a good id in the meantime.
    fs.writeFileSync(path.join(storage, MACHINE_ID_FILE), '', 'utf8');

    const count = 4;
    const go = path.join(barrierDir, 'go');
    const runs = Array.from({ length: count }, () =>
      execFileAsync(process.execPath, [helper, storage, barrierDir], { cwd: repoRoot() }),
    );
    await waitForBarrier(barrierDir, count);
    fs.writeFileSync(go, 'go', 'utf8');

    const results = await Promise.allSettled(runs);
    for (const result of results) {
      expect(result.status).toBe('rejected');
      const message = (result as PromiseRejectedResult).reason?.message ?? '';
      expect(message).toMatch(/holds nothing/);
    }
    // The file is untouched — nobody removed it.
    expect(fs.readFileSync(path.join(storage, MACHINE_ID_FILE), 'utf8')).toBe('');
  }, 30_000);
});

/** Wait until every child process is at the barrier. */
async function waitForBarrier(barrierDir: string, count: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ready = fs.readdirSync(barrierDir).filter((n) => n.startsWith('ready.')).length;
    if (ready >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('the child processes did not all reach the barrier');
}

/**
 * Build the helper the child processes run.
 *
 * The real module is bundled — the test must exercise the code that ships,
 * not a copy of it. The helper waits for a barrier, so that every process
 * asks for the id at the same moment.
 */
async function buildHelper(): Promise<string> {
  const entry = path.join(repoRoot(), 'src', 'remote', 'machine-id.ts');
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-machine-helper-'));
  dirs.push(dir);
  const file = path.join(dir, 'helper.cjs');
  fs.writeFileSync(
    file,
    `${result.outputFiles[0].text}
const nodeFs = require('node:fs');
const nodePath = require('node:path');
const [storage, barrierDir] = process.argv.slice(2);
nodeFs.writeFileSync(nodePath.join(barrierDir, 'ready.' + process.pid), 'ready');
const sab = new SharedArrayBuffer(4);
const waiter = new Int32Array(sab);
while (!nodeFs.existsSync(nodePath.join(barrierDir, 'go'))) {
  Atomics.wait(waiter, 0, 0, 5);
}
process.stdout.write(resolveMachineId(storage));
`,
    'utf8',
  );
  return file;
}
