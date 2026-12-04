import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REMOTE_STATE_CONTEXT_KEY } from '../remote/remote-session';

interface MenuContribution {
  command: string;
  when: string;
  group: string;
}

interface CommandContribution {
  command: string;
  enablement?: string;
}

const EXPECTED_REMOTE_MENU = [
  ['sqoweWingman.remoteStart', '4_remote@1'],
  ['sqoweWingman.remoteStop', '4_remote@2'],
  ['sqoweWingman.remotePair', '4_remote@3'],
  ['sqoweWingman.remoteDevices', '4_remote@4'],
  ['sqoweWingman.remoteSetToken', '4_remote@5'],
] as const;

const manifest = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
) as {
  contributes: {
    commands: CommandContribution[];
    menus: { 'view/title': MenuContribution[] };
  };
};

/** The `enablement` clause of a command, as declared in the manifest. */
function enablementOf(command: string): string | undefined {
  const entry = manifest.contributes.commands.find((c) => c.command === command);
  if (!entry) throw new Error(`${command} is not declared`);
  return entry.enablement;
}

/**
 * Evaluate an `enablement` clause for one value of the state key.
 *
 * Only the shapes these clauses use are understood — `key == value`,
 * `key != value`, joined by `&&` or by `||` (never both) — and anything else
 * fails the test, so that a clause the evaluator cannot read is not silently
 * read wrong. An unset key equals no value, as in VS Code.
 */
function enabledIn(clause: string, state: string | undefined): boolean {
  const andParts = clause.split('&&');
  const orParts = clause.split('||');
  if (andParts.length > 1 && orParts.length > 1) throw new Error(`mixed operators: ${clause}`);
  const parts = (andParts.length > 1 ? andParts : orParts).map((p) => p.trim());
  const results = parts.map((part) => {
    const match = /^(\S+)\s*(==|!=)\s*(\S+)$/.exec(part);
    if (!match || match[1] !== REMOTE_STATE_CONTEXT_KEY) {
      throw new Error(`unexpected term: ${part}`);
    }
    const equal = state === match[3];
    return match[2] === '==' ? equal : !equal;
  });
  return andParts.length > 1 ? results.every(Boolean) : results.some(Boolean);
}

describe('Remote Control Chat menu contributions', () => {
  it('offers every remote command from the Chat overflow menu only when enabled', () => {
    const remoteEntries = manifest.contributes.menus['view/title'].filter((entry) =>
      EXPECTED_REMOTE_MENU.some(([command]) => command === entry.command),
    );

    expect(
      remoteEntries.map((entry) => [entry.command, entry.group] as const),
    ).toEqual(EXPECTED_REMOTE_MENU);
    for (const entry of remoteEntries) {
      expect(entry.when).toBe(
        'view == sqoweWingman.chat && config.sqoweWingman.remote.enabled',
      );
    }
  });
});

describe('Remote Control command enablement', () => {
  // `undefined` is the moment before the extension has published the key.
  const STATES = [undefined, 'off', 'connecting', 'online', 'error'] as const;

  /** For each command, the states in which it is active. */
  const EXPECTED: Record<string, readonly (typeof STATES)[number][]> = {
    // Start is inactive only while Remote Control runs. A failed session can
    // be started again — that is how the user retries.
    'sqoweWingman.remoteStart': [undefined, 'off', 'error'],
    // Stop is active while there is something to stop — a failed session
    // included, since stopping it clears the failure.
    'sqoweWingman.remoteStop': ['connecting', 'online', 'error'],
    // A pairing needs a session; it waits for the connection by itself.
    'sqoweWingman.remotePair': ['connecting', 'online'],
  };

  for (const [command, activeIn] of Object.entries(EXPECTED)) {
    it(`${command} is active only in ${activeIn.map(String).join(', ')}`, () => {
      const clause = enablementOf(command);
      expect(clause).toBeDefined();
      for (const state of STATES) {
        expect(enabledIn(clause!, state), `${command} in ${String(state)}`).toBe(
          activeIn.includes(state),
        );
      }
    });
  }

  it('keeps the relay token and the device management always active', () => {
    // The token is needed before the first start, and the paired phones can
    // be listed and revoked while Remote Control is stopped.
    expect(enablementOf('sqoweWingman.remoteSetToken')).toBeUndefined();
    expect(enablementOf('sqoweWingman.remoteDevices')).toBeUndefined();
  });
});
