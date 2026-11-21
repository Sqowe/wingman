/**
 * End-to-end tests for the Remote Control handshake.
 *
 * These run the real protocol over the real relay — a real WebSocket, the
 * real envelope, the real crypto — with the host and the phone played by two
 * halves of the test. They are the proof that the pieces fit: the envelope
 * carries the handshake, the handshake produces a session key, and that key
 * protects the frames that follow.
 *
 * The handshake logic itself lives in `src/shared/remote-handshake.ts`; the
 * host's connection, its reconnection and its device management are stage 3
 * and are not exercised here.
 */

import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from '../remote/mock-relay';
import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  REMOTE_PROOF_PLAINTEXT,
  RemoteCryptoError,
  base64Decode,
  base64Encode,
  fromUtf8,
  deriveSessionKey,
  frameAad,
  openFrame,
  sealFrame,
  sessionKeyInfo,
  sessionKeySalt,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';
import {
  buildHandshakeChallenge,
  sealHandshakeProof,
  buildHandshakeInit,
  createHandshakeNonce,
  decodeNonce,
  deriveHandshakeSessionKey,
  openHandshakeProof,
} from './remote-handshake';
import { parseRemoteHandshakeMessage, parseRemoteInnerMessage } from './remote-messages';
import {
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from './remote-envelope';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const ROOM = 'room-1';
const MACHINE = 'machine-1';
const DEVICE = 'device-1';

let relay: MockRelay | undefined;

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
});

/**
 * Wait until a condition holds.
 *
 * The relay processes each connection on its own, so a test that sends the
 * host's announcement and immediately connects the phone is racing: the phone
 * may be refused because the relay has not processed the announcement yet.
 * Polling the relay's own state is the fix — the timeout is a failure bound,
 * not the synchronisation.
 */
async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/**
 * A tiny envelope reader over a WebSocket.
 *
 * It buffers from the first byte, because the relay may answer before the
 * test has finished attaching its listener.
 */
class Peer {
  private readonly _queue: RelayEnvelope[] = [];
  private readonly _waiters: Array<(envelope: RelayEnvelope) => void> = [];

  constructor(private readonly _socket: WebSocket) {
    this._socket.on('message', (data: Buffer) => {
      const parsed = decodeRelayEnvelope(data.toString('utf8'));
      if (!parsed.ok) return;
      const waiter = this._waiters.shift();
      if (waiter) waiter(parsed.envelope);
      else this._queue.push(parsed.envelope);
    });
  }

  public next(timeoutMs = 2000): Promise<RelayEnvelope> {
    const buffered = this._queue.shift();
    if (buffered) return Promise.resolve(buffered);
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

  /**
   * Wait for the next *frame* envelope.
   *
   * The relay also sends presence messages (`deviceJoined`, `deviceLeft`),
   * which are not part of the session's traffic — a caller that wants the
   * payload skips them.
   */
  public async nextFrame(timeoutMs = 2000): Promise<Extract<RelayEnvelope, { op: 'frame' }>> {
    for (;;) {
      const envelope = await this.next(timeoutMs);
      if (envelope.op === 'frame') return envelope;
    }
  }

  public send(envelope: RelayEnvelope): void {
    this._socket.send(encodeRelayEnvelope(envelope));
  }
}

/** Open a peer connection to the relay. */
function connect(url: string, headers?: Record<string, string>): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    const peer = new Peer(socket);
    socket.once('open', () => resolve(peer));
    socket.once('error', reject);
  });
}

describe('handshake — nonces', () => {
  it('round-trips a nonce', () => {
    const nonce = createHandshakeNonce(crypto);
    expect(nonce.length).toBe(16);
    const encoded = base64Encode(nonce);
    expect(Array.from(decodeNonce(encoded) ?? [])).toEqual(Array.from(nonce));
  });

  it('rejects a nonce of the wrong size', () => {
    expect(decodeNonce(base64Encode(new Uint8Array(8)))).toBeNull();
    expect(decodeNonce(base64Encode(new Uint8Array(32)))).toBeNull();
  });

  it('rejects a nonce that is not base64', () => {
    expect(decodeNonce('not base64!')).toBeNull();
  });
});

