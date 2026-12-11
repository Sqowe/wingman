/**
 * Tests for the host's side of a phone's session — over the mock relay.
 *
 * The phone is played by a page that speaks the real protocol: it connects
 * to the relay's device endpoint, runs the handshake in the clear, checks
 * the host's proof, seals its `hello` and opens the host's answer. The host
 * is the real thing — the real session, the real hub, the real device
 * store.
 *
 * What is proved here: the phone reaches the host and is answered, the
 * proof tells the phone it reached the real host, the counter discipline
 * holds, and a frame that does not belong to the session does not open.
 */

import { webcrypto } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from '@sqowe/remote-protocol/testing';
import {
  DeviceSession,
  REMOTE_MAX_DEFERRED_CARDS,
  RemoteSession,
  DeviceStore,
  type DeviceSecrets,
} from '@sqowe/remote-protocol/host';
import { ViewHub, REMOTE_MAX_BATCH_BYTES, type RemoteHostBridge } from './view-hub';
import { WINGMAN_APP_NAME, wingmanQuestionCards } from './kit-options';
import {
  base64Decode,
  base64Encode,
  frameAad,
  fromUtf8,
  openFrame,
  sealFrame,
  utf8,
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  buildHandshakeInit,
  deriveHandshakeSessionKey,
  isOpenHandshakeFrame,
  openHandshakeProof,
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  RELAY_MAX_FRAME_BYTES,
  sizeOfJson,
  type RemoteCrypto,
  type RemoteCryptoKey,
  type RelayEnvelope,
} from '@sqowe/remote-protocol';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';

let relay: MockRelay | undefined;
let session: RemoteSession | undefined;
let hub: ViewHub | undefined;

afterEach(async () => {
  hub?.dispose();
  hub = undefined;
  session?.dispose();
  session = undefined;
  await relay?.stop();
  relay = undefined;
});

/** A secret storage that keeps what it is given. */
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

/** Wait until a condition holds. */
async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A reader over a WebSocket — the phone's side of the relay. */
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

  /** The next frame's bytes — the relay's `ct`, decoded. */
  public async nextFrameBytes(timeoutMs = 5000): Promise<Uint8Array> {
    for (;;) {
      const envelope = await this.next(timeoutMs);
      if (envelope.op === 'frame') return base64Decode(envelope.ct);
    }
  }

  public send(envelope: RelayEnvelope): void {
    this._socket.send(encodeRelayEnvelope(envelope));
  }
}

function connect(url: string): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const peer = new Peer(socket);
    socket.once('open', () => resolve(peer));
    socket.once('error', reject);
  });
}

/** The host: a real session at the mock relay, with a hub on it. */
async function startHost(options: { withUi?: boolean; bridge?: Partial<RemoteHostBridge> } = {}): Promise<{
  store: DeviceStore;
  deviceId: string;
  deviceKey: Uint8Array;
  sent: Array<{ deviceId: string; ct: string }>;
}> {
  relay = await MockRelay.start({ token: TOKEN });
  const store = new DeviceStore(makeSecrets());
  const device = await store.add({ name: 'a phone', pairedAt: Date.now() });
  const sent: Array<{ deviceId: string; ct: string }> = [];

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
      onFrame: (_room, deviceId, ct) => {
        if (!deviceId) return;
        void hub?.onFrame(deviceId, ct);
      },
    },
  });
  hub = new ViewHub({
    crypto,
    room: ROOM,
    roomName: 'a folder',
    version: '0.4.7',
    devices: store,
    send: (deviceId, ct) => {
      sent.push({ deviceId, ct });
      return session?.sendFrame(deviceId, ct) ?? false;
    },
    bridge: {
      catchupStatus: () => [],
      catchupMessages: async () => [],
      catchupDialogs: () => [],
      handleRemoteClientMessage: () => undefined,
      setPhoneChannel: () => undefined,
      ...options.bridge,
    },
    ...(options.withUi
      ? {
          ui: {
            getBundle: async () => ({
              version: '0.4.7',
              hash: 'a'.repeat(64),
              bytes: 12,
              data: base64Encode(utf8('{}')),
            }),
          },
        }
      : {}),
  });
  session.start();
  await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
  return { store, deviceId: device.id, deviceKey: base64Decode(device.key), sent };
}

