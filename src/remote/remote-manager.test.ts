/**
 * Tests for the Remote Manager — the window's ownership of Remote Control.
 *
 * What matters here is the master's switch: with it off there is no
 * connection, and turning it off stops what is running. The rest is the
 * preconditions (a relay and a token) and the two settings that can disturb
 * a running session — the relay's address, and nothing else.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('vscode', async () => import('../__mocks__/vscode'));

import type { SecretStorage } from 'vscode';
import { RemoteManager, REMOTE_TOKEN_SECRET_KEY } from './remote-manager';
import { MockRelay } from './mock-relay';
import type { RemoteSettings } from './settings';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';

let relay: MockRelay | undefined;
const dirs: string[] = [];

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-remote-'));
  dirs.push(dir);
  return dir;
}

/** A secret storage that keeps what it is given. */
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
  } as unknown as SecretStorage;
}

/**
 * A secret storage whose read only finishes when the test says so.
 *
 * The token is read asynchronously, and everything that happens while that
 * read is pending — a stop, a dispose, the master switch going off — has to
 * be able to cancel the start that is waiting for it. `readStarted` is
 * resolved from **inside** the read, so that a test can wait for the read to
 * be under way before it acts: without it, a `stop()` that comes too early
 * would cancel a start that had not even begun, and the test would prove
 * nothing.
 */
function deferredSecrets(): {
  secrets: SecretStorage;
  /** Resolved once the read is under way. */
  readStarted: Promise<void>;
  /** Let the read succeed. */
  release: (token: string) => void;
  /** Let the read fail. */
  fail: (reason: string) => void;
} {
  let release: (token: string) => void = () => {};
  let fail: (reason: string) => void = () => {};
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<string>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  const secrets = {
    get: async () => {
      markStarted();
      return gate;
    },
    store: async () => {},
    delete: async () => {},
    onDidChange: () => ({ dispose: () => {} }),
  } as unknown as SecretStorage;
  return { secrets, readStarted: started, release, fail };
}

function makeSettings(over: Partial<RemoteSettings> = {}): RemoteSettings {
  return {
    enabled: true,
    relayUrl: '',
    autoStart: false,
    ...over,
  };
}

/** Wait until a condition holds. */
async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * Wait for a quiet period, to show that nothing more happens.
 *
 * Used only where the test proves that **no** further attempt is made: the
 * point is the absence of an event, and only a period of silence shows it.
 */
async function quiet(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('RemoteManager — the preconditions', () => {
  it('does not start when the master switch is off', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    expect(
      await manager.start(makeSettings({ enabled: false, relayUrl: 'https://relay.example.com' })),
    ).toBe('disabled');
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('does not start without a relay', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    expect(await manager.start(makeSettings({ relayUrl: '' }))).toBe('no-relay-url');
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('does not start with a plain http relay that is not on this computer', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    // The relay's token travels with every connection; in the clear it can
    // be read by anybody on the path.
    expect(
      await manager.start(makeSettings({ relayUrl: 'http://relay.example.com' })),
    ).toBe('no-relay-url');
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('does not start without a token', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets(),
    });
    expect(await manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }))).toBe(
      'no-token',
    );
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('starts with both', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    expect(manager.running).toBe(true);
    manager.dispose();
  });
});

describe('RemoteManager — recovering from a failure', () => {
  it('starts again after a wrong token, once the token is corrected', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    await manager.setToken('the-wrong-token');
    expect(
      await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl })),
    ).toBe('started');
    // The wrong token is refused, and the session gives up.
    await waitUntil(() => manager.state === 'error', 'the session to fail');
    expect(manager.state).toBe('error');

    // The user corrects the token and starts again.
    await manager.setToken(TOKEN);
    await waitUntil(() => manager.state === 'online', 'the session to come back');
    expect(manager.running).toBe(true);
    manager.dispose();
  });

  it('clears a failed session when Remote Control is stopped', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': 'the-wrong-token' }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(() => manager.state === 'error', 'the session to fail');
    expect(manager.state).toBe('error');
    expect(manager.stop()).toBe(true);
    expect(manager.state).toBe('off');
    manager.dispose();
  });
});

