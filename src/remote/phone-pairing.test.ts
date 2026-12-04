/**
 * The phone's pairing, played by the phone's own code against the real host.
 *
 * `remote-pair-client.ts` is what the phone page runs; here it runs in Node,
 * over the mock relay, against the real session, the real pairing manager
 * and the real device store. What `pairing.test.ts` proves with a hand-made
 * page, this proves with the page's real half: the phone ends up with the
 * key the host stored, and every other ending is the one the user should be
 * told about.
 */

import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from './mock-relay';
import { RemoteSession } from './remote-session';
import { PairingManager } from './pairing';
import { DeviceStore, type DeviceSecrets } from './device-store';
import { testPhoneSockets, type TestPhoneSockets } from './test-phone-socket';
import { base64Decode, randomBytes, type RemoteCrypto } from '../shared/remote-crypto';
import { parsePairingFragment } from '../shared/remote-pairing';
import { relayWebSocketBase } from '../shared/remote-phone-link';
import {
  PairClient,
  type PairAcceptedKey,
  type PairClientState,
  type PairOutcome,
} from '../shared/remote-pair-client';
import type { PhoneSocketFactory } from '../shared/remote-phone-link';
import type { PairingCodeMessage } from '../shared/messages';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';

let relay: MockRelay | undefined;
let session: RemoteSession | undefined;
let pairing: PairingManager | undefined;
let sockets: TestPhoneSockets | undefined;

afterEach(async () => {
  sockets?.closeAll();
  sockets = undefined;
  pairing?.dispose();
  pairing = undefined;
  session?.dispose();
  session = undefined;
  await relay?.stop();
  relay = undefined;
});

function makeSecrets(): DeviceSecrets {
  const values = new Map<string, string>();
  return {
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  };
}

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The host: a real session at the mock relay, with a pairing manager on it. */
async function startHost(options: {
  approve?: (name: string) => Promise<boolean>;
  lifetimeMs?: number;
  confirmTimeoutMs?: number;
} = {}): Promise<{ store: DeviceStore; cards: PairingCodeMessage[]; begin: () => Promise<string> }> {
  relay = await MockRelay.start({ token: TOKEN });
  const store = new DeviceStore(makeSecrets());
  const cards: PairingCodeMessage[] = [];
  let pairingRef: PairingManager | undefined;
  session = new RemoteSession({
    machineId: MACHINE,
    relayUrl: relay.httpBaseUrl,
    token: TOKEN,
    roomId: ROOM,
    devices: () => store.cachedIds(),
    backoffBaseMs: 20,
    backoffCapMs: 60,
    random: () => 0.5,
    events: {
      onPairFrame: (pairId, ct) => {
        void pairingRef?.onFrame(pairId, ct);
      },
    },
  });
  session.start();
  await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
  pairingRef = new PairingManager({
    crypto,
    machine: MACHINE,
    relayUrl: relay.httpBaseUrl,
    store,
    announceDevices: () => session?.announceDevices() ?? false,
    openChannel: (pairId) => session?.openPairingChannel(pairId) ?? false,
    closeChannel: (pairId) => session?.closePairingChannel(pairId) ?? false,
    sendFrame: (pairId, ct) => session?.sendPairFrame(pairId, ct) ?? false,
    show: (card) => cards.push(card),
    approve: options.approve ?? (async () => true),
    ...(options.lifetimeMs !== undefined ? { lifetimeMs: options.lifetimeMs } : {}),
    ...(options.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: options.confirmTimeoutMs } : {}),
  });
  pairing = pairingRef;
  return {
    store,
    cards,
    begin: async () => {
      const card = await pairing!.begin();
      if (!card) throw new Error('no pairing code');
      return card.link;
    },
  };
}

/** What the phone keeps: the keys it was given. */
interface PhoneKeys {
  kept: Map<string, PairAcceptedKey>;
  discarded: string[];
}

/** The phone pairs with a link, the way the page does. */
function phoneFor(
  link: string,
  options: {
    name?: string;
    keys?: PhoneKeys;
    keep?: (accepted: PairAcceptedKey) => Promise<void>;
    connect?: PhoneSocketFactory;
    states?: PairClientState[];
    /** The phone's WebCrypto — the platform's by default. */
    crypto?: RemoteCrypto;
    /** Give the pairing up the moment it reaches this step — from its own notice. */
    cancelOn?: PairClientState;
  } = {},
): PairClient {
  const url = new URL(link);
  const fromLink = parsePairingFragment(url.hash);
  if (!fromLink) throw new Error('the link did not parse');
  const relayBase = relayWebSocketBase(url.origin);
  if (!relayBase) throw new Error('the link is not the relay\'s');
  sockets ??= testPhoneSockets();
  const keys: PhoneKeys = options.keys ?? { kept: new Map(), discarded: [] };
  const client: PairClient = new PairClient({
    crypto: options.crypto ?? crypto,
    connect: options.connect ?? sockets.connect,
    relayBase,
    machine: fromLink.machine,
    secret: fromLink.secret,
    name: options.name ?? 'iPhone Safari',
    keep:
      options.keep ??
      (async (accepted) => {
        keys.kept.set(accepted.deviceId, accepted);
      }),
    discard: async ({ deviceId }) => {
      keys.kept.delete(deviceId);
      keys.discarded.push(deviceId);
    },
    onState: (state) => {
      options.states?.push(state);
      if (state === options.cancelOn) client.cancel();
    },
    retryDelayMs: 20,
  });
  return client;
}

