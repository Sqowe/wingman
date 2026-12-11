/**
 * Unit tests for the Remote Control commands.
 *
 * The commands are the user's way in and out of the feature, so what is
 * asserted here is what the user is told when something is missing: a relay
 * to connect to, a token to present, and a running session to stop.
 */

import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SecretStorage } from 'vscode';

vi.mock('vscode', async () => import('../__mocks__/vscode'));

import * as vscode from 'vscode';
import { startRemoteControl, stopRemoteControl, setRemoteRelayToken, pairPhone, manageRemoteDevices } from './remote';
import { RemoteManager, REMOTE_TOKEN_SECRET_KEY } from '../remote/remote-manager';
import { MockRelay } from '@sqowe/remote-protocol/testing';

const TOKEN = 'relay-token-for-tests';

let relay: MockRelay | undefined;
const dirs: string[] = [];

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-remote-cmd-'));
  dirs.push(dir);
  return dir;
}

function makeSecrets(initial: Record<string, string> = {}): SecretStorage {
  const store = new Map(Object.entries(initial));
  return {
    get: async (key: string) => store.get(key),
    store: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    onDidChange: () => ({ dispose: () => {} }),
  } as unknown as vscode.SecretStorage;
}

/** Make the settings read as if the relay were configured. */
function withSettings(values: Record<string, unknown>): void {
  // The master switch is on unless a test says otherwise — the commands
  // check it, and it is off by default.
  const merged: Record<string, unknown> = { enabled: true, ...values };
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
    get: (key: string, defaultValue?: unknown) =>
      key in merged ? merged[key] : defaultValue,
  } as never);
}

describe('startRemoteControl', () => {
  it('says so when the master switch is off', async () => {
    // The command is hidden from the palette while the feature is off, but a
    // command is still reachable through `executeCommand` and a keybinding.
    withSettings({ enabled: false, relayUrl: 'https://relay.example.com' });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    await startRemoteControl(manager);
    expect(info.mock.calls[0][0]).toContain('switched off');
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('says what is missing when there is no relay', async () => {
    withSettings({ relayUrl: '' });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    await startRemoteControl(manager);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toContain('address of your own relay');
    expect(warning.mock.calls[0]).toContain('Open the setup guide');
    manager.dispose();
  });

  it('offers the guide when the relay is missing', async () => {
    withSettings({ relayUrl: '' });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(
      'Open the setup guide' as never,
    );
    const open = vi.spyOn(vscode.env, 'openExternal');
    await startRemoteControl(manager);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(open).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it('says what is missing when there is no token', async () => {
    withSettings({ relayUrl: 'https://relay.example.com' });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    await startRemoteControl(manager);
    expect(warning.mock.calls[0][0]).toContain("relay's token");
    expect(warning.mock.calls[0]).toContain('Set Remote Relay Token');
    manager.dispose();
  });

  it('starts when everything is in place', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    withSettings({ relayUrl: relay.httpBaseUrl });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    await startRemoteControl(manager);
    expect(warning).not.toHaveBeenCalled();
    expect(manager.running).toBe(true);
    manager.dispose();
  });
});

describe('stopRemoteControl', () => {
  it('says so when nothing is running', () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    stopRemoteControl(manager);
    expect(info.mock.calls[0][0]).toContain('not running');
    manager.dispose();
  });

  it('stops a running session', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    withSettings({ relayUrl: relay.httpBaseUrl });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await startRemoteControl(manager);
    expect(manager.running).toBe(true);
    stopRemoteControl(manager);
    expect(manager.running).toBe(false);
    manager.dispose();
  });
});

describe('pairPhone', () => {
  it('asks the manager for a code', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const pair = vi.spyOn(manager, 'pairPhone').mockResolvedValue(null);
    await pairPhone(manager);
    expect(pair).toHaveBeenCalledTimes(1);
    manager.dispose();
  });
});

describe('manageRemoteDevices', () => {
  it('says so when nothing is paired', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    await manageRemoteDevices(manager);
    expect(info.mock.calls[0][0]).toContain('no phone is paired');
    manager.dispose();
  });

  it('lists the paired phones', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    const pick = vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue(undefined as never);
    await manageRemoteDevices(manager);
    expect(pick).toHaveBeenCalledTimes(1);
    const items = pick.mock.calls[0][0] as Array<{ label: string; description: string }>;
    expect(items[0]?.label).toBe('iPhone Safari');
    // Whether it is connected now, and whether it gets notifications (§6.1, §9).
    expect(items[0]?.description).toBe('not connected · notifications off');
    manager.dispose();
  });

  it('revokes the phone the user picked', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue({
      label: 'iPhone Safari',
      description: 'not connected',
      detail: '',
      device: { id: device.id },
    } as never);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Revoke' as never);
    await manageRemoteDevices(manager);
    expect(await manager.devices.list()).toEqual([]);
    manager.dispose();
  });

  it('revokes nothing when the user says no', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    vi.spyOn(vscode.window, 'showQuickPick').mockResolvedValue({
      label: 'iPhone Safari',
      description: 'not connected',
      detail: '',
      device: { id: device.id },
    } as never);
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue(undefined as never);
    await manageRemoteDevices(manager);
    expect(await manager.devices.list()).toHaveLength(1);
    manager.dispose();
  });
});

describe('setRemoteRelayToken', () => {
  it('stores nothing when the box is dismissed', async () => {
    const secrets = makeSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(undefined as never);
    await setRemoteRelayToken(manager);
    expect(await manager.getToken()).toBe('');
    manager.dispose();
  });

  it('refuses an empty token', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue('   ' as never);
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    await setRemoteRelayToken(manager);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(await manager.getToken()).toBe('');
    manager.dispose();
  });

  it('stores the token, trimmed', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(`  ${TOKEN}  ` as never);
    await setRemoteRelayToken(manager);
    expect(await manager.getToken()).toBe(TOKEN);
    manager.dispose();
  });

  it('says so when the token could not be saved', async () => {
    const secrets = {
      get: async () => undefined,
      store: async () => {
        throw new Error('the secret storage is unavailable');
      },
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    vi.spyOn(vscode.window, 'showInputBox').mockResolvedValue(TOKEN as never);
    const error = vi.spyOn(vscode.window, 'showErrorMessage');
    const info = vi.spyOn(vscode.window, 'showInformationMessage');
    await setRemoteRelayToken(manager);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain('could not be saved');
    // The success message must not be shown when nothing was saved.
    expect(info).not.toHaveBeenCalled();
    manager.dispose();
  });
});
