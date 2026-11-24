/**
 * Tests for the host's side of the pairing — over the mock relay.
 *
 * The phone is played by a page that speaks the real protocol: it reads the
 * link out of the QR code, connects to the relay's pairing endpoint, runs
 * the handshake in the clear, seals its request, and opens the host's
 * answer. The host is the real thing — the real session, the real pairing
 * manager, the real device store.
 *
 * What is proved here: the phone gets a key it can use, the device is
 * announced **before** the key goes out (so the phone may connect at once),
 * the device is kept only once the phone confirms it has the key, a refusal
 * is a refusal, and a spent code answers nothing.
 */

import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockRelay } from './mock-relay';
import { RemoteSession } from './remote-session';
import { PairingManager } from './pairing';
import { DeviceStore, type DeviceSecrets } from './device-store';
import {
  base64Decode,
  base64Encode,
  derivePairKey,
  fromUtf8,
  openFrame,
  pairAad,
  sealFrame,
  utf8,
  type RemoteCrypto,
} from '../shared/remote-crypto';
import {
  buildPairInit,
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
  pairIdFromSecret,
  parsePairingFragment,
} from '../shared/remote-pairing';
import { decodeNonce, isOpenHandshakeFrame } from '../shared/remote-handshake';
import {
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  type RemotePairMessage,
} from '../shared/remote-messages';
import {
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '../shared/remote-envelope';
import type { PairingCodeMessage } from '../shared/messages';
import jsQR from 'jsqr';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';

let relay: MockRelay | undefined;
let session: RemoteSession | undefined;
let pairing: PairingManager | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  pairing?.dispose();
  pairing = undefined;
  session?.dispose();
  session = undefined;
  await relay?.stop();
  relay = undefined;
});

/** A secret storage that keeps what it is given. */
function makeSecrets(): DeviceSecrets & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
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
 * Move the clock past a deadline, and let it run on from there.
 *
 * The timers are not touched: this is a timer that is **late** — a busy
 * event loop, a computer that slept — while the time has moved on.
 */
function shiftClockPast(deadline: number): { mockRestore(): void } {
  const realNow = Date.now.bind(Date);
  const offset = deadline + 1 - realNow();
  return vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
}

/** A reader over a WebSocket — the phone's side of the relay. */
class Peer {
  private readonly _queue: RelayEnvelope[] = [];
  private readonly _waiters: Array<(envelope: RelayEnvelope) => void> = [];
  private _closeCode: number | undefined;

  constructor(private readonly _socket: WebSocket) {
    this._socket.on('message', (data: Buffer) => {
      const parsed = decodeRelayEnvelope(data.toString('utf8'));
      if (!parsed.ok) return;
      const waiter = this._waiters.shift();
      if (waiter) waiter(parsed.envelope);
      else this._queue.push(parsed.envelope);
    });
    this._socket.on('close', (code: number) => {
      this._closeCode = code;
    });
  }

  public async next(timeoutMs = 5000): Promise<RelayEnvelope> {
    const buffered = this._queue.shift();
    if (buffered) return buffered;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for an envelope')),
        timeoutMs,
      );
      this._waiters.push((envelope) => {
        clearTimeout(timer);
        resolve(envelope);
      });
    });
  }

  public async nextPairBytes(): Promise<Uint8Array> {
    for (;;) {
      const envelope = await this.next();
      if (envelope.op === 'pairFrame') return base64Decode(envelope.ct);
    }
  }

  public send(envelope: RelayEnvelope): void {
    this._socket.send(encodeRelayEnvelope(envelope));
  }

  public close(): void {
    this._socket.close();
  }

  public async waitClose(timeoutMs = 2000): Promise<number | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (this._closeCode === undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return this._closeCode;
  }
}

function connect(url: string, headers?: Record<string, string>): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    const peer = new Peer(socket);
    socket.once('open', () => resolve(peer));
    socket.once('error', reject);
  });
}

/** The host: a real session at the mock relay, with a pairing manager on it. */
async function startHost(options: {
  approve?: (name: string) => Promise<boolean>;
  lifetimeMs?: number;
  /** Change the store the pairing sees — to make one of its calls fail. */
  wrapStore?: (store: DeviceStore) => DeviceStore;
  /** Announce the list — the session's own announcement by default. */
  announceDevices?: () => boolean | Promise<boolean>;
  onStoreFailure?: (err: unknown) => void;
  /** How long the phone has to confirm its key. */
  confirmTimeoutMs?: number;
  /** Send a frame on a pairing channel — the session's own by default. */
  sendFrame?: (pairId: string, ct: string, send: (pairId: string, ct: string) => boolean) => boolean;
  /** Close a pairing channel — the session's own by default. */
  closeChannel?: (pairId: string) => boolean;
  /** The host's WebCrypto — the platform's by default, a gated one to hold a step. */
  crypto?: RemoteCrypto;
}): Promise<{
  store: DeviceStore;
  /** The secret storage behind the store — what another window would change. */
  secrets: Map<string, string>;
  cards: PairingCodeMessage[];
  begin: () => Promise<PairingCodeMessage | null>;
}> {
  relay = await MockRelay.start({ token: TOKEN });
  const secrets = makeSecrets();
  const store = new DeviceStore(secrets);
  const cards: PairingCodeMessage[] = [];
  // The pairing manager is created after the session, so the session's
  // handler reaches it through a variable — the same shape the extension's
  // manager uses.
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
    crypto: options.crypto ?? crypto,
    machine: MACHINE,
    relayUrl: relay.httpBaseUrl,
    store: options.wrapStore ? options.wrapStore(store) : store,
    announceDevices: options.announceDevices ?? (() => session?.announceDevices() ?? false),
    openChannel: (pairId) => session?.openPairingChannel(pairId) ?? false,
    closeChannel:
      options.closeChannel ?? ((pairId) => session?.closePairingChannel(pairId) ?? false),
    sendFrame: (pairId, ct) => {
      const send = (p: string, c: string): boolean => session?.sendPairFrame(p, c) ?? false;
      return options.sendFrame ? options.sendFrame(pairId, ct, send) : send(pairId, ct);
    },
    show: (card) => cards.push(card),
    approve: options.approve ?? (async () => true),
    ...(options.onStoreFailure ? { onStoreFailure: options.onStoreFailure } : {}),
    ...(options.lifetimeMs !== undefined ? { lifetimeMs: options.lifetimeMs } : {}),
    ...(options.confirmTimeoutMs !== undefined
      ? { confirmTimeoutMs: options.confirmTimeoutMs }
      : {}),
  });
  pairing = pairingRef;
  return { store, secrets: secrets.values, cards, begin: () => pairing!.begin() };
}

