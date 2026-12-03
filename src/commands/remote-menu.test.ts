import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface MenuContribution {
  command: string;
  when: string;
  group: string;
}

const EXPECTED_REMOTE_MENU = [
  ['sqoweWingman.remoteStart', '4_remote@1'],
  ['sqoweWingman.remoteStop', '4_remote@2'],
  ['sqoweWingman.remotePair', '4_remote@3'],
  ['sqoweWingman.remoteDevices', '4_remote@4'],
  ['sqoweWingman.remoteSetToken', '4_remote@5'],
] as const;

describe('Remote Control Chat menu contributions', () => {
  it('offers every remote command from the Chat overflow menu only when enabled', () => {
    const manifest = JSON.parse(
      readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'),
    ) as {
      contributes: { menus: { 'view/title': MenuContribution[] } };
    };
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