/** The phone: connect, handshake, and greet the host. */
async function greet(
  deviceId: string,
  deviceKey: Uint8Array,
  options: { cachedUi?: string; protocolVersion?: number } = {},
  waitMs = 5000,
): Promise<{
  peer: Peer;
  key: RemoteCryptoKey;
  send: (message: unknown, counter?: number) => Promise<void>;
  receive: (counter?: number) => Promise<Record<string, unknown>>;
}> {
  const peer = await connect(relay!.deviceUrl(MACHINE, deviceId));
  const init = buildHandshakeInit(crypto, deviceId, options.protocolVersion ?? 1);
  peer.send({
    op: 'frame',
    room: ROOM,
    ct: base64Encode(utf8(JSON.stringify(init.message))),
  });
  const challengeBytes = await peer.nextFrameBytes(waitMs);
  expect(isOpenHandshakeFrame(challengeBytes)).toBe(true);
  const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(challengeBytes)));
  if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
  const hostNonce = base64Decode(challenge.message.nH);
  const key = await deriveHandshakeSessionKey(crypto, deviceKey, init.nonce, hostNonce, ROOM);
  // The proof tells the phone it reached the real host.
  const proof = base64Decode(challenge.message.proof);
  expect(await openHandshakeProof(crypto, key, ROOM, deviceId, proof)).toBe(true);

  let counter = 0;
  const send = async (message: unknown, at?: number): Promise<void> => {
    const index = at ?? counter++;
    const sealed = await sealFrame(
      crypto,
      key,
      index,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(ROOM, deviceId),
      utf8(JSON.stringify(message)),
    );
    peer.send({ op: 'frame', room: ROOM, ct: base64Encode(sealed) });
  };
  const receive = async (at = 0): Promise<Record<string, unknown>> => {
    const bytes = await peer.nextFrameBytes();
    const plaintext = await openFrame(
      crypto,
      key,
      at,
      DIRECTION_HOST_TO_DEVICE,
      frameAad(ROOM, deviceId),
      bytes,
    );
    const parsed = parseRemoteInnerMessage(JSON.parse(fromUtf8(plaintext)));
    if (!parsed.ok) throw new Error(`the host's message was refused: ${parsed.reason}`);
    return parsed.message as unknown as Record<string, unknown>;
  };

  return { peer, key, send, receive };
}

/**
 * A phone that has shaken hands but has not greeted the host.
 *
 * The greeting's answer has to be the first frame of the session (§6.3),
 * so the room — and the question cards — wait for it.
 */
async function phoneThatHasNotGreeted(): Promise<{
  session: DeviceSession;
  /** The key of the connection. */
  key: RemoteCryptoKey;
  /** The phone greets the host. */
  greet: () => Promise<void>;
  /** The frames the host has sent, opened. */
  frames: () => Promise<Record<string, unknown>[]>;
  /** How many frames the host has sent. */
  sentCount: () => number;
  /** The phone connects again: a new handshake, a new connection. */
  handshake: () => Promise<void>;
}> {
  const sent: string[] = [];
  /**
   * The end of each handshake's answer in the sent frames, with the key
   * of that connection.
   *
   * The answer travels in the clear; the frames after it are sealed, and
   * their counter starts again at zero after every handshake (§5.3).
   */
  const marks: Array<{ at: number; key: RemoteCryptoKey }> = [];
  const session = new DeviceSession({
    crypto,
    deviceId: 'device-1',
    deviceKey: new Uint8Array(32).fill(3),
    room: 'room-1',
    version: '0.4.7',
    // Wingman's cards, as the hub hands them to every session it makes.
    appName: WINGMAN_APP_NAME,
    questionCards: wingmanQuestionCards,
    send: (ct) => {
      sent.push(ct);
      return true;
    },
    ui: {
      getBundle: async () => ({
        version: '0.4.7',
        hash: 'a'.repeat(64),
        bytes: 12,
        data: base64Encode(utf8('{}')),
      }),
    },
  });
  const nonce = new Uint8Array(16).fill(5);
  const handshake = async (): Promise<void> => {
    await session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: 'device-1', nD: base64Encode(nonce) }))),
    );
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(base64Decode(sent[sent.length - 1]!))));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    const hostNonce = base64Decode(challenge.message.nH);
    const key = await deriveHandshakeSessionKey(
      crypto,
      new Uint8Array(32).fill(3),
      nonce,
      hostNonce,
      'room-1',
    );
    marks.push({ at: sent.length, key });
  };
  await handshake();
  const currentKey = marks[marks.length - 1]?.key;
  if (!currentKey) throw new Error('the phone has not shaken hands');
  const greet = async (): Promise<void> => {
    const mark = marks[marks.length - 1];
    if (!mark) throw new Error('the phone has not shaken hands');
    const sealed = await sealFrame(
      crypto,
      mark.key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      frameAad('room-1', 'device-1'),
      utf8(
        JSON.stringify({
          t: 'hello',
          protocolVersion: 1,
          loaderVersion: '1',
          visible: true,
        }),
      ),
    );
    await session.onFrame(base64Encode(sealed));
  };
  const frames = async (): Promise<Record<string, unknown>[]> => {
    const out: Record<string, unknown>[] = [];
    for (let i = 0; i < sent.length; i++) {
      // The frames before the handshake's answer are the answer itself:
      // it travels in the clear.
      const before = marks.filter((mark) => mark.at <= i);
      const mark = before[before.length - 1];
      if (!mark) continue;
      const plaintext = await openFrame(
        crypto,
        mark.key,
        i - mark.at,
        DIRECTION_HOST_TO_DEVICE,
        frameAad('room-1', 'device-1'),
        base64Decode(sent[i]!),
      );
      out.push(JSON.parse(fromUtf8(plaintext)) as Record<string, unknown>);
    }
    return out;
  };
  return { session, key: currentKey, greet, frames, sentCount: () => sent.length, handshake };
}

