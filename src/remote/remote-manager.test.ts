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

import * as vscode from 'vscode';
import type { SecretStorage } from 'vscode';
import { FORGET_PAIRED_DEVICES, RemoteManager, REMOTE_TOKEN_SECRET_KEY } from './remote-manager';
import { PushSender } from '@sqowe/remote-protocol/host';
import type { PairingCodeMessage } from '../shared/messages';
import { WebSocket } from 'ws';
import { createECDH, randomBytes as nodeRandomBytes, webcrypto } from 'node:crypto';
import {
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  base64Decode,
  base64Encode,
  derivePairKey,
  DIRECTION_HOST_TO_DEVICE,
  frameAad,
  fromUtf8,
  openFrame,
  pairAad,
  sealFrame,
  utf8,
  buildPairInit,
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
  pairIdFromSecret,
  parsePairingFragment,
  buildHandshakeInit,
  decodeNonce,
  deriveHandshakeSessionKey,
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  toDisplayName,
  type RemoteCrypto,
  type RemotePairMessage,
} from '@sqowe/remote-protocol';
import { wingmanComputerName } from './kit-options';
import { MockRelay } from '@sqowe/remote-protocol/testing';
import type { PhoneChannel, RemoteHostBridge } from './view-hub';
import { REMOTE_STATE_CONTEXT_KEY, type RemoteSettings } from './settings';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';

let relay: MockRelay | undefined;
const dirs: string[] = [];

afterEach(async () => {
  secretEmitter = undefined;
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
function makeSecrets(initial: Record<string, string> = {}): SecretStorage & {
  /** What is stored — the test writes into it, as another window would. */
  readonly values: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));
  const emitter = new vscode.EventEmitter<{ key: string }>();
  secretEmitter = emitter;
  return {
    values: store,
    get: async (key: string) => store.get(key),
    store: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    onDidChange: emitter.event,
  } as unknown as SecretStorage & { readonly values: Map<string, string> };
}

/**
 * Fire a secret-storage change, the way VS Code does when a secret is
 * written.
 *
 * The manager listens for these, so that another window's change reaches
 * this one.
 */
function fireSecretChange(key: string): void {
  secretEmitter?.fire({ key });
}

/** The emitter the fake secret storage hands out. */
let secretEmitter: vscode.EventEmitter<{ key: string }> | undefined;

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
  /** Resolved once the token read is under way. */
  readStarted: Promise<void>;
  /** Let the read succeed. */
  release: (token: string) => void;
  /** Let the read fail. */
  fail: (reason: string) => void;
  /** Make the device list unreadable from now on. */
  breakList: () => void;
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
  let listBroken = false;
  const emitter = new vscode.EventEmitter<{ key: string }>();
  secretEmitter = emitter;
  const secrets = {
    get: async (key: string) => {
      // Only the **token** is gated: the device list is read before it, and
      // a test about a pending token read must not be about the list.
      if (key === 'sqoweWingman.remote.devices') {
        if (listBroken) throw new Error('the secret storage is unavailable');
        return undefined;
      }
      markStarted();
      return gate;
    },
    store: async () => {},
    delete: async () => {},
    onDidChange: emitter.event,
  } as unknown as SecretStorage;
  return {
    secrets,
    readStarted: started,
    release,
    fail,
    breakList: () => {
      listBroken = true;
    },
  };
}

/**
 * A secret storage whose read of the **device list** only finishes when the
 * test says so — and which counts the reads of the relay token.
 *
 * The list is read before the token, and a start must be cancellable while
 * that read is pending: nothing after it — the token least of all — may
 * happen for a start that is no longer wanted.
 */
function gatedListSecrets(): {
  secrets: SecretStorage;
  readStarted: Promise<void>;
  release: () => void;
  fail: () => void;
  tokenReads: () => number;
} {
  let markStarted: () => void = () => {};
  const readStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let release: () => void = () => {};
  let fail: () => void = () => {};
  const gate = new Promise<void>((resolve, reject) => {
    release = () => resolve();
    fail = () => reject(new Error('the secret storage is unavailable'));
  });
  let tokenReads = 0;
  const emitter = new vscode.EventEmitter<{ key: string }>();
  secretEmitter = emitter;
  const secrets = {
    get: async (key: string) => {
      if (key === 'sqoweWingman.remote.devices') {
        markStarted();
        await gate;
        return undefined;
      }
      if (key === REMOTE_TOKEN_SECRET_KEY) tokenReads += 1;
      return key === REMOTE_TOKEN_SECRET_KEY ? TOKEN : undefined;
    },
    store: async () => {},
    delete: async () => {},
    onDidChange: emitter.event,
  } as unknown as SecretStorage;
  return { secrets, readStarted, release, fail, tokenReads: () => tokenReads };
}

/**
 * A phone that pairs through the relay — the page's side, in brief.
 *
 * Reads the link, runs the handshake in the clear, sends its sealed request,
 * reads the host's sealed answer and confirms it. The pairing's own tests
 * (`pairing.test.ts`) take it apart step by step; here it only has to work.
 */
async function pairAPhone(
  link: string,
  name: string,
): Promise<{ deviceId: string; appName?: string; computerName?: string }> {
  const pageCrypto = webcrypto as unknown as RemoteCrypto;
  const fromLink = parsePairingFragment(new URL(link).hash);
  if (!fromLink) throw new Error('the link did not parse');
  const pairId = await pairIdFromSecret(pageCrypto, fromLink.secret);
  const socket = new WebSocket(relay!.pairUrl(fromLink.machine, pairId));
  const frames: Uint8Array[] = [];
  const waiters: Array<(bytes: Uint8Array) => void> = [];
  socket.on('message', (data: Buffer) => {
    const parsed = decodeRelayEnvelope(data.toString('utf8'));
    if (!parsed.ok || parsed.envelope.op !== 'pairFrame') return;
    const bytes = base64Decode(parsed.envelope.ct);
    const waiter = waiters.shift();
    if (waiter) waiter(bytes);
    else frames.push(bytes);
  });
  const next = (): Promise<Uint8Array> => {
    const buffered = frames.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve) => waiters.push(resolve));
  };
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  const send = (ct: Uint8Array): void => {
    socket.send(encodeRelayEnvelope({ op: 'pairFrame', pairId, ct: base64Encode(ct) }));
  };

  const init = buildPairInit(pageCrypto, 1);
  send(utf8(JSON.stringify(init.message)));
  const challenge = parseRemotePairHandshakeMessage(JSON.parse(fromUtf8(await next())));
  if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected nH');
  const hostNonce = decodeNonce(challenge.message.nH);
  if (!hostNonce) throw new Error('bad host nonce');
  const key = await derivePairKey(pageCrypto, fromLink.secret, init.nonce, hostNonce);

  const seal = async (message: RemotePairMessage, counter: number): Promise<Uint8Array> =>
    sealFrame(pageCrypto, key, counter, PAIR_DIRECTION_PAGE, pairAad(pairId), utf8(JSON.stringify(message)));
  send(await seal({ t: 'pairRequest', name }, 0));
  const opened = await openFrame(pageCrypto, key, 0, PAIR_DIRECTION_HOST, pairAad(pairId), await next());
  const answer = parseRemotePairMessage(JSON.parse(fromUtf8(opened)));
  if (!answer.ok || answer.message.t !== 'pairAccepted') throw new Error('expected pairAccepted');
  send(await seal({ t: 'pairConfirmed', deviceId: answer.message.deviceId }, 1));
  await new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const { deviceId, appName, computerName } = answer.message;
  return {
    deviceId,
    ...(appName !== undefined ? { appName } : {}),
    ...(computerName !== undefined ? { computerName } : {}),
  };
}