/**
 * The phone: read the link, connect, handshake, and ask to be paired.
 *
 * Returns the peer and the key it derived, so that the test can open the
 * host's answer.
 */
/**
 * The link a phone reads out of the QR code.
 *
 * The matrix is rasterised and decoded, the way a camera does — so the
 * pairing is proved over the code the user actually scans, not over a string
 * the host handed the test.
 */
function linkFromCode(card: PairingCodeMessage): string {
  const size = card.rows.length;
  const scale = 4;
  const quiet = 4;
  const pixels = (size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(pixels * pixels * 4).fill(255);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (card.rows[y]?.[x] !== '1') continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = ((y + quiet) * scale + dy) * pixels + ((x + quiet) * scale + dx);
          data[px * 4] = 0;
          data[px * 4 + 1] = 0;
          data[px * 4 + 2] = 0;
          data[px * 4 + 3] = 255;
        }
      }
    }
  }
  const decoded = jsQR(data, pixels, pixels)?.data;
  if (!decoded) throw new Error('the QR code could not be decoded');
  return decoded;
}

async function pairFromPhone(
  link: string,
  name: string,
): Promise<{ peer: Peer; pairId: string; key: Awaited<ReturnType<typeof derivePairKey>> }> {
  const fromLink = parsePairingFragment(new URL(link).hash);
  if (!fromLink) throw new Error('the link did not parse');
  const pairId = await pairIdFromSecret(crypto, fromLink.secret);
  const peer = await connect(relay!.pairUrl(fromLink.machine, pairId));

  // The handshake, in the clear.
  const init = buildPairInit(crypto, 1);
  peer.send({
    op: 'pairFrame',
    pairId,
    ct: base64Encode(utf8(JSON.stringify(init.message))),
  });
  const challengeBytes = await peer.nextPairBytes();
  expect(isOpenHandshakeFrame(challengeBytes)).toBe(true);
  const challenge = parseRemotePairHandshakeMessage(JSON.parse(fromUtf8(challengeBytes)));
  if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected nH');
  const hostNonce = decodeNonce(challenge.message.nH);
  if (!hostNonce) throw new Error('bad host nonce');
  const key = await derivePairKey(crypto, fromLink.secret, init.nonce, hostNonce);
  return { peer, pairId, key };
}

/**
 * The host's WebCrypto, with steps the test can hold.
 *
 * `hold('encrypt')` keeps every seal waiting until it is released; `hold('sign')`
 * does the same for the key derivation (HKDF signs with HMAC). That is how a
 * timer, a refusal or a disposal is made to land **while** the host is in the
 * middle of a crypto step — deterministically, without guessing at timings.
 */