describe('handshake — over a real relay', () => {
  it('completes the handshake and exchanges an encrypted frame', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    // The host is online and announces the device.
    const host = await connect(started.hostUrl(MACHINE), { Authorization: `Bearer ${TOKEN}` });
    // The relay greets a new host before anything else.
    expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
    host.send({ op: 'open', machine: MACHINE, room: ROOM });
    host.send({ op: 'devices', machine: MACHINE, devices: [DEVICE] });
    await waitUntil(
      () => started.hasRoom(MACHINE, ROOM) && started.hasDevice(MACHINE, DEVICE),
      'the host announcement to be processed',
    );

    // The phone pairs (it already holds the device key) and connects.
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const phone = await connect(started.deviceUrl(MACHINE, DEVICE));

    // Step 1 — device → host, in the clear.
    const init = buildHandshakeInit(crypto, DEVICE, 1);
    phone.send({ op: 'frame', room: ROOM, ct: base64Encode(utf8(JSON.stringify(init.message))) });

    // The relay delivers it to the host, which parses and answers.
    const received = await host.nextFrame();
    const parsedInit = parseRemoteHandshakeMessage(
      JSON.parse(fromUtf8(base64Decode(received.ct))) as unknown,
    );
    expect(parsedInit.ok).toBe(true);
    if (!parsedInit.ok || !('v' in parsedInit.message)) throw new Error('expected an init');
    const deviceNonce = decodeNonce(parsedInit.message.nD);
    expect(deviceNonce).not.toBeNull();

    // Step 2 — the host derives the session key and proves itself.
    const hostNonce = createHandshakeNonce(crypto);
    const hostKey = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce!,
      hostNonce,
      ROOM,
    );
    const challenge = await buildHandshakeChallenge(crypto, ROOM, DEVICE, hostKey, hostNonce);
    host.send({
      op: 'frame',
      room: ROOM,
      device: DEVICE,
      ct: base64Encode(utf8(JSON.stringify(challenge))),
    });

    // Step 3 — the phone derives the same key and checks the proof.
    const challengeEnvelope = await phone.nextFrame();
    const parsedChallenge = parseRemoteHandshakeMessage(
      JSON.parse(fromUtf8(base64Decode(challengeEnvelope.ct))) as unknown,
    );
    expect(parsedChallenge.ok).toBe(true);
    if (!parsedChallenge.ok || !('nH' in parsedChallenge.message)) throw new Error('expected a challenge');
    const parsedHostNonce = decodeNonce(parsedChallenge.message.nH);
    expect(parsedHostNonce).not.toBeNull();

    // The phone holds the device key as a non-extractable CryptoKey — the
    // platform HKDF path — and must land on the same key as the host.
    const phoneDeviceKey = await crypto.subtle.importKey(
      'raw',
      deviceKeyBytes,
      { name: 'HKDF' },
      false,
      ['deriveBits'],
    );
    const phoneKey = await deriveHandshakeSessionKey(
      crypto,
      phoneDeviceKey,
      deviceNonce!,
      parsedHostNonce!,
      ROOM,
    );

    const proofBytes = base64Decode(parsedChallenge.message.proof);
    expect(await openHandshakeProof(crypto, phoneKey, ROOM, DEVICE, proofBytes)).toBe(true);

    // Step 4 — the phone's **first encrypted frame** is `hello`, sent towards
    // the host. It is also how the device proves it holds the device key:
    // only a device that derived the same session key can produce a frame
    // the host can open.
    const aad = frameAad(ROOM, DEVICE);
    const hello = await sealFrame(
      crypto,
      phoneKey,
      0,
      DIRECTION_DEVICE_TO_HOST,
      aad,
      utf8(JSON.stringify({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true })),
    );
    phone.send({ op: 'frame', room: ROOM, ct: base64Encode(hello) });

    const frameEnvelope = await host.nextFrame();
    const opened = await openFrame(
      crypto,
      hostKey,
      0,
      DIRECTION_DEVICE_TO_HOST,
      aad,
      base64Decode(frameEnvelope.ct),
    );
    const inner = parseRemoteInnerMessage(JSON.parse(new TextDecoder().decode(opened)));
    expect(inner.ok).toBe(true);
    if (inner.ok && inner.message.t === 'hello') {
      expect(inner.message.loaderVersion).toBe('1');
      expect(inner.message.visible).toBe(true);
    }

    // And the host answers with `helloReply` — towards the phone.
    const reply = await sealFrame(
      crypto,
      hostKey,
      0,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      utf8(
        JSON.stringify({
          t: 'helloReply',
          protocolVersion: 1,
          room: ROOM,
          uiVersion: '0.4.7',
          uiHash: 'abc123',
          uiBytes: 1024,
        }),
      ),
    );
    host.send({ op: 'frame', room: ROOM, device: DEVICE, ct: base64Encode(reply) });

    const replyEnvelope = await phone.nextFrame();
    const openedReply = await openFrame(
      crypto,
      phoneKey,
      0,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      base64Decode(replyEnvelope.ct),
    );
    const replyInner = parseRemoteInnerMessage(
      JSON.parse(new TextDecoder().decode(openedReply)),
    );
    expect(replyInner.ok).toBe(true);
    if (replyInner.ok && replyInner.message.t === 'helloReply') {
      expect(replyInner.message.room).toBe(ROOM);
      expect(replyInner.message.uiHash).toBe('abc123');
    }
  });

  it('fails the proof when the phone holds the wrong device key', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const host = await connect(started.hostUrl(MACHINE), { Authorization: `Bearer ${TOKEN}` });
    // The relay greets a new host before anything else.
    expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
    host.send({ op: 'open', machine: MACHINE, room: ROOM });
    host.send({ op: 'devices', machine: MACHINE, devices: [DEVICE] });
    await waitUntil(
      () => started.hasRoom(MACHINE, ROOM) && started.hasDevice(MACHINE, DEVICE),
      'the host announcement to be processed',
    );

    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const phone = await connect(started.deviceUrl(MACHINE, DEVICE));

    const init = buildHandshakeInit(crypto, DEVICE, 1);
    phone.send({ op: 'frame', room: ROOM, ct: base64Encode(utf8(JSON.stringify(init.message))) });

    const received = await host.nextFrame();
    const parsedInit = parseRemoteHandshakeMessage(
      JSON.parse(fromUtf8(base64Decode(received.ct))) as unknown,
    );
    if (!parsedInit.ok || !('v' in parsedInit.message)) throw new Error('expected an init');
    const deviceNonce = decodeNonce(parsedInit.message.nD)!;

    const hostNonce = createHandshakeNonce(crypto);
    const hostKey = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      ROOM,
    );
    const challenge = await buildHandshakeChallenge(crypto, ROOM, DEVICE, hostKey, hostNonce);
    host.send({
      op: 'frame',
      room: ROOM,
      device: DEVICE,
      ct: base64Encode(utf8(JSON.stringify(challenge))),
    });

    const challengeEnvelope = await phone.nextFrame();
    const parsedChallenge = parseRemoteHandshakeMessage(
      JSON.parse(fromUtf8(base64Decode(challengeEnvelope.ct))) as unknown,
    );
    if (!parsedChallenge.ok || !('nH' in parsedChallenge.message)) throw new Error('expected a challenge');
    const parsedHostNonce = decodeNonce(parsedChallenge.message.nH)!;

    // The phone's key material is wrong — a different device.
    const wrongDeviceKey = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(32).fill(9),
      { name: 'HKDF' },
      false,
      ['deriveBits'],
    );
    const wrongKey = await deriveHandshakeSessionKey(
      crypto,
      wrongDeviceKey,
      deviceNonce,
      parsedHostNonce,
      ROOM,
    );

    const proofBytes = base64Decode(parsedChallenge.message.proof);
    expect(await openHandshakeProof(crypto, wrongKey, ROOM, DEVICE, proofBytes)).toBe(false);
  });

  it('rejects a replayed frame', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const deviceNonce = createHandshakeNonce(crypto);
    const hostNonce = createHandshakeNonce(crypto);
    const key = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      ROOM,
    );
    const aad = frameAad(ROOM, DEVICE);
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('once'));

    // The frame opens once...
    expect(new TextDecoder().decode(await openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed))).toBe('once');
    // ...and a replay is refused, because the counter no longer matches.
    await expect(
      openFrame(crypto, key, 1, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'counter-mismatch' });
  });

  it('derives a different key for a different room', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const deviceNonce = createHandshakeNonce(crypto);
    const hostNonce = createHandshakeNonce(crypto);
    const keyA = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      'room-a',
    );
    const keyB = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      'room-b',
    );
    const aad = frameAad('room-a', DEVICE);
    const sealed = await sealFrame(crypto, keyA, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('x'));
    await expect(
      openFrame(crypto, keyB, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toBeInstanceOf(RemoteCryptoError);
  });

  it('gives the two directions their own counters', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const deviceNonce = createHandshakeNonce(crypto);
    const hostNonce = createHandshakeNonce(crypto);
    const key = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      ROOM,
    );
    const aad = frameAad(ROOM, DEVICE);

    // Both directions start at zero — the handshake proof does not consume
    // a frame counter.
    const toDevice = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('h2d'));
    const toHost = await sealFrame(crypto, key, 0, DIRECTION_DEVICE_TO_HOST, aad, utf8('d2h'));
    expect(new TextDecoder().decode(await openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, toDevice))).toBe('h2d');
    expect(new TextDecoder().decode(await openFrame(crypto, key, 0, DIRECTION_DEVICE_TO_HOST, aad, toHost))).toBe('d2h');
  });

  it('derives the same key from raw bytes and from a non-extractable key', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(3);
    const deviceNonce = createHandshakeNonce(crypto);
    const hostNonce = createHandshakeNonce(crypto);

    const fromBytes = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      ROOM,
    );
    const nonExtractable = await crypto.subtle.importKey(
      'raw',
      deviceKeyBytes,
      { name: 'HKDF' },
      false,
      ['deriveBits'],
    );
    const fromKey = await deriveHandshakeSessionKey(
      crypto,
      nonExtractable,
      deviceNonce,
      hostNonce,
      ROOM,
    );

    const aad = frameAad(ROOM, DEVICE);
    const sealed = await sealFrame(crypto, fromBytes, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('x'));
    expect(
      new TextDecoder().decode(await openFrame(crypto, fromKey, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed)),
    ).toBe('x');
  });
});