function makeSettings(over: Partial<RemoteSettings> = {}): RemoteSettings {
  return {
    enabled: true,
    relayUrl: '',
    autoStart: false,
    toolOutputLimit: 16384,
    notifyOnFinish: true,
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
  }, 20_000);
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
  }, 20_000);
});

describe('RemoteManager — the state the menus follow', () => {
  /** The values published to the state key, in order. */
  function published(spy: { mock: { calls: unknown[][] } }): unknown[] {
    return spy.mock.calls
      .filter((call) => call[0] === 'setContext' && call[1] === REMOTE_STATE_CONTEXT_KEY)
      .map((call) => call[2]);
  }

  it('publishes off, connecting, online and off again for a start and a stop', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN }),
    });
    expect(published(exec)).toEqual(['off']);
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(() => manager.state === 'online', 'the session to come online');
    manager.stop();
    expect(published(exec)).toEqual(['off', 'connecting', 'online', 'off']);
    manager.dispose();
  }, 20_000);

  it('publishes error for a session that failed, and off once it is stopped', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const exec = vi.spyOn(vscode.commands, 'executeCommand');
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ 'sqoweWingman.remote.relayToken': 'the-wrong-token' }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(() => manager.state === 'error', 'the session to fail');
    // Start stays active to retry, and Stop to clear the failure.
    expect(published(exec).at(-1)).toBe('error');
    manager.stop();
    expect(published(exec).at(-1)).toBe('off');
    manager.dispose();
  }, 20_000);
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

  it('reads no token when Remote Control is stopped while the paired phones are read', async () => {
    const list = gatedListSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: list.secrets });
    const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
    await list.readStarted;
    manager.stop();
    list.release();
    expect(await pending).toBe('cancelled');
    // Nothing after the list read happened: not even the read of the token.
    expect(list.tokenReads()).toBe(0);
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('reads no token when the master switch goes off while the paired phones are read', async () => {
    const state = (vscode.window as unknown as { state: { focused: boolean } }).state;
    // Not the window the user is looking at: no "forget" offer, which would
    // read the secret storage for a reason of its own.
    state.focused = false;
    try {
      const list = gatedListSecrets();
      const manager = new RemoteManager({ storageDir: tempDir(), secrets: list.secrets });
      const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
      await list.readStarted;
      await manager.applySettings(
        makeSettings({ enabled: false, relayUrl: 'https://relay.example.com' }),
      );
      list.release();
      expect(await pending).toBe('cancelled');
      expect(list.tokenReads()).toBe(0);
      expect(manager.running).toBe(false);
      manager.dispose();
    } finally {
      state.focused = true;
    }
  });

  it('reports a cancelled start, not a failure, when the list read fails after a stop', async () => {
    const list = gatedListSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: list.secrets });
    const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
    await list.readStarted;
    manager.stop();
    list.fail();
    expect(await pending).toBe('cancelled');
    expect(list.tokenReads()).toBe(0);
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
      // Only the token read fails: the device list is read before it, and a
      // failure there is a different thing.
      get: async (key: string) => {
        if (key === 'sqoweWingman.remote.devices') return undefined;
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

describe('RemoteManager — the paired phones', () => {
  it('shows a pairing code when the user asks for one', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const cards: PairingCodeMessage[] = [];
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
      showPairingCode: (card) => cards.push(card),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const card = await manager.pairPhone();
    expect(card).not.toBeNull();
    expect(card?.status).toBe('waiting');
    expect(card?.rows.length).toBeGreaterThan(20);
    expect(cards).toHaveLength(1);
    manager.dispose();
  });

  it('says so when Remote Control is not running', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');
    expect(await manager.pairPhone()).toBeNull();
    expect(warning).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it('lists the paired phones, and says which are connected', async () => {
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    const devices = await manager.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.name).toBe('iPhone Safari');
    expect(devices[0]?.connected).toBe(false);
    manager.dispose();
  });

  it('revokes a phone: the key is deleted, and the list is announced again', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    // The connection has to be up before the list changes: a list that
    // changes while the socket is still opening is announced by the
    // connection itself.
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the connection',
    );
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    await waitUntil(() => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 2,
      'the device list to be announced');
    expect(
      relay?.hostOps.filter((op) => op.op === 'devices').pop()?.devices,
    ).toEqual([device.id]);

    const before = relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0;
    expect(await manager.revokeDevice(device.id)).toBe(true);
    expect(await manager.devices.list()).toEqual([]);
    expect(await manager.revokeDevice(device.id)).toBe(false);
    await waitUntil(
      () =>
        (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) > before,
      'the new device list to be announced',
    );
    const last = relay?.hostOps.filter((op) => op.op === 'devices').pop();
    expect(last?.devices).toEqual([]);
    // And the list is announced **once** for the revocation.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(relay?.hostOps.filter((op) => op.op === 'devices').length).toBe(before + 1);
    manager.dispose();
  });
  it('does not announce an old list to the session that replaced the old one', async () => {
    // The list changes while the window is restarted: the announcement
    // belongs to the session it was started for, and the session that
    // replaced it announces the list it knows itself (§6.1).
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the connection',
    );
    const device = await manager.devices.add({ name: 'iPhone Safari', pairedAt: 1 });
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 2,
      'the announcement of the new phone',
    );
    const before = relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0;
    // The window is restarted while the list is being announced.
    manager.stop();
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) > before,
      'the new announcement',
    );
    // The list that is announced is the one the store holds — not one that
    // was captured before the restart.
    const announcements = relay?.hostOps.filter((op) => op.op === 'devices') ?? [];
    const last = announcements[announcements.length - 1];
    expect(last?.devices).toEqual([device.id]);
    manager.dispose();
  });

  it('announces the phones that were paired before the window restarted', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    // The list is in the secret storage, from a previous run of the window:
    // the metadata in the list, and the key in its own secret.
    const secrets = makeSecrets({
      'sqoweWingman.remote.relayToken': TOKEN,
      'sqoweWingman.remote.devices': JSON.stringify([
        {
          id: 'device-1',
          name: 'iPhone Safari',
          pairedAt: 1_700_000_000_000,
        },
      ]),
      'sqoweWingman.remote.device.device-1': 'A'.repeat(43) + '=',
    });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets,
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    // The **first** announcement must carry the phone: a window that starts
    // with an empty cache would announce an empty list, and the relay would
    // drop the phone at once.
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the first announcement',
    );
    const announcements = relay?.hostOps.filter((op) => op.op === 'devices') ?? [];
    expect(announcements[0]?.devices).toEqual(['device-1']);
    manager.dispose();
  });

  it('does not start when the paired phones cannot be read', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = {
      get: async (key: string) => {
        if (key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return undefined;
      },
      store: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} }),
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    // An empty list would be a lie, and the relay would drop every phone.
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe(
      'device-list-unavailable',
    );
    expect(manager.running).toBe(false);
    manager.dispose();
  });
  it('says the pairing was cancelled when Remote Control stops', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const cards: PairingCodeMessage[] = [];
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
      showPairingCode: (card) => cards.push(card),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const card = await manager.pairPhone();
    expect(card?.status).toBe('waiting');

    // Remote Control stops with the code still on screen: the card must not
    // go on saying "waiting for the phone" — the channel is already gone.
    manager.stop();
    await waitUntil(
      () => cards.some((c) => c.status === 'cancelled'),
      'the card to be cancelled',
    );
    manager.dispose();
  });

  it('ends the pairing code when the relay connection drops', async () => {
    // The relay forgets the window's pairing channels with the connection,
    // and tells a phone that comes looking that the code is gone. The card
    // must say so too, rather than go on counting down.
    relay = await MockRelay.start({ token: TOKEN });
    const cards: PairingCodeMessage[] = [];
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
      showPairingCode: (card) => cards.push(card),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const card = await manager.pairPhone();
    expect(card?.status).toBe('waiting');
    await waitUntil(
      () => relay?.hasPair(manager.machineId, card?.id ?? '') === true,
      'the channel at the relay',
    );

    // The window comes back on a new connection — a network change.
    const other = new WebSocket(relay.hostUrl(manager.machineId), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await new Promise<void>((resolve, reject) => {
      other.on('open', () => resolve());
      other.on('error', reject);
    });
    other.send(
      encodeRelayEnvelope({
        op: 'open',
        machine: manager.machineId,
        room: manager.session?.roomId ?? '',
      }),
    );
    await waitUntil(
      () => cards.some((c) => c.status === 'disconnected'),
      'the card to say the connection dropped',
    );
    expect(relay.hasPair(manager.machineId, card?.id ?? '')).toBe(false);
    other.close();
    manager.dispose();
  });

  it('keeps Remote Control running when "last seen" cannot be recorded', async () => {
    // Recording a timestamp may fail — the write waited too long for another
    // window's lock, say. The list is still known, and a timestamp is no
    // reason to stop.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({
      [REMOTE_TOKEN_SECRET_KEY]: TOKEN,
      'sqoweWingman.remote.devices': JSON.stringify([
        { id: 'device-1', name: 'iPhone Safari', pairedAt: 1_700_000_000_000 },
      ]),
      'sqoweWingman.remote.device.device-1': 'A'.repeat(43) + '=',
    });
    let failWrites = false;
    const failing = {
      ...secrets,
      store: async (key: string, value: string) => {
        if (failWrites && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is busy');
        }
        return secrets.store(key, value);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: failing });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the device list to be announced',
    );
    const warning = vi.spyOn(vscode.window, 'showWarningMessage');

    // The phone connects; recording when it was seen fails.
    failWrites = true;
    const phone = new WebSocket(relay.deviceUrl(manager.machineId, 'device-1'));
    await new Promise<void>((resolve, reject) => {
      phone.on('open', () => resolve());
      phone.on('error', reject);
    });
    phone.send(
      encodeRelayEnvelope({ op: 'frame', room: manager.session?.roomId ?? '', ct: 'AAAA' }),
    );
    await waitUntil(() => manager.connectedCount === 1, 'the phone to be counted');
    await quiet(200);

    expect(manager.running).toBe(true);
    expect(manager.devices.unavailable).toBe(false);
    expect(manager.devices.cachedIds()).toEqual(['device-1']);
    expect(warning).not.toHaveBeenCalled();
    phone.close();
    manager.dispose();
  });

  it('announces the device list once for a pairing', async () => {
    // The store's own notification announces the new phone, and the pairing
    // needs that announcement before it answers: one announcement, not two.
    relay = await MockRelay.start({ token: TOKEN });
    const cards: PairingCodeMessage[] = [];
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
      showPairingCode: (card) => cards.push(card),
    });
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Allow' as never);
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const card = await manager.pairPhone();
    const announcements = (): string[][] =>
      (relay?.hostOps ?? []).filter((op) => op.op === 'devices').map((op) => op.devices ?? []);
    expect(announcements()).toEqual([[]]); // the connection's own

    const { deviceId } = await pairAPhone(card?.link ?? '', 'Pixel');
    await waitUntil(() => cards.some((c) => c.status === 'approved'), 'the pairing');
    await quiet(100);
    expect(announcements()).toEqual([[], [deviceId]]);
    manager.dispose();
  });

  it("tells the phone it pairs with the app's name and the computer's", async () => {
    // A phone paired with several computers shows "Sqowe Wingman — <computer>"
    // for this one (remote-kit-adoption.md §4).
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Allow' as never);
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const card = await manager.pairPhone();

    const paired = await pairAPhone(card?.link ?? '', 'Pixel');
    expect(paired.appName).toBe('Sqowe Wingman');
    const computer = wingmanComputerName();
    expect(paired.computerName).toBe(computer === undefined ? undefined : toDisplayName(computer));
    manager.dispose();
  });

  it('forgets the phones that were connected when the relay connection drops', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    // The phone is paired, so the relay admits it.
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the device list to be announced',
    );

    // The phone connects and sends a frame: the relay tells the host it is
    // there.
    const room = manager.session?.roomId ?? '';
    // The phone belongs to the manager's machine — which is this profile's
    // machine id, not a made-up one.
    const phone = new WebSocket(relay.deviceUrl(manager.machineId, device.id));
    await new Promise<void>((resolve, reject) => {
      phone.on('open', () => resolve());
      phone.on('error', reject);
    });
    phone.send(encodeRelayEnvelope({ op: 'frame', room, ct: 'AAAA' }));
    await waitUntil(() => manager.connectedCount === 1, 'the phone to be counted');

    // The connection drops and comes back. The phones that were connected
    // are not connected any more until they say so.
    await relay.stop();
    await waitUntil(() => manager.connectedCount === 0, 'the roster to be cleared');
    phone.close();
    manager.dispose();
  });

  it('does not reload the list when another secret changes', async () => {
    // The relay token lives in the same secret storage. A change to it must
    // not cost a read of the device list, nor an announcement of a list that
    // did not change.
    let reads = 0;
    const base = makeSecrets();
    const counting = {
      ...base,
      get: async (key: string) => {
        reads += 1;
        return base.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: counting });
    await manager.devices.list();
    const before = reads;
    fireSecretChange('sqoweWingman.remote.relayToken');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toBe(before);
    manager.dispose();
  });

  it('follows another window\u2019s change to the list', async () => {
    // The list belongs to the machine, not to the window: another window
    // pairs a phone, and this window has to tell the relay about it — or the
    // phone is refused.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the connection',
    );

    // Another window pairs a phone: the secrets change under our feet.
    const shared = secrets.values;
    shared.set(
      'sqoweWingman.remote.devices',
      JSON.stringify([{ id: 'device-2', name: 'Pixel', pairedAt: 1 }]),
    );
    shared.set('sqoweWingman.remote.device.device-2', 'A'.repeat(43) + '=');
    fireSecretChange('sqoweWingman.remote.devices');

    await waitUntil(
      () =>
        relay?.hostOps
          .filter((op) => op.op === 'devices')
          .some((op) => op.devices?.includes('device-2')) === true,
      'the relay to hear about the phone',
    );
    manager.dispose();
  });

  it('disconnects a phone that is revoked', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the device list to be announced',
    );

    // The phone connects and is counted.
    const room = manager.session?.roomId ?? '';
    const phone = new WebSocket(relay.deviceUrl(manager.machineId, device.id));
    await new Promise<void>((resolve, reject) => {
      phone.on('open', () => resolve());
      phone.on('error', reject);
    });
    phone.send(encodeRelayEnvelope({ op: 'frame', room, ct: 'AAAA' }));
    await waitUntil(() => manager.connectedCount === 1, 'the phone to be counted');

    // The phone is revoked: the relay closes it at once.
    await manager.revokeDevice(device.id);
    const closed = await new Promise<number>((resolve) => {
      phone.on('close', (code: number) => resolve(code));
      setTimeout(() => resolve(-1), 3000);
    });
    expect(closed).toBeGreaterThan(0);
    manager.dispose();
  });

  it('drops a revoked phone when only its key was deleted', async () => {
    // A revocation deletes the phone's key first and the list afterwards. If
    // the window died in between, the other windows heard only about the
    // key — and a window that kept the phone would keep announcing it to the
    // relay, which would keep the phone connected.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const device = await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the device list to be announced',
    );
    expect(await manager.devices.list()).toHaveLength(1);

    // Another window revokes the phone: the key is gone, and only the key's
    // change event reaches this window.
    secrets.values.delete(`sqoweWingman.remote.device.${device.id}`);
    fireSecretChange(`sqoweWingman.remote.device.${device.id}`);

    await waitUntil(
      () => manager.devices.cachedIds().length === 0,
      'the revoked phone to leave the cache',
    );
    // And the relay is told: the phone is not admitted any more.
    await waitUntil(
      () =>
        relay?.hostOps
          .filter((op) => op.op === 'devices')
          .some((op) => op.devices?.length === 0) === true,
      'the relay to hear about the revocation',
    );
    manager.dispose();
  });

  it('stops Remote Control when the list cannot be read again', async () => {
    // The list could not be read: the window must not go on announcing a
    // list it no longer knows — a revoked phone would stay admitted.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    let fail = false;
    const failing = {
      ...secrets,
      get: async (key: string) => {
        if (fail && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return secrets.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: failing });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the connection',
    );
    expect(manager.running).toBe(true);

    // The room the window had open — it must be closed at the relay, not
    // merely forgotten.
    const room = manager.session?.roomId ?? '';
    await waitUntil(() => relay?.hasRoom(manager.machineId, room) === true, 'the room');

    // Another window revokes a phone, and the list cannot be read.
    fail = true;
    fireSecretChange('sqoweWingman.remote.devices');
    await waitUntil(() => !manager.running, 'Remote Control to stop');

    // The session is **disposed**: its socket is gone, so it cannot go on
    // announcing the list it no longer knows.
    await waitUntil(
      () => relay?.hasRoom(manager.machineId, room) === false,
      'the room to close at the relay',
    );
    const announced = relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(relay?.hostOps.filter((op) => op.op === 'devices').length).toBe(announced);
    manager.dispose();
  });

  it('says so when the pairing code cannot be shown', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN }),
      // The panel throws when the card is posted.
      showPairingCode: () => {
        throw new Error('the webview is gone');
      },
    });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    const error = vi.spyOn(vscode.window, 'showErrorMessage');
    // The failure does not reject the command: the user is told.
    expect(await manager.pairPhone()).toBeNull();
    expect(error).toHaveBeenCalledTimes(1);
    manager.dispose();
  });

  it('never announces an empty list while the list is unknown', async () => {
    // The list could not be read. The relay must keep the list it has: an
    // empty announcement would drop every paired phone.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    let broken = false;
    const failing = {
      ...secrets,
      get: async (key: string) => {
        if (broken && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return secrets.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: failing });
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }));
    await manager.devices.add({
      name: 'iPhone Safari',
      pairedAt: 1_700_000_000_000,
    });
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the device list to be announced',
    );

    // The list becomes unreadable.
    broken = true;
    fireSecretChange('sqoweWingman.remote.devices');
    await waitUntil(() => !manager.running, 'Remote Control to stop');

    // No announcement carries an empty list.
    const announcements = relay?.hostOps.filter((op) => op.op === 'devices') ?? [];
    expect(announcements.every((op) => (op.devices?.length ?? 0) > 0)).toBe(true);
    manager.dispose();
  });

    it('cancels a pending start when the list cannot be read', async () => {
    // The list could not be read while the token was being read. The start
    // that is pending must be cancelled: it would announce the list this
    // window no longer knows.
    const { secrets, readStarted, release, breakList } = deferredSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const pending = manager.start(makeSettings({ relayUrl: 'https://relay.example.com' }));
    await readStarted;

    // The list cannot be read any more, and the manager hears about it.
    breakList();
    fireSecretChange('sqoweWingman.remote.devices');
    await new Promise((resolve) => setTimeout(resolve, 50));

    release(TOKEN);
    expect(await pending).toBe('cancelled');
    expect(manager.running).toBe(false);
    manager.dispose();
  }, 20_000);
});