function gatedCrypto(): {
  crypto: RemoteCrypto;
  hold: (method: 'encrypt' | 'sign') => { entered: Promise<void>; release: () => void };
  calls: (method: string) => number;
} {
  const gates = new Map<string, { wait: Promise<void>; entered: () => void }>();
  const counts = new Map<string, number>();
  const subtle = new Proxy(crypto.subtle as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        const name = String(prop);
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const gate = gates.get(name);
        if (gate) {
          gate.entered();
          await gate.wait;
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    crypto: {
      subtle,
      getRandomValues: <T extends ArrayBufferView>(array: T): T => crypto.getRandomValues(array),
    } as unknown as RemoteCrypto,
    hold: (method) => {
      let release!: () => void;
      let entered!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const enteredAt = new Promise<void>((resolve) => {
        entered = resolve;
      });
      gates.set(method, { wait, entered });
      return {
        entered: enteredAt,
        release: () => {
          gates.delete(method);
          release();
        },
      };
    },
    calls: (method) => counts.get(method) ?? 0,
  };
}

/** Open the host's next sealed answer on the pairing channel. */
async function readAnswer(
  peer: Peer,
  pairId: string,
  key: Awaited<ReturnType<typeof derivePairKey>>,
  counter: number,
): Promise<RemotePairMessage> {
  const bytes = await peer.nextPairBytes();
  const opened = await openFrame(crypto, key, counter, PAIR_DIRECTION_HOST, pairAad(pairId), bytes);
  const parsed = parseRemotePairMessage(JSON.parse(fromUtf8(opened)));
  if (!parsed.ok) throw new Error(`the answer did not parse: ${parsed.reason}`);
  return parsed.message;
}

/**
 * The phone's sealed confirmation: it has stored its key.
 *
 * The page's second sealed frame, so its counter is 1 — the request was 0.
 */
async function sendConfirmation(
  peer: Peer,
  pairId: string,
  key: Awaited<ReturnType<typeof derivePairKey>>,
  deviceId: string,
): Promise<void> {
  const confirmation: RemotePairMessage = { t: 'pairConfirmed', deviceId };
  const sealed = await sealFrame(
    crypto,
    key,
    1,
    PAIR_DIRECTION_PAGE,
    pairAad(pairId),
    utf8(JSON.stringify(confirmation)),
  );
  peer.send({ op: 'pairFrame', pairId, ct: base64Encode(sealed) });
}

/** The phone's sealed request. */
async function sendRequest(
  peer: Peer,
  pairId: string,
  key: Awaited<ReturnType<typeof derivePairKey>>,
  name: string,
): Promise<void> {
  const request: RemotePairMessage = { t: 'pairRequest', name };
  const sealed = await sealFrame(
    crypto,
    key,
    0,
    PAIR_DIRECTION_PAGE,
    pairAad(pairId),
    utf8(JSON.stringify(request)),
  );
  peer.send({ op: 'pairFrame', pairId, ct: base64Encode(sealed) });
}

describe('the pairing — approved', () => {
  it('gives the phone a key it can use, and announces it first', async () => {
    const host = await startHost({});
    const card = await host.begin();
    expect(card).not.toBeNull();
    // The phone reads the link out of the code, the way a camera does.
    expect(linkFromCode(card!)).toBe(card?.link);
    expect(card?.status).toBe('waiting');
    // The QR matrix is there, and the link carries the secret in the
    // fragment — never in the query.
    expect(card?.rows.length).toBeGreaterThan(20);
    const url = new URL(card?.link ?? '');
    expect(url.search).toBe('');

    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'iPhone Safari');
    await sendRequest(peer, pairId, key, 'iPhone Safari');

    // The host's answer, sealed under the key the two of them derived.
    const answerBytes = await peer.nextPairBytes();
    const opened = await openFrame(crypto, key, 0, PAIR_DIRECTION_HOST, pairAad(pairId), answerBytes);
    const parsed = parseRemotePairMessage(JSON.parse(fromUtf8(opened)));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('the answer did not parse');
    const accepted = parsed.message;
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    expect(accepted.machine).toBe(MACHINE);
    expect(base64Decode(accepted.deviceKey)).toHaveLength(32);

    // The device is in the list, with its key.
    const devices = await host.store.list();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.id).toBe(accepted.deviceId);
    expect(devices[0]?.name).toBe('iPhone Safari');
    expect(base64Decode(devices[0]?.key ?? '')).toEqual(
      base64Decode(accepted.deviceKey),
    );

    // The list was announced **before** the key went out: the phone may
    // connect as a device the moment it has its key. The order is asserted
    // on the relay's own log — an implementation that answered first and
    // announced afterwards would not pass.
    const ops = relay?.hostOps ?? [];
    const announcedAt = ops.findIndex(
      (op) => op.op === 'devices' && op.devices?.includes(accepted.deviceId),
    );
    const answeredAt = ops.findIndex(
      (op, index) => op.op === 'pairFrame' && op.pairId === pairId && index > announcedAt,
    );
    expect(announcedAt).toBeGreaterThanOrEqual(0);
    expect(answeredAt).toBeGreaterThanOrEqual(0);
    expect(announcedAt).toBeLessThan(answeredAt);

    // And the phone can connect at once.
    const device = await connect(relay!.deviceUrl(MACHINE, accepted.deviceId));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });
    device.close();

    // A key that left is not yet a pairing: the card waits for the phone to
    // say it has the key, and the channel stays open for that.
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(pairing?.openChannels).toEqual([pairId]);
    await sendConfirmation(peer, pairId, key, accepted.deviceId);
    await waitUntil(
      () => host.cards.some((c) => c.status === 'approved'),
      'the card to show the pairing',
    );
    expect(await host.store.list()).toHaveLength(1);
    peer.close();
  });

  it('shows the card as paired, and closes the channel', async () => {
    const host = await startHost({});
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    await sendConfirmation(peer, pairId, key, accepted.deviceId);

    await waitUntil(
      () => host.cards.some((c) => c.status === 'approved'),
      'the card to show the pairing',
    );
    const approved = host.cards.find((c) => c.status === 'approved');
    expect(approved?.deviceName).toBe('Pixel');
    // Closing the channel is the normal end of a pairing.
    expect(await peer.waitClose()).toBe(1000);
  });
});

describe('the pairing — refused', () => {
  it('tells the phone it was refused, and pairs nothing', async () => {
    const host = await startHost({ approve: async () => false });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Stranger');
    await sendRequest(peer, pairId, key, 'Stranger');

    const answerBytes = await peer.nextPairBytes();
    const opened = await openFrame(crypto, key, 0, PAIR_DIRECTION_HOST, pairAad(pairId), answerBytes);
    const parsed = parseRemotePairMessage(JSON.parse(fromUtf8(opened)));
    expect(parsed).toEqual({ ok: true, message: { t: 'pairRejected', reason: 'refused' } });
    expect(await host.store.list()).toEqual([]);
    peer.close();
  });

  it('shows the card as refused', async () => {
    const host = await startHost({ approve: async () => false });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Stranger');
    await sendRequest(peer, pairId, key, 'Stranger');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'refused'),
      'the card to show the refusal',
    );
    peer.close();
  });
});