/** The phone's greeting — the first encrypted frame it sends. */
async function sayHello(
  phone: { send: (message: unknown, counter?: number) => Promise<void> },
  options: { cachedUi?: string; loaderVersion?: string } = {},
): Promise<void> {
  await phone.send({
    t: 'hello',
    protocolVersion: 1,
    loaderVersion: options.loaderVersion ?? '1',
    ...(options.cachedUi !== undefined ? { cachedUi: options.cachedUi } : {}),
    visible: true,
  });
}

describe("the host's side of a phone's session", () => {
  it('answers the phone that greets it', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone);
    const reply = await phone.receive();
    expect(reply['t']).toBe('helloReply');
    const helloReply = reply as { t: string; room: string; roomName?: string; uiHash: string };
    expect(helloReply.room).toBe(ROOM);
    expect(helloReply.roomName).toBe('a folder');
    expect(helloReply.uiHash).toBe('a'.repeat(64));
  });

  it('sends the bundle when the phone does not have it', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone);
    await phone.receive(); // the helloReply (counter 0)
    const bundle = await phone.receive(1);
    expect(bundle['t']).toBe('bundle');
  });

  it('does not send the bundle when the phone has it', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone, { cachedUi: 'a'.repeat(64) });
    await phone.receive(); // the helloReply
    // Nothing else follows: the phone's next frame is the host's answer to
    // whatever the phone sends next.
    await phone.send({ t: 'catchup' });
    const next = await phone.receive(1);
    expect(next['t']).not.toBe('bundle');
  });

  it('tells the phone when this build has no phone page', async () => {
    const { deviceId, deviceKey } = await startHost();
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone);
    const notice = await phone.receive();
    expect(notice['t']).toBe('versionNotice');
    expect((notice as { code: string }).code).toBe('update-extension');
  });

  it(
    'says nothing to a phone that speaks another protocol',
    async () => {
      const { deviceId, deviceKey } = await startHost({ withUi: true });
      // The host answers nothing at all: there is no key yet, so there is
      // nothing the phone could read.
      await expect(greet(deviceId, deviceKey, { protocolVersion: 99 }, 800)).rejects.toThrow();
    },
    15_000,
  );

  it('refuses a frame that does not belong to the session', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone);
    await phone.receive(); // the helloReply (counter 0)
    await phone.receive(1); // the bundle (counter 1)

    // A frame with the wrong counter: a genuine frame, replayed.
    const sealed = await sealFrame(
      crypto,
      phone.key,
      5,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(ROOM, deviceId),
      utf8(JSON.stringify({ t: 'catchup' })),
    );
    phone.peer.send({ op: 'frame', room: ROOM, ct: base64Encode(sealed) });
    // The host answers the phone's **next** frame, so the replayed one was
    // dropped and the counters did not move.
    await phone.send({ t: 'catchup' });
    const answer = await phone.receive(2);
    expect(answer['t']).toBe('hostMessage');
  });

  it('refuses a frame sealed under another key', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone);
    await phone.receive(); // the helloReply (counter 0)
    await phone.receive(1); // the bundle (counter 1)

    const otherKey = await sealFrame(
      crypto,
      await deriveHandshakeSessionKey(
        crypto,
        new Uint8Array(32).fill(9),
        new Uint8Array(16).fill(1),
        new Uint8Array(16).fill(2),
        ROOM,
      ),
      1,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(ROOM, deviceId),
      utf8(JSON.stringify({ t: 'catchup' })),
    );
    phone.peer.send({ op: 'frame', room: ROOM, ct: base64Encode(otherKey) });
    // The host answers the phone's **next** frame, so the foreign one was
    // dropped and the counters did not move.
    await phone.send({ t: 'catchup' });
    const answer = await phone.receive(2);
    expect(answer['t']).toBe('hostMessage');
  });

  it('does not send the room before the phone has been greeted', async () => {
    const { deviceId, deviceKey } = await startHost({ withUi: true });
    const phone = await greet(deviceId, deviceKey);
    // The phone asks for the room before it has greeted: the host sends
    // nothing for it — the greeting's answer has to be the first frame of
    // the session.
    await phone.send({ t: 'catchup' });
    await sayHello(phone);
    // The first frame the host sends is the answer to the greeting.
    const reply = await phone.receive();
    expect(reply['t']).toBe('helloReply');
  });

  it('ends the session when a frame to the phone cannot be sent', async () => {
    // The counter is spent when a frame is sealed, and the phone's counter
    // only moves when the frame arrives. A frame that could not be sent
    // would leave the two out of step for ever — so the connection ends
    // here, and the phone starts a new one (§5.3).
    const closed: string[] = [];
    const sent: string[] = [];
    let sends = 0;
    const session = new DeviceSession({
      crypto,
      deviceId: 'device-1',
      deviceKey: new Uint8Array(32).fill(3),
      room: 'room-1',
      version: '0.4.7',
      send: (ct) => {
        sends += 1;
        sent.push(ct);
        // The handshake's answer goes; nothing after it does.
        return sends === 1;
      },
      events: { onClosed: (reason) => closed.push(reason) },
    });
    const nonce = new Uint8Array(16).fill(5);
    await session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: 'device-1', nD: base64Encode(nonce) }))),
    );
    expect(sends).toBe(1);
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(base64Decode(sent[0]!))));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    const hostNonce = base64Decode(challenge.message.nH);
    const key = await deriveHandshakeSessionKey(
      crypto,
      new Uint8Array(32).fill(3),
      nonce,
      hostNonce,
      'room-1',
    );
    // The phone greets the host, and the answer cannot be sent.
    const sealed = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      frameAad('room-1', 'device-1'),
      utf8(
        JSON.stringify({
          t: 'hello',
          protocolVersion: 1,
          loaderVersion: '1',
          visible: true,
        }),
      ),
    );
    await session.onFrame(base64Encode(sealed));
    expect(closed.length).toBe(1);
    expect(closed[0]).toContain('could not be sent');
  });

  it(
    'keeps every frame inside the relay\'s cap, however large the room',
    async () => {
      // A transcript of several megabytes, and one event larger than a
      // batch: both travel in parts, and every frame the host sends is one
      // the relay takes (§5.1, §6.2).
      const transcript = Array.from({ length: 6 }, (_, i) => ({
        role: 'user',
        content: `${i} ${'x'.repeat(700_000)}`,
        timestamp: i,
      }));
      let caughtUp = false;
      const { deviceId, deviceKey, sent } = await startHost({
        withUi: true,
        bridge: {
          catchupMessages: async () => transcript,
          catchupDialogs: () => {
            // The last piece of the catch-up: the phone is live right after.
            caughtUp = true;
            return [];
          },
        },
      });
      const phone = await greet(deviceId, deviceKey);
      await sayHello(phone, { cachedUi: 'a'.repeat(64) });
      await phone.receive(); // the helloReply
      await phone.send({ t: 'catchup' });
      await waitUntil(() => caughtUp, 'the catch-up');

      // A tool's output of control characters: each is six bytes in JSON,
      // so the one event is larger than a whole batch.
      hub!.toolOutputLimit = 262_144;
      const event = {
        type: 'tool_execution_end',
        toolCallId: 'c1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: '\u0001'.repeat(250_000) }] },
        isError: false,
      };
      expect(sizeOfJson(event)).toBeGreaterThan(REMOTE_MAX_BATCH_BYTES);
      const before = sent.length;
      hub!.agentEvent(event);
      await waitUntil(() => sent.length >= before + 3, 'the event in parts');

      // Every frame is inside the cap…
      for (const frame of sent) {
        expect(base64Decode(frame.ct).length).toBeLessThanOrEqual(RELAY_MAX_FRAME_BYTES);
      }
      // …and the relay took every one of them: they all reach the phone.
      // The first two were the handshake's answer and the helloReply.
      for (let i = 2; i < sent.length; i++) await phone.peer.nextFrameBytes();
    },
    30_000,
  );

  it('does not open a session for a phone that is not paired', async () => {
    await startHost({ withUi: true });
    const peer = await connect(relay!.deviceUrl(MACHINE, 'not-paired'));
    const init = buildHandshakeInit(crypto, 'not-paired', 1);
    peer.send({
      op: 'frame',
      room: ROOM,
      ct: base64Encode(utf8(JSON.stringify(init.message))),
    });
    // The relay refuses the device before it gets this far: it is not on
    // the announced list.
    await expect(peer.next(1000)).rejects.toThrow();
  });

  it('does not show a card that was withdrawn before it was shown', async () => {
    // The card is a question the phone may be shown before it has greeted
    // the host (§6.3) — but the question was answered elsewhere, and the
    // card must not be shown afterwards (§7.3).
    const { session: phone, greet, frames } = await phoneThatHasNotGreeted();
    // The card arrives: it waits for the greeting's answer.
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    // The question is answered on another surface: the card is withdrawn.
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialogCancel', id: 'q1', reason: 'answeredElsewhere' },
    });
    // The phone greets the host: the card would be flushed now.
    await greet();
    const shown = await frames();
    expect(shown.some((f) => f['t'] === 'hostMessage')).toBe(false);
  });

  it('does not show a card that is withdrawn before it arrives', async () => {
    const { session: phone, greet, frames } = await phoneThatHasNotGreeted();
    // The withdrawal comes first: the card was never shown.
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialogCancel', id: 'q1', reason: 'answeredElsewhere' },
    });
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    await greet();
    const shown = await frames();
    expect(shown.some((f) => f['t'] === 'hostMessage')).toBe(false);
  });

  it('shows a card that waits for the greeting', async () => {
    // The other half of the rule: a card that was not withdrawn is shown
    // as soon as the greeting has been answered.
    const { session: phone, greet, frames } = await phoneThatHasNotGreeted();
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    await greet();
    const shown = await frames();
    const cards = shown.filter((f) => f['t'] === 'hostMessage');
    expect(cards.length).toBe(1);
    expect((cards[0] as { message: { type: string } }).message.type).toBe('uiDialog');
  });

  it('takes nothing but the greeting before the phone has greeted', async () => {
    // The greeting is the first message of a connection: until it has
    // come, nothing else is taken (§5.3).
    const { session: phone, key, sentCount } = await phoneThatHasNotGreeted();
    const sealed = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      frameAad('room-1', 'device-1'),
      utf8(JSON.stringify({ t: 'clientMessage', message: { type: 'abortTurn' } })),
    );
    await phone.onFrame(base64Encode(sealed));
    // Nothing was sent: the phone has not been greeted, and its message
    // was dropped.
    expect(sentCount()).toBe(1);
  });

  it('ends the session when the handshake answer cannot be sent', async () => {
    const closed: string[] = [];
    const session = new DeviceSession({
      crypto,
      deviceId: 'device-1',
      deviceKey: new Uint8Array(32).fill(3),
      room: 'room-1',
      version: '0.4.7',
      send: () => {
        throw new Error('the socket is gone');
      },
      events: { onClosed: (reason) => closed.push(reason) },
    });
    await session.onFrame(
      base64Encode(
        utf8(
          JSON.stringify({
            v: 1,
            device: 'device-1',
            nD: base64Encode(new Uint8Array(16).fill(5)),
          }),
        ),
      ),
    );
    expect(closed.length).toBe(1);
    expect(closed[0]).toContain('could not be sent');
  });

  it('ends the session when the phone page cannot be read', async () => {
    const closed: string[] = [];
    const sent: string[] = [];
    const session = new DeviceSession({
      crypto,
      deviceId: 'device-1',
      deviceKey: new Uint8Array(32).fill(3),
      room: 'room-1',
      version: '0.4.7',
      send: (ct) => {
        sent.push(ct);
        return true;
      },
      ui: {
        getBundle: async () => {
          throw new Error('the build is not there');
        },
      },
      events: { onClosed: (reason) => closed.push(reason) },
    });
    const nonce = new Uint8Array(16).fill(5);
    await session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: 'device-1', nD: base64Encode(nonce) }))),
    );
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(base64Decode(sent[0]!))));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    const hostNonce = base64Decode(challenge.message.nH);
    const key = await deriveHandshakeSessionKey(
      crypto,
      new Uint8Array(32).fill(3),
      nonce,
      hostNonce,
      'room-1',
    );
    const greeting = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      frameAad('room-1', 'device-1'),
      utf8(
        JSON.stringify({
          t: 'hello',
          protocolVersion: 1,
          loaderVersion: '1',
          visible: true,
        }),
      ),
    );
    await session.onFrame(base64Encode(greeting));
    // The session ends: the phone may start a new one (§5.3).
    expect(closed.length).toBe(1);
    expect(closed[0]).toContain('UI could not be read');
  });

  it('drops a frame that was opened after the session was closed', async () => {
    // The decryption takes time, and the session is closed in the
    // meantime: the frame belongs to a session that is gone (§5.3).
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const slowCrypto = {
      subtle: new Proxy(crypto.subtle, {
        get(target, prop, receiver) {
          if (prop === 'decrypt') {
            return async (...args: unknown[]) => {
              await gate;
              return (target.decrypt as (...a: unknown[]) => Promise<ArrayBuffer>)(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
      getRandomValues: <T extends ArrayBufferView>(array: T): T => crypto.getRandomValues(array),
    } as unknown as RemoteCrypto;
    const sent: string[] = [];
    const closed: string[] = [];
    const session = new DeviceSession({
      crypto: slowCrypto,
      deviceId: 'device-1',
      deviceKey: new Uint8Array(32).fill(3),
      room: 'room-1',
      version: '0.4.7',
      send: (ct) => {
        sent.push(ct);
        return true;
      },
      events: { onClosed: (reason) => closed.push(reason) },
    });
    const nonce = new Uint8Array(16).fill(5);
    // The handshake travels in the clear: the gate does not hold it up.
    await session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: 'device-1', nD: base64Encode(nonce) }))),
    );
    const challenge = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(base64Decode(sent[0]!))));
    if (!challenge.ok || !('nH' in challenge.message)) throw new Error('expected the challenge');
    const hostNonce = base64Decode(challenge.message.nH);
    const key = await deriveHandshakeSessionKey(
      crypto,
      new Uint8Array(32).fill(3),
      nonce,
      hostNonce,
      'room-1',
    );
    const greeting = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_DEVICE_TO_HOST,
      frameAad('room-1', 'device-1'),
      utf8(
        JSON.stringify({
          t: 'hello',
          protocolVersion: 1,
          loaderVersion: '1',
          visible: true,
        }),
      ),
    );
    // The frame is opened with the slow crypto: it waits at the gate.
    const opening = session.onFrame(base64Encode(greeting));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The window is closed while the frame is being opened.
    session.close('the window is gone');
    release?.();
    await opening;
    // The frame was dropped: nothing was sent for it.
    expect(sent.length).toBe(1);
  });

  it('does not show a card that was queued before the session was replaced', async () => {
    // The cards are queued, and the session is replaced before the queue
    // runs: they belong to the conversation that is gone (§7.4).
    const { session: phone, greet, frames } = await phoneThatHasNotGreeted();
    void phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    void phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q2', kind: 'select', question: '?', options: [] },
    });
    phone.reset();
    await greet();
    const shown = await frames();
    expect(shown.some((f) => f['t'] === 'hostMessage')).toBe(false);
  });

  it('closes the session when too many cards are waiting for a greeting', async () => {
    // The waiting room is bounded: a phone that never greets must not make
    // the host's memory grow without end (§6.3).
    const { session: phone } = await phoneThatHasNotGreeted();
    for (let i = 0; i < REMOTE_MAX_DEFERRED_CARDS + 5; i++) {
      await phone.send({
        t: 'hostMessage',
        message: { type: 'uiDialog', id: `q${i}`, kind: 'select', question: '?', options: [] },
      });
    }
    expect(phone.established).toBe(false);
  });

  it('forgets the cards that waited for a greeting when the session is replaced', async () => {
    // The cards belong to the conversation that was replaced (§7.4).
    const { session: phone, greet, frames } = await phoneThatHasNotGreeted();
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    phone.reset();
    await greet();
    const shown = await frames();
    expect(shown.some((f) => f['t'] === 'hostMessage')).toBe(false);
  });

  it('does not answer a handshake whose session was closed meanwhile', async () => {
    // The proof takes time, and the session is closed in the meantime: the
    // answer belongs to a session that is gone (§6.1).
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    let seals = 0;
    const slowCrypto = {
      subtle: new Proxy(crypto.subtle, {
        get(target, prop, receiver) {
          if (prop === 'encrypt') {
            return async (...args: unknown[]) => {
              seals += 1;
              // The first seal is the handshake's proof.
              if (seals === 1) await gate;
              return (target.encrypt as (...a: unknown[]) => Promise<ArrayBuffer>)(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
      getRandomValues: <T extends ArrayBufferView>(array: T): T => crypto.getRandomValues(array),
    } as unknown as RemoteCrypto;
    const sent: string[] = [];
    const session = new DeviceSession({
      crypto: slowCrypto,
      deviceId: 'device-1',
      deviceKey: new Uint8Array(32).fill(3),
      room: 'room-1',
      version: '0.4.7',
      send: (ct) => {
        sent.push(ct);
        return true;
      },
    });
    const nonce = new Uint8Array(16).fill(5);
    const handshake = session.onFrame(
      base64Encode(utf8(JSON.stringify({ v: 1, device: 'device-1', nD: base64Encode(nonce) }))),
    );
    // The window is closed while the proof is being built.
    await new Promise((resolve) => setTimeout(resolve, 0));
    session.close('the window is gone');
    release?.();
    await handshake;
    // Nothing was sent: the answer belongs to a session that is gone.
    expect(sent.length).toBe(0);
  });

  it('forgets the cards that waited for a greeting when the phone connects again', async () => {
    // A new handshake is a new connection: the cards that belonged to the
    // old one are gone (§5.3).
    const { session: phone, greet, sentCount, handshake } = await phoneThatHasNotGreeted();
    await phone.send({
      t: 'hostMessage',
      message: { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
    });
    // The phone connects again: it is a new connection.
    await handshake();
    await greet();
    // The greeting's answer and the bundle — and nothing else: the card
    // belonged to the connection that is gone.
    expect(sentCount()).toBe(4);
  });
});

describe("the questions waiting, told to the phone's loader", () => {
  /** The window's count of questions, and a way to change it — as the provider says it. */
  function counting(start: number): { bridge: Partial<RemoteHostBridge>; set: (value: number) => void } {
    let count = start;
    const listeners = new Set<() => void>();
    return {
      bridge: {
        waitingQuestions: () => count,
        onQuestionsChanged: (listener) => {
          listeners.add(listener);
          return { dispose: () => listeners.delete(listener) };
        },
      },
      set: (value) => {
        count = value;
        for (const listener of [...listeners]) listener();
      },
    };
  }

  it('tells a phone on loader 2 after the greeting, and again on every change', async () => {
    const questions = counting(2);
    const { deviceId, deviceKey } = await startHost({ withUi: true, bridge: questions.bridge });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone, { cachedUi: 'a'.repeat(64), loaderVersion: '2' });
    expect((await phone.receive(0))['t']).toBe('helloReply');
    expect(await phone.receive(1)).toEqual({ t: 'waiting', questions: 2 });
    questions.set(3);
    expect(await phone.receive(2)).toEqual({ t: 'waiting', questions: 3 });
  });

  it('tells a phone on loader 1 nothing — it would hand the message to the UI', async () => {
    const questions = counting(2);
    const { deviceId, deviceKey } = await startHost({ withUi: true, bridge: questions.bridge });
    const phone = await greet(deviceId, deviceKey);
    await sayHello(phone, { cachedUi: 'a'.repeat(64), loaderVersion: '1' });
    expect((await phone.receive(0))['t']).toBe('helloReply');
    questions.set(3);
    // The next frame is the host's answer to what the phone sends next.
    await phone.send({ t: 'catchup' });
    expect((await phone.receive(1))['t']).not.toBe('waiting');
  });
});