describe('RemoteManager — a start while one is running', () => {
  it('reads nothing when Remote Control already runs for the same relay', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    let listReads = 0;
    const base = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const counting = {
      ...base,
      get: async (key: string) => {
        if (key === 'sqoweWingman.remote.devices') listReads += 1;
        return base.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: counting });
    const settings = makeSettings({ relayUrl: relay.httpBaseUrl });
    expect(await manager.start(settings)).toBe('started');
    const before = listReads;
    expect(await manager.start(settings)).toBe('already-running');
    expect(listReads).toBe(before);
    expect(manager.running).toBe(true);
    manager.dispose();
  });

  it('stops the running session when the list cannot be read for its replacement', async () => {
    // Remote Control runs for one relay, and the user asks for another. The
    // list cannot be read any more: the old session must not go on with a
    // list this window no longer knows.
    const oldRelay = await MockRelay.start({ token: TOKEN });
    const newRelay = await MockRelay.start({ token: TOKEN });
    let broken = false;
    const base = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const failing = {
      ...base,
      get: async (key: string) => {
        if (broken && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return base.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: failing });
    try {
      expect(await manager.start(makeSettings({ relayUrl: oldRelay.httpBaseUrl }))).toBe('started');
      const room = manager.session?.roomId ?? '';
      await waitUntil(() => oldRelay.hasRoom(manager.machineId, room), 'the room');

      broken = true;
      expect(await manager.start(makeSettings({ relayUrl: newRelay.httpBaseUrl }))).toBe(
        'device-list-unavailable',
      );
      expect(manager.running).toBe(false);
      await waitUntil(
        () => !oldRelay.hasRoom(manager.machineId, room),
        'the old room to close',
      );
      expect(newRelay.stats.hostsAccepted).toBe(0);
    } finally {
      manager.dispose();
      await oldRelay.stop();
      await newRelay.stop();
    }
  });
});