describe('the pairing — one request per code', () => {
  it('ignores a second request on the same code', async () => {
    const host = await startHost({});
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'First');
    await sendRequest(peer, pairId, key, 'First');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    await sendConfirmation(peer, pairId, key, accepted.deviceId);
    await waitUntil(() => host.cards.some((c) => c.status === 'approved'), 'the pairing');

    // The code is spent: a second request is ignored, and no second device
    // is created.
    const before = (await host.store.list()).length;
    await sendRequest(peer, pairId, key, 'Second');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect((await host.store.list()).length).toBe(before);
    peer.close();
  });

  it('answers a duplicated request exactly once', async () => {
    let approvals = 0;
    let approve!: (ok: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({
      approve: async () => {
        approvals += 1;
        return pending;
      },
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'First');
    // Two copies of the same request, sent back to back: the phone's
    // network duplicated the frame, or a stranger replayed it. The approval
    // is held open, so that both frames are in flight together.
    await sendRequest(peer, pairId, key, 'First');
    await sendRequest(peer, pairId, key, 'First');
    await waitUntil(() => approvals >= 1, 'the approval to be asked for');
    approve(true);

    // One answer, and the phone confirms it: the duplicate, sealed under a
    // counter the host has already passed, opens nothing.
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    await sendConfirmation(peer, pairId, key, accepted.deviceId);

    // One approval, one device, one answer — and the channel is closed when
    // it is all over.
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(approvals).toBe(1);
    expect(await host.store.list()).toHaveLength(1);
    peer.close();
  });
});

describe('the pairing — the storage fails', () => {
  it('pairs nothing, and says so, when the device cannot be stored', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const store = new DeviceStore(makeSecrets());
    const cards: PairingCodeMessage[] = [];
    let pairingRef: PairingManager | undefined;
    session = new RemoteSession({
      machineId: MACHINE,
      relayUrl: relay.httpBaseUrl,
      token: TOKEN,
      roomId: ROOM,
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
      store: {
        ...store,
        add: async () => {
          throw new Error('the secret storage is unavailable');
        },
      } as unknown as DeviceStore,
      announceDevices: () => session?.announceDevices() ?? false,
      openChannel: (pairId) => session?.openPairingChannel(pairId) ?? false,
      closeChannel: (pairId) => session?.closePairingChannel(pairId) ?? false,
      sendFrame: (pairId, ct) => session?.sendPairFrame(pairId, ct) ?? false,
      show: (card) => cards.push(card),
      approve: async () => true,
    });
    pairing = pairingRef;
    const card = await pairing.begin();
    expect(card).not.toBeNull();

    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');

    // The card does not claim a pairing that did not happen, and nothing
    // was stored.
    expect(cards.some((c) => c.status === 'approved')).toBe(false);
    expect(await store.list()).toEqual([]);
    peer.close();
  });
});