describe('handshake — session key derivation', () => {
  it('rejects nonces of the wrong length', () => {
    expect(() => sessionKeySalt(new Uint8Array(8), new Uint8Array(16))).toThrow(RemoteCryptoError);
    expect(() => sessionKeySalt(new Uint8Array(16), new Uint8Array(32))).toThrow(RemoteCryptoError);
  });
});


describe('the handshake proof', () => {
  it('refuses a proof that is really an ordinary frame', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const deviceNonce = createHandshakeNonce(crypto);
    const hostNonce = createHandshakeNonce(crypto);
    const key = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      deviceNonce,
      hostNonce,
      ROOM,
    );
    const aad = frameAad(ROOM, DEVICE);

    // An ordinary frame that happens to carry the proof's plaintext under
    // the same key and the same additional data. It is *not* a proof: the
    // proof has its own direction tag and its own counter.
    const impostor = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      utf8(REMOTE_PROOF_PLAINTEXT),
    );
    expect(await openHandshakeProof(crypto, key, ROOM, DEVICE, impostor)).toBe(false);

    // Nor is one from the other direction.
    const wrongDirection = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      aad,
      utf8(REMOTE_PROOF_PLAINTEXT),
    );
    expect(await openHandshakeProof(crypto, key, ROOM, DEVICE, wrongDirection)).toBe(false);

    // Nor one with a counter that is not zero.
    const wrongCounter = await sealFrame(
      crypto,
      key,
      1,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      utf8(REMOTE_PROOF_PLAINTEXT),
    );
    expect(await openHandshakeProof(crypto, key, ROOM, DEVICE, wrongCounter)).toBe(false);
  });

  it('refuses a proof sealed for another room', async () => {
    const deviceKeyBytes = new Uint8Array(32).fill(7);
    const key = await deriveHandshakeSessionKey(
      crypto,
      deviceKeyBytes,
      createHandshakeNonce(crypto),
      createHandshakeNonce(crypto),
      ROOM,
    );
    const proof = await sealHandshakeProof(crypto, key, 'room-2', DEVICE);
    expect(await openHandshakeProof(crypto, key, ROOM, DEVICE, proof)).toBe(false);
  });
});
