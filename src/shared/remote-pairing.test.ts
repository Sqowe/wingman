/**
 * Tests for the pairing channel — the ids, the link, the handshake, and a
 * whole pairing over a real socket through the mock relay.
 */

import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from '../remote/mock-relay';
import {
  base64Decode,
  base64Encode,
  base64UrlDecode,
  derivePairKey,
  fromUtf8,
  openFrame,
  pairAad,
  randomBytes,
  sealFrame,
  sha256,
  utf8,
  type RemoteCrypto,
} from './remote-crypto';
import {
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from './remote-envelope';
import { decodeNonce, isOpenHandshakeFrame } from './remote-handshake';
import {
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  type RemotePairMessage,
} from './remote-messages';
import {
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
  REMOTE_PAIR_ID_BYTES,
  buildPairChallenge,
  buildPairInit,
  createPairSecret,
  pairIdFromSecret,
  pairingLink,
  parsePairingFragment,
} from './remote-pairing';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';

let relay: MockRelay | undefined;

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
});

describe('the pairing id', () => {
  it('is the first 16 bytes of the secret’s SHA-256, in 22 base64url characters', async () => {
    const secret = createPairSecret(crypto);
    const pairId = await pairIdFromSecret(crypto, secret);
    expect(pairId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(base64UrlDecode(pairId)).toEqual(
      (await sha256(crypto, secret)).subarray(0, REMOTE_PAIR_ID_BYTES),
    );
    expect(await pairIdFromSecret(crypto, secret)).toBe(pairId);
    expect(await pairIdFromSecret(crypto, createPairSecret(crypto))).not.toBe(pairId);
  });

  it('refuses a secret that is not 32 bytes', async () => {
    await expect(pairIdFromSecret(crypto, new Uint8Array(16))).rejects.toMatchObject({
      code: 'bad-key-material',
    });
  });
});

describe('the pairing link', () => {
  it('carries the machine and the secret in the fragment, and reads back', () => {
    const secret = createPairSecret(crypto);
    const link = pairingLink('https://relay.example/', 'machine 1', secret);
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe('https://relay.example/pair');
    // Nothing a server sees: no query, everything after the #.
    expect(url.search).toBe('');
    const parsed = parsePairingFragment(url.hash);
    expect(parsed?.machine).toBe('machine 1');
    expect(parsed?.secret).toEqual(secret);
    expect(parsePairingFragment(url.hash.slice(1))?.secret).toEqual(secret);
  });

  it('refuses a fragment that is not a pairing link', () => {
    const good = pairingLink('https://r', 'm', createPairSecret(crypto)).split('#')[1] ?? '';
    for (const fragment of [
      '',
      'm=m1',
      's=abc',
      good.replace(/s=[^&]+/, 's=AAAA'), // a secret of the wrong size
      good.replace(/s=[^&]+/, 's=not+base64url'),
      good.replace(/m=[^&]+/, `m=${'x'.repeat(129)}`),
    ]) {
      expect(parsePairingFragment(fragment), fragment).toBeNull();
    }
  });
});

describe('the pairing handshake', () => {
  it('builds a fresh 16-byte nonce on each side, every time', () => {
    const first = buildPairInit(crypto, 1);
    const second = buildPairInit(crypto, 1);
    expect(first.nonce).toHaveLength(16);
    expect(base64Encode(first.nonce)).not.toBe(base64Encode(second.nonce));
    expect(decodeNonce(first.message.nP)).toEqual(first.nonce);
    const challenge = buildPairChallenge(crypto);
    expect(decodeNonce(challenge.message.nH)).toEqual(challenge.nonce);
  });

  it('is told apart from a sealed frame by its first byte', async () => {
    const open = utf8(JSON.stringify(buildPairInit(crypto, 1).message));
    expect(isOpenHandshakeFrame(open)).toBe(true);
    const secret = createPairSecret(crypto);
    const key = await derivePairKey(crypto, secret, randomBytes(crypto, 16), randomBytes(crypto, 16));
    const sealed = await sealFrame(crypto, key, 0, PAIR_DIRECTION_PAGE, pairAad('p'), utf8('{"t":"x"}'));
    expect(sealed[0]).toBe(0);
    expect(isOpenHandshakeFrame(sealed)).toBe(false);
    expect(isOpenHandshakeFrame(new Uint8Array(0))).toBe(false);
  });
});

/** An envelope reader over a WebSocket, buffering from the first byte. */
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

  public next(timeoutMs = 2000): Promise<RelayEnvelope> {
    const buffered = this._queue.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for an envelope')), timeoutMs);
      this._waiters.push((envelope) => {
        clearTimeout(timer);
        resolve(envelope);
      });
    });
  }

  /** The next pairing frame's bytes. */
  public async nextPairBytes(): Promise<Uint8Array> {
    for (;;) {
      const envelope = await this.next();
      if (envelope.op === 'pairFrame') return base64Decode(envelope.ct);
    }
  }

  public send(envelope: RelayEnvelope): void {
    this._socket.send(encodeRelayEnvelope(envelope));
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

async function waitUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('a whole pairing, over the mock relay', () => {
  it('gives the phone its device key, and the phone can connect with it at once', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    // The window is online and shows a pairing code.
    const host = await connect(started.hostUrl(MACHINE), { Authorization: `Bearer ${TOKEN}` });
    expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
    host.send({ op: 'open', machine: MACHINE, room: 'room-1' });
    host.send({ op: 'devices', machine: MACHINE, devices: [] });
    const secret = createPairSecret(crypto);
    const hostPairId = await pairIdFromSecret(crypto, secret);
    host.send({ op: 'pairOpen', machine: MACHINE, pairId: hostPairId });
    await waitUntil(() => started.hasPair(MACHINE, hostPairId), 'the pairing channel');

    // The phone reads the link and computes the same pairing id.
    const link = pairingLink('https://relay.example', MACHINE, secret);
    const fromLink = parsePairingFragment(new URL(link).hash);
    if (!fromLink) throw new Error('the link did not parse');
    const pairId = await pairIdFromSecret(crypto, fromLink.secret);
    expect(pairId).toBe(hostPairId);
    const page = await connect(started.pairUrl(fromLink.machine, pairId));

    // The handshake, in the clear: {v, nP}, then {nH}.
    const init = buildPairInit(crypto, 1);
    page.send({ op: 'pairFrame', pairId, ct: base64Encode(utf8(JSON.stringify(init.message))) });
    const initBytes = await host.nextPairBytes();
    expect(isOpenHandshakeFrame(initBytes)).toBe(true);
    const parsedInit = parseRemotePairHandshakeMessage(JSON.parse(fromUtf8(initBytes)));
    if (!parsedInit.ok || !('nP' in parsedInit.message)) throw new Error('expected the page init');
    const pageNonce = decodeNonce(parsedInit.message.nP);
    if (!pageNonce) throw new Error('bad page nonce');

    const challenge = buildPairChallenge(crypto);
    host.send({ op: 'pairFrame', pairId, ct: base64Encode(utf8(JSON.stringify(challenge.message))) });
    const challengeBytes = await page.nextPairBytes();
    const parsedChallenge = parseRemotePairHandshakeMessage(JSON.parse(fromUtf8(challengeBytes)));
    if (!parsedChallenge.ok || !('nH' in parsedChallenge.message)) throw new Error('expected nH');
    const hostNonce = decodeNonce(parsedChallenge.message.nH);
    if (!hostNonce) throw new Error('bad host nonce');

    const hostKey = await derivePairKey(crypto, secret, pageNonce, hostNonce);
    const pageKey = await derivePairKey(crypto, fromLink.secret, init.nonce, hostNonce);
    const aad = pairAad(pairId);

    // The page asks, sealed.
    const request: RemotePairMessage = { t: 'pairRequest', name: 'iPhone Safari' };
    const sealedRequest = await sealFrame(crypto, pageKey, 0, PAIR_DIRECTION_PAGE, aad, utf8(JSON.stringify(request)));
    page.send({ op: 'pairFrame', pairId, ct: base64Encode(sealedRequest) });
    const requestBytes = await host.nextPairBytes();
    expect(isOpenHandshakeFrame(requestBytes)).toBe(false);
    const opened = await openFrame(crypto, hostKey, 0, PAIR_DIRECTION_PAGE, aad, requestBytes);
    expect(parseRemotePairMessage(JSON.parse(fromUtf8(opened)))).toEqual({ ok: true, message: request });

    // Approved: the device is announced first, then the key goes out, then
    // the channel closes.
    const deviceId = 'device-new';
    const deviceKey = randomBytes(crypto, 32);
    host.send({ op: 'devices', machine: MACHINE, devices: [deviceId] });
    const accepted: RemotePairMessage = {
      t: 'pairAccepted',
      machine: MACHINE,
      deviceId,
      deviceKey: base64Encode(deviceKey),
    };
    const sealedAccepted = await sealFrame(crypto, hostKey, 0, PAIR_DIRECTION_HOST, aad, utf8(JSON.stringify(accepted)));
    host.send({ op: 'pairFrame', pairId, ct: base64Encode(sealedAccepted) });
    host.send({ op: 'pairClose', pairId });

    const acceptedBytes = await page.nextPairBytes();
    const openedAccepted = await openFrame(crypto, pageKey, 0, PAIR_DIRECTION_HOST, aad, acceptedBytes);
    const parsedAccepted = parseRemotePairMessage(JSON.parse(fromUtf8(openedAccepted)));
    expect(parsedAccepted).toEqual({ ok: true, message: accepted });
    if (parsedAccepted.ok && parsedAccepted.message.t === 'pairAccepted') {
      expect(base64Decode(parsedAccepted.message.deviceKey)).toEqual(deviceKey);
    }
    // Closing the channel is the normal end of a pairing.
    expect(await page.waitClose()).toBe(1000);

    // The phone connects as a device straight away: the announcement went
    // out before the key did.
    const device = await connect(started.deviceUrl(MACHINE, deviceId));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1'] });
  });

  it('cannot open a frame sealed on an earlier connection with the same code', async () => {
    // The page connects, completes the handshake and seals its request; the
    // connection drops; it connects again with the same code. The new
    // connection's key is not the old one, so the old frame — or an IV it
    // used — is worthless on the new channel.
    const secret = createPairSecret(crypto);
    const pairId = await pairIdFromSecret(crypto, secret);
    const aad = pairAad(pairId);
    const hostNonce1 = randomBytes(crypto, 16);
    const first = await derivePairKey(crypto, secret, randomBytes(crypto, 16), hostNonce1);
    const oldRequest = await sealFrame(crypto, first, 0, PAIR_DIRECTION_PAGE, aad, utf8('{"t":"pairRequest","name":"x"}'));

    const second = await derivePairKey(crypto, secret, randomBytes(crypto, 16), randomBytes(crypto, 16));
    await expect(openFrame(crypto, second, 0, PAIR_DIRECTION_PAGE, aad, oldRequest)).rejects.toMatchObject({
      code: 'auth-failed',
    });
  });
});