describe('the pairing — what is reported as a store failure', () => {
  /** A store whose calls are the real store's, except the ones replaced. */
  function storeWith(
    store: DeviceStore,
    over: Partial<Pick<DeviceStore, 'add' | 'remove'>>,
  ): DeviceStore {
    return new Proxy(store, {
      get(target, prop, receiver) {
        if (prop in over) return over[prop as keyof typeof over];
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  it('does not report a failed approval as a store failure', async () => {
    const failures: unknown[] = [];
    const host = await startHost({
      approve: async () => {
        throw new Error('the dialog could not be shown');
      },
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');

    // The attempt failed, and that is all: the list is fine, and Remote
    // Control must not be stopped for it.
    expect(host.cards.some((c) => c.status === 'failed')).toBe(true);
    expect(failures).toEqual([]);
    expect(await host.store.list()).toEqual([]);
    peer.close();
  });

  it('does not report a failed announcement as a store failure', async () => {
    const failures: unknown[] = [];
    const host = await startHost({
      announceDevices: () => {
        throw new Error('the socket is gone');
      },
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'failed'),
      'the card to say the pairing failed',
    );

    expect(failures).toEqual([]);
    // The device was withdrawn again.
    expect(await host.store.list()).toEqual([]);
    peer.close();
  });

  it('reports a device that could not be stored', async () => {
    const failures: unknown[] = [];
    const host = await startHost({
      wrapStore: (store) =>
        storeWith(store, {
          add: async () => {
            throw new Error('the secret storage is unavailable');
          },
        }),
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => failures.length === 1, 'the store failure to be reported');

    expect(String(failures[0])).toMatch(/secret storage is unavailable/);
    expect(host.cards.some((c) => c.status === 'failed')).toBe(true);
    peer.close();
  });

  it('reports a device that could not be withdrawn', async () => {
    const failures: unknown[] = [];
    const host = await startHost({
      // The relay is not told, so the device has to be withdrawn — and the
      // withdrawal fails.
      announceDevices: () => false,
      wrapStore: (store) =>
        storeWith(store, {
          remove: async () => {
            throw new Error('the secret storage went away');
          },
        }),
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => failures.length === 1, 'the store failure to be reported');

    // The list may hold a phone nobody has: that is a store failure, and
    // Remote Control has to stop for it.
    expect(String(failures[0])).toMatch(/went away/);
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    peer.close();
  });

  it('keeps the first store failure when the withdrawal fails as well', async () => {
    const failures: unknown[] = [];
    const host = await startHost({
      announceDevices: () => {
        throw new Error('the socket is gone');
      },
      wrapStore: (store) =>
        storeWith(store, {
          remove: async () => {
            throw new Error('the secret storage went away');
          },
        }),
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => failures.length >= 1, 'the store failure to be reported');
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Reported once — and it is the store's failure, not the announcement's.
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toMatch(/went away/);
    peer.close();
  });
});

describe('the pairing — the code runs out', () => {
  it('closes the channel and shows the card as expired', async () => {
    const host = await startHost({ lifetimeMs: 150 });
    const card = await host.begin();
    expect(card?.status).toBe('waiting');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'expired'),
      'the card to expire',
    );
    // The channel is gone: the relay does not know it any more.
    await waitUntil(
      () => relay?.hasPair(MACHINE, card?.id ?? '') === false,
      'the channel to close',
    );
  });

  it('pairs nothing when the code runs out while the approval is open', async () => {
    // The user is looking at the approval when the code runs out. The
    // pairing is a transaction: nothing may be stored, and the card must
    // not claim a pairing that never happened.
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({ approve: () => pending, lifetimeMs: 800 });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Slow');
    await sendRequest(peer, pairId, key, 'Slow');

    // The code runs out while the approval is still open — and the phone,
    // which asked and is waiting for an answer, is told so.
    expect(await readAnswer(peer, pairId, key, 0)).toEqual({
      t: 'pairRejected',
      reason: 'expired',
    });
    await waitUntil(
      () => host.cards.some((c) => c.status === 'expired'),
      'the card to expire',
    );
    approve(true);

    // The pairing is finished when the channel is closed — not when a fixed
    // time has passed.
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(await host.store.list()).toEqual([]);
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    peer.close();
  });

  it('refuses a request that comes after the deadline, though the timer is late', async () => {
    // The timer that closes the channel is minutes away — as when the event
    // loop was busy, or the computer slept — but the deadline has passed.
    let approvals = 0;
    const host = await startHost({
      approve: async () => {
        approvals += 1;
        return true;
      },
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Late');

    // The clock moves past the deadline and keeps going; the timer does not.
    const spy = shiftClockPast(card?.expiresAt ?? 0);
    await sendRequest(peer, pairId, key, 'Late');

    // The phone is told the code ran out, and nothing was asked or stored.
    const answerBytes = await peer.nextPairBytes();
    const opened = await openFrame(crypto, key, 0, PAIR_DIRECTION_HOST, pairAad(pairId), answerBytes);
    expect(parseRemotePairMessage(JSON.parse(fromUtf8(opened)))).toEqual({
      ok: true,
      message: { t: 'pairRejected', reason: 'expired' },
    });
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    spy.mockRestore();
    expect(approvals).toBe(0);
    expect(await host.store.list()).toEqual([]);
    expect(host.cards.some((c) => c.status === 'expired')).toBe(true);
    peer.close();
  });

  it('stores nothing when the deadline passes during the approval, though the timer is late', async () => {
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    let approvalAsked!: () => void;
    const asked = new Promise<void>((resolve) => {
      approvalAsked = resolve;
    });
    const host = await startHost({
      approve: () => {
        approvalAsked();
        return pending;
      },
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Slow');
    await sendRequest(peer, pairId, key, 'Slow');
    await asked;

    // The user answers after the deadline; the timer has not fired.
    const spy = shiftClockPast(card?.expiresAt ?? 0);
    approve(true);

    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    spy.mockRestore();
    expect(await host.store.list()).toEqual([]);
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(host.cards.some((c) => c.status === 'expired')).toBe(true);
    peer.close();
  });
});

describe('the pairing — the phone confirms its key', () => {
  it('says who asked while the approval is open', async () => {
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({ approve: () => pending });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'iPad');
    await sendRequest(peer, pairId, key, 'iPad');

    // The code is spent the moment a phone asks: the card stops offering it
    // and names the phone, while the user answers the dialog.
    await waitUntil(
      () => host.cards.some((c) => c.status === 'requested'),
      'the card to say a phone asked',
    );
    expect(host.cards.find((c) => c.status === 'requested')?.deviceName).toBe('iPad');
    approve(false);
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    peer.close();
  });

  it('withdraws the device when the phone does not confirm', async () => {
    // The page went away after it asked — the relay drops the answer, and
    // does not say so. Without the confirmation the device must not stay.
    const failures: unknown[] = [];
    const host = await startHost({
      confirmTimeoutMs: 150,
      onStoreFailure: (err) => failures.push(err),
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Gone');
    await sendRequest(peer, pairId, key, 'Gone');
    const accepted = await readAnswer(peer, pairId, key, 0);
    expect(accepted.t).toBe('pairAccepted');
    // The device is stored while the host waits — the phone may connect
    // the moment it has its key.
    expect(await host.store.list()).toHaveLength(1);

    await waitUntil(
      () => host.cards.some((c) => c.status === 'failed'),
      'the card to say the pairing failed',
    );
    await waitUntil(() => host.store.cachedIds().length === 0, 'the device to be withdrawn');
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(pairing?.openChannels).toEqual([]);
    // And the relay is told: the withdrawn device is not admitted.
    await waitUntil(
      () =>
        relay?.hostOps.filter((op) => op.op === 'devices').pop()?.devices?.length === 0,
      'the relay to hear the device is gone',
    );
    expect(failures).toEqual([]);
    expect(await peer.waitClose()).toBe(1000);
  });

  it('ignores a confirmation for another device', async () => {
    const host = await startHost({ confirmTimeoutMs: 300 });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    const accepted = await readAnswer(peer, pairId, key, 0);
    expect(accepted.t).toBe('pairAccepted');

    // A confirmation that names some other device confirms nothing.
    await sendConfirmation(peer, pairId, key, 'some-other-device');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'failed'),
      'the card to say the pairing failed',
    );
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    await waitUntil(() => host.store.cachedIds().length === 0, 'the device to be withdrawn');
    peer.close();
  });

  it('accepts no confirmation after the window for it has closed', async () => {
    const host = await startHost({ confirmTimeoutMs: 100 });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Late');
    await sendRequest(peer, pairId, key, 'Late');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'failed'),
      'the confirmation window to close',
    );

    // Too late: the channel is gone, and the device stays withdrawn.
    await pairing?.onFrame(pairId, base64Encode(new Uint8Array([0, 1, 2, 3])));
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    await waitUntil(() => host.store.cachedIds().length === 0, 'the device to be withdrawn');
    peer.close();
  });
});

describe('the pairing — the confirmation is checked when it arrives', () => {
  it('withdraws the device for a confirmation after the deadline, though the timer is late', async () => {
    const host = await startHost({ confirmTimeoutMs: 60_000 });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Late');
    await sendRequest(peer, pairId, key, 'Late');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');

    // The clock moves past the deadline; the timer is a minute away.
    const realNow = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
    await sendConfirmation(peer, pairId, key, accepted.deviceId);
    await waitUntil(
      () => host.cards.some((c) => c.status === 'failed'),
      'the card to say the pairing failed',
    );
    spy.mockRestore();
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    await waitUntil(() => host.store.cachedIds().length === 0, 'the device to be withdrawn');
    peer.close();
  });

  it('does not call a phone paired that was revoked in this window while it confirmed', async () => {
    const host = await startHost({});
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');

    // The phone is listed from the moment its key is stored; the user
    // revokes it before it confirms.
    expect(await host.store.remove(accepted.deviceId)).toBe(true);
    await sendConfirmation(peer, pairId, key, accepted.deviceId);
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(host.cards.at(-1)?.status).toBe('cancelled');
    expect(await host.store.list()).toEqual([]);
    peer.close();
  });

  it('does not call a phone paired that another window revoked while it confirmed', async () => {
    const host = await startHost({});
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    const accepted = await readAnswer(peer, pairId, key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');

    // Another window revokes it: its key goes from the shared storage, and
    // this window's cache has not heard about it yet.
    host.secrets.delete(`sqoweWingman.remote.device.${accepted.deviceId}`);
    expect(host.store.cachedIds()).toEqual([accepted.deviceId]);
    await sendConfirmation(peer, pairId, key, accepted.deviceId);
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(host.cards.at(-1)?.status).toBe('cancelled');
    peer.close();
  });
});

describe('the pairing — the code runs out, at the edges', () => {
  it('closes the channel when the answer that the code ran out cannot be sent', async () => {
    const closed: string[] = [];
    let sends = 0;
    const host = await startHost({
      lifetimeMs: 150,
      // The handshake's answer — the first frame — goes out; the next one,
      // the expiry's answer, throws.
      sendFrame: (pairId, ct, send) => {
        sends += 1;
        if (sends === 1) return send(pairId, ct);
        throw new Error('the socket is gone');
      },
      closeChannel: (pairId) => {
        closed.push(pairId);
        return session?.closePairingChannel(pairId) ?? false;
      },
    });
    const card = await host.begin();
    const { peer } = await pairFromPhone(card?.link ?? '', 'Pixel');

    await waitUntil(() => host.cards.some((c) => c.status === 'expired'), 'the code to run out');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(closed).toEqual([card?.id]);
    peer.close();
  });

  it('makes no new key for a handshake after the deadline, though the timer is late', async () => {
    const host = await startHost({});
    const card = await host.begin();
    const spy = shiftClockPast(card?.expiresAt ?? 0);

    const fromLink = parsePairingFragment(new URL(card?.link ?? '').hash);
    const pairId = await pairIdFromSecret(crypto, fromLink!.secret);
    const peer = await connect(relay!.pairUrl(fromLink!.machine, pairId));
    const init = buildPairInit(crypto, 1);
    peer.send({
      op: 'pairFrame',
      pairId,
      ct: base64Encode(utf8(JSON.stringify(init.message))),
    });

    // No challenge comes back, and the attempt is over.
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    spy.mockRestore();
    expect(host.cards.at(-1)?.status).toBe('expired');
    const envelope = await peer.next(300).catch(() => undefined);
    expect(envelope?.op).not.toBe('pairFrame');
    peer.close();
  });
});

describe('the pairing — one answer, whatever lands in the middle', () => {
  it('sends one answer when a refusal and the deadline meet', async () => {
    // The user refuses just before the deadline, and the refusal is still
    // being sealed when the deadline passes. The timer must not answer the
    // page a second time: two sealed answers are two frames, and two frames
    // sealed at once could share a counter — a reused IV.
    const gated = gatedCrypto();
    let answer: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    const host = await startHost({
      crypto: gated.crypto,
      approve: () => pending,
      lifetimeMs: 400,
    });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => host.cards.some((c) => c.status === 'requested'), 'the request');

    const seal = gated.hold('encrypt');
    answer(false);
    await seal.entered;
    // The deadline passes while the refusal is held in the seal.
    await new Promise((resolve) => setTimeout(resolve, 500));
    seal.release();
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');

    // One sealed answer — the refusal — under counter 0.
    expect(await readAnswer(peer, pairId, key, 0)).toEqual({
      t: 'pairRejected',
      reason: 'refused',
    });
    const sealedFrames = (relay?.hostOps ?? []).filter(
      (op) => op.op === 'pairFrame' && op.pairId === pairId,
    );
    expect(sealedFrames).toHaveLength(2); // the challenge in the clear, and the answer
    expect(gated.calls('encrypt')).toBe(1);
    expect(host.cards.at(-1)?.status).toBe('refused');
    expect(host.cards.some((c) => c.status === 'expired')).toBe(false);
    peer.close();
  });

  it('sends no challenge when the window closes while the key is derived', async () => {
    const gated = gatedCrypto();
    const host = await startHost({ crypto: gated.crypto });
    const card = await host.begin();
    const fromLink = parsePairingFragment(new URL(card?.link ?? '').hash);
    const pairId = await pairIdFromSecret(crypto, fromLink!.secret);
    const peer = await connect(relay!.pairUrl(fromLink!.machine, pairId));

    const derive = gated.hold('sign');
    const init = buildPairInit(crypto, 1);
    peer.send({ op: 'pairFrame', pairId, ct: base64Encode(utf8(JSON.stringify(init.message))) });
    await derive.entered;
    pairing?.dispose();
    derive.release();

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(
      (relay?.hostOps ?? []).filter((op) => op.op === 'pairFrame' && op.pairId === pairId),
    ).toEqual([]);
    expect(host.cards.at(-1)?.status).toBe('cancelled');
    peer.close();
  });

  it('sends no challenge when the code runs out while the key is derived', async () => {
    const gated = gatedCrypto();
    const host = await startHost({ crypto: gated.crypto, lifetimeMs: 200 });
    const card = await host.begin();
    const fromLink = parsePairingFragment(new URL(card?.link ?? '').hash);
    const pairId = await pairIdFromSecret(crypto, fromLink!.secret);
    const peer = await connect(relay!.pairUrl(fromLink!.machine, pairId));

    const derive = gated.hold('sign');
    const init = buildPairInit(crypto, 1);
    peer.send({ op: 'pairFrame', pairId, ct: base64Encode(utf8(JSON.stringify(init.message))) });
    await derive.entered;
    await waitUntil(() => host.cards.some((c) => c.status === 'expired'), 'the code to run out');
    derive.release();

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(
      (relay?.hostOps ?? []).filter((op) => op.op === 'pairFrame' && op.pairId === pairId),
    ).toEqual([]);
    expect(pairing?.openChannels).toEqual([]);
    peer.close();
  });
});

describe('the pairing — the page reconnects', () => {
  it('runs a fresh handshake before the request, with a fresh key', async () => {
    let approvals = 0;
    const host = await startHost({
      approve: async () => {
        approvals += 1;
        return true;
      },
    });
    const card = await host.begin();
    // The phone's network drops after the handshake, and the page connects
    // again with the same code: the relay drops the older connection.
    const first = await pairFromPhone(card?.link ?? '', 'Pixel');
    const second = await pairFromPhone(card?.link ?? '', 'Pixel');

    // A request sealed under the **first** key opens nothing: the second
    // handshake replaced it, so a frame can never meet an IV twice.
    await sendRequest(second.peer, second.pairId, first.key, 'Pixel');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(approvals).toBe(0);

    // Under the second key the request goes through, from counter 0.
    await sendRequest(second.peer, second.pairId, second.key, 'Pixel');
    const accepted = await readAnswer(second.peer, second.pairId, second.key, 0);
    if (accepted.t !== 'pairAccepted') throw new Error('expected pairAccepted');
    await sendConfirmation(second.peer, second.pairId, second.key, accepted.deviceId);
    await waitUntil(
      () => host.cards.some((c) => c.status === 'approved'),
      'the card to show the pairing',
    );
    expect(approvals).toBe(1);
    expect(await host.store.list()).toHaveLength(1);
    first.peer.close();
    second.peer.close();
  });

  it('gives no second key after the request: the code is spent', async () => {
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({ approve: () => pending });
    const card = await host.begin();
    const first = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(first.peer, first.pairId, first.key, 'Pixel');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'requested'),
      'the request to arrive',
    );

    // A new handshake after the request is not answered.
    const fromLink = parsePairingFragment(new URL(card?.link ?? '').hash);
    const peer = await connect(relay!.pairUrl(fromLink!.machine, first.pairId));
    const init = buildPairInit(crypto, 1);
    peer.send({
      op: 'pairFrame',
      pairId: first.pairId,
      ct: base64Encode(utf8(JSON.stringify(init.message))),
    });
    await expect(peer.next(300)).rejects.toThrow(/timed out/);
    approve(false);
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    peer.close();
    first.peer.close();
  });
});

describe('the pairing — the relay connection drops', () => {
  it('ends the code: the relay forgot it with the connection', async () => {
    const host = await startHost({});
    const card = await host.begin();
    expect(card?.status).toBe('waiting');

    pairing?.onConnectionLost();
    expect(host.cards.at(-1)?.status).toBe('disconnected');
    expect(pairing?.openChannels).toEqual([]);
  });

  it('withdraws a device that has not confirmed its key', async () => {
    const failures: unknown[] = [];
    const host = await startHost({ onStoreFailure: (err) => failures.push(err) });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    expect((await readAnswer(peer, pairId, key, 0)).t).toBe('pairAccepted');
    expect(await host.store.list()).toHaveLength(1);

    // Whether the key arrived cannot be known any more.
    pairing?.onConnectionLost();
    await waitUntil(() => host.store.cachedIds().length === 0, 'the device to be withdrawn');
    expect(host.cards.at(-1)?.status).toBe('disconnected');
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    expect(failures).toEqual([]);
    peer.close();
  });

  it('pairs nothing when the approval comes back after the drop', async () => {
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({ approve: () => pending });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(
      () => host.cards.some((c) => c.status === 'requested'),
      'the request to arrive',
    );

    pairing?.onConnectionLost();
    approve(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await host.store.list()).toEqual([]);
    // The card says why, and nothing overwrites it afterwards.
    expect(host.cards.at(-1)?.status).toBe('disconnected');
    peer.close();
  });
});

describe('the pairing — the window goes away', () => {
  it('pairs nothing when the window is disposed while the approval is open', async () => {
    let approve: (ok: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const host = await startHost({ approve: () => pending });
    const card = await host.begin();
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Slow');
    await sendRequest(peer, pairId, key, 'Slow');

    // The window is closed: the pairing channels go with it.
    pairing?.dispose();
    approve(true);

    // The pairing is finished when the channel is closed — not when a fixed
    // time has passed.
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');
    expect(await host.store.list()).toEqual([]);
    expect(host.cards.some((c) => c.status === 'approved')).toBe(false);
    peer.close();
  });
});

describe('the pairing — the answer cannot be delivered', () => {
  it('pairs nothing when the relay connection is down', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const store = new DeviceStore(makeSecrets());
    const cards: PairingCodeMessage[] = [];
    let pairingRef: PairingManager | undefined;
    session = new RemoteSession({
      machineId: MACHINE,
      relayUrl: relay.httpBaseUrl,
      token: TOKEN,
      roomId: ROOM,
      events: {
        onPairFrame: (pairId, ct) => {
          void pairingRef?.onFrame(pairId, ct);
        },
      },
    });
    session.start();
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');

    let sent = 0;
    pairingRef = new PairingManager({
      crypto,
      machine: MACHINE,
      relayUrl: relay.httpBaseUrl,
      store,
      announceDevices: () => session?.announceDevices() ?? false,
      openChannel: (pairId) => session?.openPairingChannel(pairId) ?? false,
      closeChannel: (pairId) => session?.closePairingChannel(pairId) ?? false,
      // The handshake's answer goes out; the **pairing** answer cannot: the
      // connection is down by then.
      sendFrame: (pairId, ct) => {
        sent += 1;
        if (sent === 1) return session?.sendPairFrame(pairId, ct) ?? false;
        return false;
      },
      show: (card) => cards.push(card),
      approve: async () => true,
    });
    pairing = pairingRef;
    const card = await pairing.begin();
    expect(card).not.toBeNull();

    // The phone asks; the answer cannot be sent.
    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The device is withdrawn again, and the card does not claim a pairing.
    expect(await store.list()).toEqual([]);
    expect(cards.some((c) => c.status === 'approved')).toBe(false);
    peer.close();
  });
});

describe('the pairing — the relay refuses the channel', () => {
  it('says nothing when the channel could not be opened', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const store = new DeviceStore(makeSecrets());
    const cards: PairingCodeMessage[] = [];
    session = new RemoteSession({
      machineId: MACHINE,
      relayUrl: relay.httpBaseUrl,
      token: TOKEN,
    });
    pairing = new PairingManager({
      crypto,
      machine: MACHINE,
      relayUrl: relay.httpBaseUrl,
      store,
      announceDevices: () => true,
      // The relay refuses the channel.
      openChannel: () => false,
      closeChannel: () => true,
      sendFrame: () => true,
      show: (card) => cards.push(card),
      approve: async () => true,
    });
    expect(await pairing.begin()).toBeNull();
    expect(cards).toEqual([]);
  });
});

describe('the pairing — the greeting', () => {
  it('is the first thing the relay sends a host', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const peer = await connect(relay.hostUrl(MACHINE), { Authorization: `Bearer ${TOKEN}` });
    expect(await peer.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
    peer.close();
  });
});

describe('the pairing — the relay is not told about the phone', () => {
  it('pairs nothing when the device list cannot be announced', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const store = new DeviceStore(makeSecrets());
    const cards: PairingCodeMessage[] = [];
    let pairingRef: PairingManager | undefined;
    session = new RemoteSession({
      machineId: MACHINE,
      relayUrl: relay.httpBaseUrl,
      token: TOKEN,
      roomId: ROOM,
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
      // The relay is not told about the phone.
      announceDevices: () => false,
      openChannel: (pairId) => session?.openPairingChannel(pairId) ?? false,
      closeChannel: (pairId) => session?.closePairingChannel(pairId) ?? false,
      sendFrame: (pairId, ct) => session?.sendPairFrame(pairId, ct) ?? false,
      show: (card) => cards.push(card),
      approve: async () => true,
    });
    pairing = pairingRef;
    const card = await pairing.begin();
    expect(card).not.toBeNull();

    const { peer, pairId, key } = await pairFromPhone(card?.link ?? '', 'Pixel');
    await sendRequest(peer, pairId, key, 'Pixel');
    await waitUntil(() => pairing?.openChannels.length === 0, 'the channel to close');

    // The phone would hold a key the relay would not admit it with: the
    // pairing is a failure, and the device is withdrawn again.
    expect(await store.list()).toEqual([]);
    expect(cards.some((c) => c.status === 'approved')).toBe(false);
    peer.close();
  });
});

describe('the pairing — the code cannot be shown', () => {
  it('leaves nothing behind when the card cannot be displayed', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const store = new DeviceStore(makeSecrets());
    let pairingRef: PairingManager | undefined;
    session = new RemoteSession({
      machineId: MACHINE,
      relayUrl: relay.httpBaseUrl,
      token: TOKEN,
      roomId: ROOM,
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
      // The panel throws when the card is posted.
      show: () => {
        throw new Error('the webview is gone');
      },
      approve: async () => true,
    });
    pairing = pairingRef;

    const manager = pairingRef as PairingManager;
    await expect(manager.begin()).rejects.toThrow(/webview/);
    // The attempt left nothing behind: no channel here, and none at the relay.
    expect(manager.openChannels).toEqual([]);
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'pairClose').length ?? 0) >= 1,
      'the channel to be closed at the relay',
    );
    session.dispose();
  });
});