describe('RemoteManager — a start superseded while its list is read', () => {
  it('stops the running session when the list read fails, whatever start comes next', async () => {
    // Session A runs. A start for relay B reads the list, and the read is
    // held; a repeated start for A is asked for meanwhile. Then B's read
    // fails. The list is unknown, so no session may go on with it — not A's,
    // and not because a later start happened to be asked for.
    const relayA = await MockRelay.start({ token: TOKEN });
    const relayB = await MockRelay.start({ token: TOKEN });
    const base = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    // The next read of the list waits, and then fails when the test says so.
    let gate: { entered: () => void; failed: Promise<void> } | undefined;
    let failRead: (err: Error) => void = () => {};
    const holdNextListRead = (): Promise<void> =>
      new Promise<void>((entered) => {
        const failed = new Promise<void>((_resolve, reject) => {
          failRead = reject;
        });
        gate = { entered, failed };
      });
    const gated = {
      ...base,
      get: async (key: string) => {
        if (key === 'sqoweWingman.remote.devices' && gate) {
          const current = gate;
          gate = undefined;
          current.entered();
          await current.failed;
        }
        return base.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: gated });
    try {
      const settingsA = makeSettings({ relayUrl: relayA.httpBaseUrl });
      expect(await manager.start(settingsA)).toBe('started');
      const room = manager.session?.roomId ?? '';
      await waitUntil(() => relayA.hasRoom(manager.machineId, room), 'the room at A');

      const entered = holdNextListRead();
      const startB = manager.start(makeSettings({ relayUrl: relayB.httpBaseUrl }));
      await entered;
      const startA = manager.start(settingsA);
      failRead(new Error('the secret storage is unavailable'));

      expect(await startB).toBe('device-list-unavailable');
      expect(await startA).toBe('cancelled');
      expect(manager.running).toBe(false);
      await waitUntil(() => !relayA.hasRoom(manager.machineId, room), 'the room at A to close');
      expect(relayB.stats.hostsAccepted).toBe(0);
    } finally {
      manager.dispose();
      await relayA.stop();
      await relayB.stop();
    }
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
  }, 20_000);
});
describe('RemoteManager — forgetting the paired phones', () => {
  /** A secret storage with a paired phone and a relay token. */
  function pairedSecrets(): ReturnType<typeof makeSecrets> {
    return makeSecrets({
      [REMOTE_TOKEN_SECRET_KEY]: TOKEN,
      'sqoweWingman.remote.devices': JSON.stringify([
        { id: 'device-1', name: 'iPhone Safari', pairedAt: 1_700_000_000_000 },
      ]),
      'sqoweWingman.remote.device.device-1': 'A'.repeat(43) + '=',
    });
  }

  /** Answer the "forget" notification with the given choice. */
  function answerForget(
    choice: () => Promise<string | undefined>,
  ): { offered: () => number } {
    let offered = 0;
    vi.spyOn(vscode.window, 'showInformationMessage').mockImplementation(((
      _message: string,
      ...items: string[]
    ) => {
      if (!items.includes(FORGET_PAIRED_DEVICES)) return Promise.resolve(undefined);
      offered += 1;
      return choice();
    }) as never);
    return { offered: () => offered };
  }

  const ON = makeSettings({ relayUrl: 'https://relay.example.com' });
  const OFF = makeSettings({ enabled: false, relayUrl: 'https://relay.example.com' });

  it('offers it when the feature is switched off, and forgets keys and token', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const forget = answerForget(async () => FORGET_PAIRED_DEVICES);
    await manager.applySettings(ON);
    await manager.applySettings(OFF);

    await waitUntil(
      () => !secrets.values.has(REMOTE_TOKEN_SECRET_KEY),
      'the relay token to be forgotten',
    );
    expect(forget.offered()).toBe(1);
    expect(secrets.values.has('sqoweWingman.remote.device.device-1')).toBe(false);
    expect(await manager.devices.list()).toEqual([]);
    manager.dispose();
  });

  it('keeps everything when the offer is not taken', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const forget = answerForget(async () => undefined);
    await manager.applySettings(ON);
    await manager.applySettings(OFF);
    await waitUntil(() => forget.offered() === 1, 'the offer');
    await quiet(50);
    expect(secrets.values.get(REMOTE_TOKEN_SECRET_KEY)).toBe(TOKEN);
    expect(secrets.values.has('sqoweWingman.remote.device.device-1')).toBe(true);
    manager.dispose();
  });

  it('is not offered when the window opens with the feature off', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: pairedSecrets() });
    const forget = answerForget(async () => FORGET_PAIRED_DEVICES);
    await manager.applySettings(OFF);
    await quiet(50);
    expect(forget.offered()).toBe(0);
    manager.dispose();
  });

  it('is not offered in a window the user is not looking at', async () => {
    // Every window hears the switch go off; the offer is made once.
    const state = (vscode.window as unknown as { state: { focused: boolean } }).state;
    state.focused = false;
    try {
      const manager = new RemoteManager({ storageDir: tempDir(), secrets: pairedSecrets() });
      const forget = answerForget(async () => FORGET_PAIRED_DEVICES);
      await manager.applySettings(ON);
      await manager.applySettings(OFF);
      await quiet(50);
      expect(forget.offered()).toBe(0);
      manager.dispose();
    } finally {
      state.focused = true;
    }
  });

  it('is not offered when nothing is stored', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    const forget = answerForget(async () => FORGET_PAIRED_DEVICES);
    await manager.applySettings(ON);
    await manager.applySettings(OFF);
    await quiet(50);
    expect(forget.offered()).toBe(0);
    manager.dispose();
  });

  it('forgets nothing when the feature is back on before the answer', async () => {
    // The notification stays until it is answered: an old one must not take
    // a running Remote Control apart.
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    let answer: ((choice: string | undefined) => void) | undefined;
    answerForget(
      () =>
        new Promise<string | undefined>((resolve) => {
          answer = resolve;
        }),
    );
    await manager.applySettings(ON);
    await manager.applySettings(OFF);
    await waitUntil(() => answer !== undefined, 'the offer');
    await manager.applySettings(ON);
    answer?.(FORGET_PAIRED_DEVICES);
    await quiet(50);
    expect(secrets.values.get(REMOTE_TOKEN_SECRET_KEY)).toBe(TOKEN);
    expect(secrets.values.has('sqoweWingman.remote.device.device-1')).toBe(true);
    manager.dispose();
  });

  it('reads nothing while the feature is off, and drops the cached list', async () => {
    let reads = 0;
    const base = pairedSecrets();
    const counting = {
      ...base,
      get: async (key: string) => {
        reads += 1;
        return base.get(key);
      },
    } as unknown as SecretStorage;
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: counting });
    expect((await manager.devices.list()).map((d) => d.id)).toEqual(['device-1']);
    await manager.applySettings(OFF);
    const before = reads;

    // Another window revokes the phone while Remote Control is off here.
    base.values.delete('sqoweWingman.remote.device.device-1');
    fireSecretChange('sqoweWingman.remote.device.device-1');
    await quiet(50);
    expect(reads).toBe(before);
    expect(manager.devices.cachedIds()).toEqual([]);
    // The next read is a fresh one.
    expect(await manager.devices.list()).toEqual([]);
    manager.dispose();
  }, 20_000);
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
  }, 20_000);
});