describe('RemoteManager — concurrent and cancelled starts', () => {
  it('opens one connection when two starts overlap', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    const settings = makeSettings({ relayUrl: relay.httpBaseUrl });
    const [first, second] = await Promise.all([
      manager.start(settings),
      manager.start(settings),
    ]);
    expect([first, second].filter((o) => o === 'started').length).toBe(1);
    expect([first, second]).toContain('already-running');
    await waitUntil(() => (relay?.stats.hostsAccepted ?? 0) >= 1, 'the connection');
    await quiet(100);
    expect(relay?.stats.hostsAccepted).toBe(1);
    manager.dispose();
  });

  it('does not connect when Remote Control is stopped while the token is read', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { secrets, readStarted, release } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    // The read must be **under way** before the stop: otherwise the stop
    // would cancel a start that had not even begun, and the test would prove
    // nothing about the check that comes after the read.
    await readStarted;
    manager.stop();
    release(TOKEN);
    expect(await pending).toBe('cancelled');
    await quiet(150);
    expect(relay?.stats.hostsAccepted).toBe(0);
    manager.dispose();
  });

  it('does not connect when the master switch goes off while the token is read', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { secrets, readStarted, release } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await readStarted;
    await manager.applySettings(makeSettings({ enabled: false, relayUrl: relay.httpBaseUrl }));
    release(TOKEN);
    expect(await pending).toBe('cancelled');
    await quiet(150);
    expect(relay?.stats.hostsAccepted).toBe(0);
    manager.dispose();
  });

  it('contacts only the new relay when the address changes while the token is read', async () => {
    const oldRelay = await MockRelay.start({ token: TOKEN });
    const newRelay = await MockRelay.start({ token: TOKEN });
    const { secrets, readStarted, release } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: oldRelay.httpBaseUrl }));
    await readStarted;
    // The settings change is not awaited: it waits for the start that is
    // still waiting for the token.
    const applying = manager.applySettings(
      makeSettings({ relayUrl: newRelay.httpBaseUrl, autoStart: false }),
    );
    release(TOKEN);
    expect(await pending).toBe('cancelled');
    await applying;
    await waitUntil(() => newRelay.stats.hostsAccepted >= 1, 'the new relay to be contacted');
    // The old relay is never contacted — the token is not presented to it.
    expect(oldRelay.stats.hostsAccepted).toBe(0);
    expect(newRelay.stats.hostsAccepted).toBe(1);
    manager.dispose();
    await oldRelay.stop();
    await newRelay.stop();
  });

  it('reports a start that failed, and leaves nothing behind', async () => {
    const secrets = {
      get: async () => {
        throw new Error('the secret storage is unavailable');
      },
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    expect(await manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }))).toBe(
      'failed',
    );
    expect(manager.running).toBe(false);
    expect(manager.session).toBeUndefined();
    manager.dispose();
  });

  it('does not report a failure for a start that was cancelled', async () => {
    // The secret read fails **after** Remote Control was stopped: the world
    // has moved on, and the user has already said what they wanted.
    const { secrets, readStarted, fail } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
    await readStarted;
    manager.stop();
    fail('the secret storage is unavailable');
    expect(await pending).toBe('cancelled');
    expect(manager.running).toBe(false);
    expect(manager.session).toBeUndefined();
    manager.dispose();
  });

  it('does not report a failure for a start cancelled by the master switch', async () => {
    const { secrets, readStarted, fail } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
    await readStarted;
    await manager.applySettings(
      makeSettings({ enabled: false, relayUrl: 'https://relay.example.com' }),
    );
    fail('the secret storage is unavailable');
    expect(await pending).toBe('cancelled');
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('keeps one session when the address changes twice in a row', async () => {
    const first = await MockRelay.start({ token: TOKEN });
    const second = await MockRelay.start({ token: TOKEN });
    const third = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });

    // Remote Control is running, against the first relay.
    expect(await manager.start(makeSettings({ relayUrl: first.httpBaseUrl }))).toBe('started');
    await waitUntil(() => first.stats.hostsAccepted >= 1, 'the first relay to be contacted');

    // The address changes twice, and the second change lands while the
    // replacement is still waiting for the token. The last address is the one
    // that must be used — and Remote Control must not turn itself off.
    const applying = manager.applySettings(
      makeSettings({ relayUrl: second.httpBaseUrl, autoStart: false }),
    );
    await manager.applySettings(
      makeSettings({ relayUrl: third.httpBaseUrl, autoStart: false }),
    );
    await applying;
    await waitUntil(() => third.stats.hostsAccepted >= 1, 'the last relay to be contacted');
    expect(first.stats.hostsAccepted).toBe(1);
    expect(second.stats.hostsAccepted).toBe(0);
    expect(third.stats.hostsAccepted).toBe(1);
    expect(manager.running).toBe(true);
    manager.dispose();
    await first.stop();
    await second.stop();
    await third.stop();
  });
});