describe("the phone's pairing", () => {
  it('ends with the key the host stored, and the host keeps the phone', async () => {
    const host = await startHost();
    const link = await host.begin();
    const keys: PhoneKeys = { kept: new Map(), discarded: [] };
    const states: PairClientState[] = [];

    const outcome = await phoneFor(link, { keys, states }).run();

    expect(outcome.kind).toBe('paired');
    if (outcome.kind !== 'paired') throw new Error('not paired');
    expect(outcome.machine).toBe(MACHINE);
    expect(states).toEqual(['connecting', 'waiting', 'keeping']);
    // The phone holds the key the host stored for it.
    const kept = keys.kept.get(outcome.deviceId);
    const stored = (await host.store.list()).find((device) => device.id === outcome.deviceId);
    expect(kept?.deviceKey).toEqual(base64Decode(stored?.key ?? ''));
    expect(stored?.name).toBe('iPhone Safari');
    // The host has the phone's confirmation: the card says so.
    await waitUntil(() => host.cards.some((card) => card.status === 'approved'), 'the pairing');
  });

  it('is refused when the user says no, and keeps nothing', async () => {
    const host = await startHost({ approve: async () => false });
    const keys: PhoneKeys = { kept: new Map(), discarded: [] };

    const outcome = await phoneFor(await host.begin(), { keys }).run();

    expect(outcome).toEqual({ kind: 'refused' });
    expect(keys.kept.size).toBe(0);
    expect(await host.store.list()).toHaveLength(0);
  });

  it('is told that the code ran out while the user was asked', async () => {
    // The approval never comes: the code runs out while VS Code asks.
    const host = await startHost({ approve: () => new Promise(() => undefined), lifetimeMs: 300 });

    const outcome = await phoneFor(await host.begin()).run();

    expect(outcome).toEqual({ kind: 'expired' });
  });

  it('is told that a code it never had is not a code', async () => {
    const host = await startHost();
    const link = new URL(await host.begin());
    // The same machine, a secret nobody showed.
    const secret = Buffer.from(randomBytes(crypto, 32)).toString('base64url');
    link.hash = `#m=${MACHINE}&s=${secret}`;

    const outcome = await phoneFor(link.toString()).run();

    expect(outcome).toEqual({ kind: 'unknown-code' });
  });

  it('cannot use a code a second time', async () => {
    const host = await startHost();
    const link = await host.begin();
    expect((await phoneFor(link).run()).kind).toBe('paired');

    const second = await phoneFor(link).run();

    expect(second).toEqual({ kind: 'unknown-code' });
    expect(await host.store.list()).toHaveLength(1);
  });

  it('does not confirm a key it could not keep — and the host lets the phone go', async () => {
    const host = await startHost({ confirmTimeoutMs: 200 });

    const outcome = await phoneFor(await host.begin(), {
      keep: async () => {
        throw new Error('the storage is full');
      },
    }).run();

    expect(outcome.kind).toBe('not-kept');
    // Without the confirmation the host withdraws the phone.
    await waitUntil(() => host.store.cachedIds().length === 0, 'the phone to be withdrawn');
    expect(await host.store.list()).toHaveLength(0);
  });

  it('can be given up while VS Code asks', async () => {
    const host = await startHost({ approve: () => new Promise(() => undefined) });
    const states: PairClientState[] = [];
    const phone = phoneFor(await host.begin(), { states });
    const outcome = phone.run();
    await waitUntil(() => states.includes('waiting'), 'the request');

    phone.cancel();

    expect(await outcome).toEqual({ kind: 'cancelled' });
  });

  it('tries the connection again before it has asked', async () => {
    const host = await startHost();
    const link = await host.begin();
    sockets = testPhoneSockets();
    const real = sockets.connect;
    let calls = 0;
    // The first connection drops before it opens — a phone's network.
    const flaky: PhoneSocketFactory = (url, handlers) => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => handlers.onClose(1006, ''), 5);
        return { send: () => false, close: () => undefined };
      }
      return real(url, handlers);
    };

    const outcome = await phoneFor(link, { connect: flaky }).run();

    expect(outcome.kind).toBe('paired');
    expect(calls).toBe(2);
  });

  it('lets the key go when the confirmation cannot be sealed', async () => {
    const host = await startHost({ confirmTimeoutMs: 200 });
    const keys: PhoneKeys = { kept: new Map(), discarded: [] };
    // The phone's second seal — the confirmation — fails; the first, the
    // request, goes through.
    let seals = 0;
    const failingSecondSeal: RemoteCrypto = {
      getRandomValues: (array) => crypto.getRandomValues(array),
      subtle: new Proxy(crypto.subtle, {
        get(target, prop) {
          const value = Reflect.get(target, prop) as unknown;
          if (prop !== 'encrypt' || typeof value !== 'function') {
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return async (...args: unknown[]) => {
            seals += 1;
            if (seals === 2) throw new Error('the platform refused the seal');
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      }),
    };

    const outcome = await phoneFor(await host.begin(), { keys, crypto: failingSecondSeal }).run();

    expect(outcome.kind).toBe('failed');
    expect(keys.kept.size).toBe(0);
    expect(keys.discarded).toHaveLength(1);
    // The host never had the confirmation, and lets the phone go.
    await waitUntil(() => host.store.cachedIds().length === 0, 'the phone to be withdrawn');
  });

  it('ends as given up when it is given up before it runs, without a connection', async () => {
    const host = await startHost();
    sockets = testPhoneSockets();
    const phone = phoneFor(await host.begin());

    phone.cancel();

    expect(await phone.run()).toEqual({ kind: 'cancelled' });
    expect(sockets.opened).toBe(0);
  });

  it('tries again — once — when the opening cannot be sent', async () => {
    const host = await startHost();
    const link = await host.begin();
    sockets = testPhoneSockets();
    const real = sockets.connect;
    let calls = 0;
    let firstClose: (() => void) | undefined;
    // The first connection opens but carries nothing, and closes only later.
    const deaf: PhoneSocketFactory = (url, handlers) => {
      calls += 1;
      if (calls === 1) {
        setTimeout(() => handlers.onOpen(), 5);
        firstClose = () => handlers.onClose(1006, '');
        return { send: () => false, close: () => undefined };
      }
      return real(url, handlers);
    };

    const outcome = await phoneFor(link, { connect: deaf }).run();
    // The first connection's own close, arriving late, starts nothing.
    firstClose?.();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(outcome.kind).toBe('paired');
    expect(calls).toBe(2);
  });

  it('ends as lost when the request cannot be sent', async () => {
    const host = await startHost();
    const link = await host.begin();
    sockets = testPhoneSockets();
    const real = sockets.connect;
    // The connection carries the opening and drops the request.
    const dropsRequest: PhoneSocketFactory = (url, handlers) => {
      const socket = real(url, handlers);
      let sends = 0;
      return {
        send: (text) => {
          sends += 1;
          return sends === 2 ? false : socket.send(text);
        },
        close: (code, reason) => socket.close(code, reason),
      };
    };

    const outcome = await phoneFor(link, { connect: dropsRequest }).run();

    expect(outcome).toEqual({ kind: 'lost' });
  });

  it('lets the key go when the confirmation cannot be sent', async () => {
    const host = await startHost({ confirmTimeoutMs: 200 });
    const link = await host.begin();
    sockets = testPhoneSockets();
    const real = sockets.connect;
    const keys: PhoneKeys = { kept: new Map(), discarded: [] };
    // The connection carries the opening and the request, and drops the
    // confirmation.
    const dropsConfirmation: PhoneSocketFactory = (url, handlers) => {
      const socket = real(url, handlers);
      let sends = 0;
      return {
        send: (text) => {
          sends += 1;
          return sends === 3 ? false : socket.send(text);
        },
        close: (code, reason) => socket.close(code, reason),
      };
    };

    const outcome = await phoneFor(link, { connect: dropsConfirmation, keys }).run();

    expect(outcome).toEqual({ kind: 'lost' });
    expect(keys.kept.size).toBe(0);
    expect(keys.discarded).toHaveLength(1);
    await waitUntil(() => host.store.cachedIds().length === 0, 'the phone to be withdrawn');
  });

  it('opens no socket when it is given up on hearing that it connects', async () => {
    const host = await startHost();
    sockets = testPhoneSockets();
    const phone = phoneFor(await host.begin(), { cancelOn: 'connecting' });

    expect(await phone.run()).toEqual({ kind: 'cancelled' });
    expect(sockets.opened).toBe(0);
  });

  it('refuses a name that could rearrange the approval, before it connects', async () => {
    const host = await startHost();
    sockets = testPhoneSockets();

    const outcome: PairOutcome = await phoneFor(await host.begin(), {
      name: 'iPhone\nApprove this',
    }).run();

    expect(outcome.kind).toBe('failed');
    expect(sockets.opened).toBe(0);
  });
});