describe('RemoteManager — the phones', () => {
  it('revokes a phone that was paired before the window was connected', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    // The phone is paired **before** the window connects: the list could not
    // be announced then, and the relay learns it when the connection opens.
    const device = await manager.devices.add({ name: 'a phone', pairedAt: Date.now() });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(
      () =>
        relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.includes(device.id)) ===
        true,
      'the device list to be announced',
    );
    // The phone is revoked. The relay must be told — the bookkeeping knows
    // what the relay has, and the phone is not on it any more.
    expect(await manager.revokeDevice(device.id)).toBe(true);
    await waitUntil(
      () => relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.length === 0) === true,
      'the empty list to be announced',
    );
    manager.dispose();
  });

  it('revokes a phone that was paired while the window was stopped', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(() => (relay?.stats.hostsAccepted ?? 0) >= 1, 'the relay connection');
    // The window stops: the relay keeps the list it was told.
    manager.stop();
    // The phone is paired while there is no connection: the list could not
    // be announced then.
    const device = await manager.devices.add({ name: 'a phone', pairedAt: Date.now() });
    // The window starts again, and the relay is told the new list.
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(
      () =>
        relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.includes(device.id)) ===
        true,
      'the device list to be announced',
    );
    // The phone is revoked: the relay must be told, or it goes on allowing
    // a phone the user has taken away.
    expect(await manager.revokeDevice(device.id)).toBe(true);
    await waitUntil(
      () => relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.length === 0) === true,
      'the empty list to be announced',
    );
    manager.dispose();
  });

  it('tells a revoked phone before the relay is told the new list', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ 'sqoweWingman.remote.relayToken': TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const device = await manager.devices.add({ name: 'a phone', pairedAt: Date.now() });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    const room = manager.session?.roomId ?? '';
    await waitUntil(() => relay?.hasRoom(manager.machineId, room) === true, 'the room');

    // The phone: it connects and runs the handshake, so that the host has a
    // session with it.
    const socket = new WebSocket(relay.deviceUrl(manager.machineId, device.id));
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const deviceKey = base64Decode((await manager.devices.list())[0]?.key ?? '');
    const init = buildHandshakeInit(webcrypto as unknown as RemoteCrypto, device.id, 1);
    socket.send(
      encodeRelayEnvelope({
        op: 'frame',
        room,
        ct: base64Encode(utf8(JSON.stringify(init.message))),
      }),
    );
    // The host answers the handshake: the phone has a session.
    const frames: Uint8Array[] = [];
    socket.on('message', (data: Buffer) => {
      const parsed = decodeRelayEnvelope(data.toString('utf8'));
      if (!parsed.ok || parsed.envelope.op !== 'frame') return;
      frames.push(base64Decode(parsed.envelope.ct));
    });
    const nextFrame = async (): Promise<Uint8Array> => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const frame = frames.shift();
        if (frame) return frame;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      throw new Error('the host did not answer');
    };
    const challengeBytes = await nextFrame();
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(challengeBytes)));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    const hostNonce = base64Decode(challenge.message.nH);
    const key = await deriveHandshakeSessionKey(
      webcrypto as unknown as RemoteCrypto,
      deviceKey,
      init.nonce,
      hostNonce,
      room,
    );
    // The handshake is the last frame before the revocation: nothing else
    // may reach the phone between them.
    const opsBefore = relay.hostOps.length;

    expect(await manager.revokeDevice(device.id)).toBe(true);

    // The phone is told it is revoked: the frame carries the notice, not
    // something else.
    const revoked = await nextFrame();
    const plaintext = await openFrame(
      webcrypto as unknown as RemoteCrypto,
      key,
      0,
      DIRECTION_HOST_TO_DEVICE,
      frameAad(room, device.id),
      revoked,
    );
    const message = parseRemoteInnerMessage(JSON.parse(fromUtf8(plaintext)));
    expect(message.ok).toBe(true);
    expect((message as { message: { t: string } }).message.t).toBe('deviceRevoked');

    // The relay closes the phone's connection the moment the new list
    // arrives, and delivers what was sent before it first: the phone must
    // be told it is revoked **before** the list goes out.
    await waitUntil(
      () => {
        const ops = relay?.hostOps ?? [];
        const frame = ops.findIndex((op, i) => i >= opsBefore && op.op === 'frame');
        return frame >= 0 && ops.some((op, i) => i > frame && op.op === 'devices');
      },
      'the revocation and the new list',
    );
    const ops = relay.hostOps;
    const frameIndex = ops.findIndex((op, i) => i >= opsBefore && op.op === 'frame');
    const devicesIndex = ops.findIndex((op, i) => i > frameIndex && op.op === 'devices');
    expect(frameIndex).toBeGreaterThan(-1);
    expect(devicesIndex).toBeGreaterThan(frameIndex);
    expect(ops[devicesIndex]?.devices).toEqual([]);

    manager.dispose();
  }, 20_000);
});