describe('RemoteManager — the master switch', () => {
  it('stops what is running when the feature is switched off', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    expect(manager.running).toBe(true);
    await manager.applySettings(makeSettings({ enabled: false, relayUrl: relay.httpBaseUrl }));
    expect(manager.running).toBe(false);
    expect(manager.state).toBe('off');
    manager.dispose();
  });

  it('starts when the feature is on and the auto-start is on', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    await manager.applySettings(
      makeSettings({ autoStart: true, relayUrl: relay.httpBaseUrl }),
    );
    expect(manager.running).toBe(true);
    manager.dispose();
  });

  it('does not start on its own when the auto-start is off', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    await manager.applySettings(makeSettings({ relayUrl: relay.httpBaseUrl }));
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('keeps a running session when an unrelated setting changes', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const room = manager.session?.roomId;
    await manager.applySettings(
      makeSettings({ relayUrl: relay.httpBaseUrl, autoStart: true }),
    );
    expect(manager.running).toBe(true);
    expect(manager.session?.roomId).toBe(room);
    manager.dispose();
  });

  it('restarts the session when the address of the relay changes', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const before = manager.session;
    await manager.applySettings(
      makeSettings({ relayUrl: 'https://another-relay.example.com' }),
    );
    expect(manager.session).not.toBe(before);
    expect(manager.running).toBe(true);
    manager.dispose();
  });

  it('replaces a running session when another relay is asked for', async () => {
    const first = await MockRelay.start({ token: TOKEN });
    const second = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    expect(await manager.start(makeSettings({ relayUrl: first.httpBaseUrl }))).toBe('started');
    await waitUntil(() => first.stats.hostsAccepted >= 1, 'the first relay to be contacted');

    // The user asks for a different relay while the first one is running.
    // The session must not be reused: the token is presented to that relay.
    expect(await manager.start(makeSettings({ relayUrl: second.httpBaseUrl }))).toBe('started');
    await waitUntil(() => second.stats.hostsAccepted >= 1, 'the second relay to be contacted');
    expect(first.stats.hostsAccepted).toBe(1);
    expect(second.stats.hostsAccepted).toBe(1);
    expect(manager.running).toBe(true);
    manager.dispose();
    await first.stop();
    await second.stop();
  });

  it('replaces the session when the token is replaced', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(() => (relay?.stats.hostsAccepted ?? 0) >= 1, 'the connection');
    const before = manager.session;

    // The token is replaced: the session captured the old one, and would
    // present it on its next reconnect.
    await manager.setToken(TOKEN);
    await waitUntil(() => (relay?.stats.hostsAccepted ?? 0) >= 2, 'the new connection');
    expect(manager.session).not.toBe(before);
    manager.dispose();
  });

  it('connects again after a wrong token is corrected', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: 'the-wrong-token' }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(() => manager.state === 'error', 'the session to fail');

    // The user sets the right token. The session has to be replaced, or it
    // would stay offline until the user pressed Start again.
    await manager.setToken(TOKEN);
    await waitUntil(() => manager.state === 'online', 'the session to come back');
    expect(manager.running).toBe(true);
    manager.dispose();
  });
});
describe('RemoteManager — the machine id', () => {
  it('is the same for two windows of the same profile', () => {
    const dir = tempDir();
    const first = new RemoteManager({ storageDir: dir, secrets: makeSecrets() });
    const second = new RemoteManager({ storageDir: dir, secrets: makeSecrets() });
    expect(first.machineId).toBe(second.machineId);
    first.dispose();
    second.dispose();
  });

  it('is different for two profiles', () => {
    const first = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    const second = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    expect(first.machineId).not.toBe(second.machineId);
    first.dispose();
    second.dispose();
  });
});

describe('RemoteManager — the token', () => {
  it('is kept in the secret storage, and read back', async () => {
    const secrets = makeSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    expect(await manager.getToken()).toBe('');
    await manager.setToken(TOKEN);
    expect(await manager.getToken()).toBe(TOKEN);
    manager.dispose();
  });
});