// ─── The audit of stage 3c ────────────────────────────────────────────────────

describe('RemoteManager — the phones\' side, after the audit', () => {
  /** A bridge that keeps the channel the manager gives it. */
  function makeBridge(): RemoteHostBridge & { channel?: PhoneChannel } {
    const bridge: RemoteHostBridge & { channel?: PhoneChannel } = {
      catchupStatus: () => [],
      catchupMessages: async () => [],
      catchupDialogs: () => [],
      handleRemoteClientMessage: () => undefined,
      setPhoneChannel: (channel) => {
        bridge.channel = channel;
      },
    };
    return bridge;
  }

  it('does not announce a list it cannot read, nor revoke the phones over it', async () => {
    // The list became unknown while the window was online. Its cached ids
    // are none — and announcing them would tell every connected phone that
    // it was revoked, and drop it at the relay.
    relay = await MockRelay.start({ token: TOKEN });
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    let broken = false;
    const failing = {
      ...secrets,
      get: async (key: string) => {
        if (broken && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return secrets.get(key);
      },
      store: async (key: string, value: string) => {
        if (broken && key === 'sqoweWingman.remote.devices') {
          throw new Error('the secret storage is unavailable');
        }
        return secrets.store(key, value);
      },
    } as unknown as SecretStorage;
    const bridge = makeBridge();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: failing, bridge });
    const device = await manager.devices.add({ name: 'a phone', pairedAt: Date.now() });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(
      () => relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.includes(device.id)) === true,
      'the device list to be announced',
    );
    const revoke = vi.spyOn(bridge.channel as unknown as { revoke: () => Promise<void> }, 'revoke');

    // A write fails, and the list is not known any more.
    broken = true;
    await manager.devices.touch(device.id, Date.now()).catch(() => undefined);
    expect(manager.devices.unavailable).toBe(true);
    // The store's change is announced while the list is unknown.
    manager.devices.onDidChange(() => undefined);
    await (manager as unknown as { _announceDevices: () => Promise<boolean> })._announceDevices();

    expect(revoke).not.toHaveBeenCalled();
    const announcements = relay.hostOps.filter((op) => op.op === 'devices');
    expect(announcements.every((op) => (op.devices?.length ?? 0) > 0)).toBe(true);
    manager.dispose();
  });

  it('applies a new cap to the phones without starting anything', async () => {
    const bridge = makeBridge();
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    relay = await MockRelay.start({ token: TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets, bridge });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    const hub = bridge.channel as unknown as { toolOutputLimit: number };
    expect(hub.toolOutputLimit).toBe(16384);
    manager.setToolOutputLimit(2048);
    expect(hub.toolOutputLimit).toBe(2048);
    // A settings change that carries the cap reaches the running session too.
    await manager.applySettings(makeSettings({ relayUrl: relay.httpBaseUrl, toolOutputLimit: 4096 }));
    expect(hub.toolOutputLimit).toBe(4096);
    manager.dispose();
  });

  it('gives the hub the cap that was set while the start waited', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const deferred = deferredSecrets();
    const bridge = makeBridge();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: deferred.secrets, bridge });
    const starting = manager.start(makeSettings({ relayUrl: relay.httpBaseUrl, toolOutputLimit: 16384 }));
    // The cap changes while the start waits for the token.
    await deferred.readStarted;
    manager.setToolOutputLimit(2048);
    deferred.release(TOKEN);
    expect(await starting).toBe('started');
    const hub = bridge.channel as unknown as { toolOutputLimit: number };
    expect(hub.toolOutputLimit).toBe(2048);
    manager.dispose();
  });

  it('tells the relay the new list even when a revoked phone cannot be told', async () => {
    // Two phones are revoked and one is kept. The notice to one of them
    // fails: the other is still told, and the relay is still given the
    // list — it is what actually closes a revoked phone.
    relay = await MockRelay.start({ token: TOKEN });
    const bridge = makeBridge();
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets, bridge });
    const a = await manager.devices.add({ name: 'phone a', pairedAt: Date.now() });
    const b = await manager.devices.add({ name: 'phone b', pairedAt: Date.now() });
    const kept = await manager.devices.add({ name: 'phone c', pairedAt: Date.now() });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(
      () => relay?.hostOps.some((op) => op.op === 'devices' && op.devices?.length === 3) === true,
      'the three phones to be announced',
    );
    const told: string[] = [];
    vi.spyOn(bridge.channel as unknown as { revoke: (id: string) => Promise<void> }, 'revoke')
      .mockImplementation(async (id: string) => {
        if (id === a.id) throw new Error('the notice could not be sent');
        told.push(id);
      });
    await Promise.all([manager.revokeDevice(a.id), manager.revokeDevice(b.id)]);
    await waitUntil(
      () =>
        relay?.hostOps.some(
          (op) => op.op === 'devices' && op.devices?.length === 1 && op.devices[0] === kept.id,
        ) === true,
      'the list without the revoked phones',
    );
    expect(told).toContain(b.id);
    manager.dispose();
  });

  it('does not start Remote Control when only the cap changes', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: makeSecrets() });
    manager.setToolOutputLimit(2048);
    expect(manager.running).toBe(false);
    manager.dispose();
  });

  it('forgets the phones\' sessions when the relay connection drops', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const bridge = makeBridge();
    const secrets = makeSecrets({ [REMOTE_TOKEN_SECRET_KEY]: TOKEN });
    const manager = new RemoteManager({ storageDir: tempDir(), secrets, bridge });
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    await waitUntil(() => manager.state === 'online', 'the connection');
    const disconnectAll = vi.spyOn(
      bridge.channel as unknown as { disconnectAll: (reason: string) => void },
      'disconnectAll',
    );
    await relay.stop();
    relay = undefined;
    await waitUntil(() => manager.state !== 'online', 'the connection to drop');
    expect(disconnectAll).toHaveBeenCalled();
    manager.dispose();
  });

  it('names the room after the window\'s active folder', async () => {
    const folders = [
      { uri: { fsPath: '/work/alpha' }, name: 'alpha' },
      { uri: { fsPath: '/work/beta' }, name: 'beta' },
    ];
    (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = folders;
    try {
      let active = '/work/beta';
      const manager = new RemoteManager({
        storageDir: tempDir(),
        secrets: makeSecrets(),
        activeFolder: () => active,
      });
      const roomName = (manager as unknown as { _roomName: () => string | undefined })._roomName.bind(manager);
      expect(roomName()).toBe('beta');
      active = '/work/alpha';
      expect(roomName()).toBe('alpha');
      // A folder that is not open any more falls back to the first one.
      active = '/elsewhere';
      expect(roomName()).toBe('alpha');
      manager.dispose();
    } finally {
      (vscode.workspace as unknown as { workspaceFolders: unknown }).workspaceFolders = undefined;
    }
  });
});

// ─── Push (stage 6) ───────────────────────────────────────────────────────────

describe('RemoteManager — push', () => {
  const DEVICE_KEY = 'A'.repeat(43) + '=';

  function pairedSecrets(): ReturnType<typeof makeSecrets> {
    return makeSecrets({
      [REMOTE_TOKEN_SECRET_KEY]: TOKEN,
      'sqoweWingman.remote.devices': JSON.stringify([
        { id: 'device-1', name: 'Pixel', pairedAt: 1_700_000_000_000 },
      ]),
      'sqoweWingman.remote.device.device-1': DEVICE_KEY,
    });
  }

  function subscription(): Record<string, unknown> {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    return {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: nodeRandomBytes(16).toString('base64url'),
      },
    };
  }

  /** A bridge that keeps its push listeners, so the test can fire a moment. */
  function pushBridge(): RemoteHostBridge & {
    fire: (moment: { kind: 'question' | 'finished'; expiresAt?: number }) => void;
    listeners: () => number;
  } {
    const listeners = new Set<(m: { kind: 'question' | 'finished'; expiresAt?: number }) => void>();
    return {
      catchupStatus: () => [],
      catchupMessages: async () => [],
      catchupDialogs: () => [],
      handleRemoteClientMessage: () => undefined,
      setPhoneChannel: () => undefined,
      onPushMoment: (listener) => {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
      fire: (moment) => {
        for (const listener of listeners) listener(moment);
      },
      listeners: () => listeners.size,
    };
  }

  function fakeSender(): { sender: PushSender; sent: string[]; payloads: string[] } {
    const sent: string[] = [];
    const payloads: string[] = [];
    const sender = new PushSender({
      send: async (sub, payload) => {
        sent.push(sub.endpoint);
        payloads.push(payload);
        return { statusCode: 201 };
      },
    });
    return { sender, sent, payloads };
  }

  it('opens, from a notification, this computer and this window', async () => {
    // A phone paired with several computers must know whose window a
    // notification is about (remote-kit-adoption.md §4).
    relay = await MockRelay.start({ token: TOKEN });
    const bridge = pushBridge();
    const { sender, payloads } = fakeSender();
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: pairedSecrets(),
      bridge,
      pushSender: sender,
      windowFocused: () => false,
    });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');

    bridge.fire({ kind: 'question' });
    await waitUntil(() => payloads.length === 1, 'the notice to go out');
    const { notification } = JSON.parse(payloads[0]!) as { notification: { navigate: string } };
    const link = new URL(notification.navigate);
    const fragment = new URLSearchParams(link.hash.slice(1));
    expect(link.origin).toBe(new URL(relay.httpBaseUrl).origin);
    expect(fragment.get('machine')).toBe(manager.machineId);
    expect(fragment.get('room')).toBeTruthy();
    manager.dispose();
  });

  it('sends a question to a subscribed phone while the window is not focused — and stops with Remote Control', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const bridge = pushBridge();
    const { sender, sent } = fakeSender();
    let focused = false;
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: pairedSecrets(),
      bridge,
      pushSender: sender,
      windowFocused: () => focused,
    });
    const { publicKey } = await manager.push.vapidKeys();
    expect(await manager.push.setSubscription('device-1', subscription(), publicKey)).toBe(true);
    expect(await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl }))).toBe('started');
    expect(bridge.listeners()).toBe(1);

    bridge.fire({ kind: 'question' });
    await waitUntil(() => sent.length === 1, 'the notice to go out');

    // The window has the focus: nothing.
    focused = true;
    bridge.fire({ kind: 'question' });
    await quiet(50);
    expect(sent).toHaveLength(1);

    // Stopped: the listener is gone, nothing is sent.
    focused = false;
    manager.stop();
    expect(bridge.listeners()).toBe(0);
    bridge.fire({ kind: 'question' });
    await quiet(50);
    expect(sent).toHaveLength(1);
    manager.dispose();
  });

  it('follows notifyOnFinish in the running session', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const bridge = pushBridge();
    const { sender, sent } = fakeSender();
    const manager = new RemoteManager({
      storageDir: tempDir(),
      secrets: pairedSecrets(),
      bridge,
      pushSender: sender,
      windowFocused: () => false,
    });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);
    await manager.start(makeSettings({ relayUrl: relay.httpBaseUrl, notifyOnFinish: false }));

    bridge.fire({ kind: 'finished' });
    await quiet(50);
    expect(sent).toEqual([]);

    manager.setNotifyOnFinish(true);
    bridge.fire({ kind: 'finished' });
    await waitUntil(() => sent.length === 1, 'the notice to go out');
    manager.dispose();
  });

  it('shows in the device list whether a phone gets notifications', async () => {
    const manager = new RemoteManager({ storageDir: tempDir(), secrets: pairedSecrets() });
    expect((await manager.listDevices())[0]?.push).toBe(false);
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);
    expect((await manager.listDevices())[0]?.push).toBe(true);
    manager.dispose();
  });

  it('deletes the subscription of a phone it revokes', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);

    expect(await manager.revokeDevice('device-1')).toBe(true);
    expect(secrets.values.has('sqoweWingman.remote.push.sub.device-1')).toBe(false);
    manager.dispose();
  });

  it('forgets the subscriptions and the key pair with the paired phones', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);

    expect(await manager.forgetRemoteData()).toBe(1);
    // The device list is written empty; nothing else of Remote Control is left.
    expect([...secrets.values.keys()].filter((k) => k.startsWith('sqoweWingman.remote.'))).toEqual([
      'sqoweWingman.remote.devices',
    ]);
    expect(secrets.values.get('sqoweWingman.remote.devices')).toBe('[]');
    manager.dispose();
  });

  it('forgets what it can when one part fails, and says so', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    await manager.push.vapidKeys();
    const remove = secrets.delete.bind(secrets);
    (secrets as unknown as { delete: (key: string) => Promise<void> }).delete = async (key: string) => {
      if (key === 'sqoweWingman.remote.push.vapid') throw new Error('keychain locked');
      await remove(key);
    };

    await expect(manager.forgetRemoteData()).rejects.toThrow(/push secrets/);
    expect(secrets.values.has(REMOTE_TOKEN_SECRET_KEY)).toBe(false);
    expect(secrets.values.has('sqoweWingman.remote.device.device-1')).toBe(false);
    manager.dispose();
  });

  it('says Forget did not finish when the device list cannot be read — and forgets push all the same', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);
    secrets.values.set('sqoweWingman.remote.devices', 'not json');

    await expect(manager.forgetRemoteData()).rejects.toThrow();
    expect(secrets.values.has('sqoweWingman.remote.push.sub.device-1')).toBe(false);
    expect(secrets.values.has('sqoweWingman.remote.push.vapid')).toBe(false);
    expect(secrets.values.has(REMOTE_TOKEN_SECRET_KEY)).toBe(false);
    manager.dispose();
  });

  it('forgets the subscription a revocation could not delete', async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const { publicKey } = await manager.push.vapidKeys();
    await manager.push.setSubscription('device-1', subscription(), publicKey);
    const remove = secrets.delete.bind(secrets);
    const failing = secrets as unknown as { delete: (key: string) => PromiseLike<void> };
    failing.delete = async (key: string) => {
      if (key === 'sqoweWingman.remote.push.sub.device-1') throw new Error('keychain locked');
      await remove(key);
    };
    expect(await manager.revokeDevice('device-1')).toBe(true);
    expect(secrets.values.has('sqoweWingman.remote.push.sub.device-1')).toBe(true);
    failing.delete = remove;

    await manager.forgetRemoteData();
    expect(secrets.values.has('sqoweWingman.remote.push.sub.device-1')).toBe(false);
    manager.dispose();
  });

  it("drops its cached key pair when another window changes it", async () => {
    const secrets = pairedSecrets();
    const manager = new RemoteManager({ storageDir: tempDir(), secrets });
    const first = await manager.push.vapidKeys();
    secrets.values.delete('sqoweWingman.remote.push.vapid');
    fireSecretChange('sqoweWingman.remote.push.vapid');
    expect(await manager.push.existingVapidKeys()).toBeUndefined();
    expect((await manager.push.vapidKeys()).publicKey).not.toBe(first.publicKey);
    manager.dispose();
  });
});
