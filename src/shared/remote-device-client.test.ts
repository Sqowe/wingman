/**
 * The phone's client, against a host made by hand.
 *
 * `src/remote/phone-session.test.ts` runs the client against the real host;
 * this file covers what the real host never does — a message type a later
 * extension adds, a greeting that is not answered, a frame that does not
 * open — and the order in which the client's frames leave.
 */

import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  base64Decode,
  base64Encode,
  frameAad,
  fromUtf8,
  importDeviceKey,
  openFrame,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';
import {
  buildHandshakeChallenge,
  createHandshakeNonce,
  decodeNonce,
  deriveHandshakeSessionKey,
  isOpenHandshakeFrame,
} from './remote-handshake';
import { parseRemoteHandshakeMessage } from './remote-messages';
import { decodeRelayEnvelope, encodeRelayEnvelope } from './remote-envelope';
import {
  DeviceClient,
  type DeviceClientOptions,
  type DeviceClientState,
  type RoomInfo,
} from './remote-device-client';
import type { PhoneSocketHandlers } from './remote-phone-link';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const ROOM = 'room-1';
const DEVICE = 'device-1';
const KEY = new Uint8Array(32).fill(7);

const clients: DeviceClient[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.stop();
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A host made by hand: it answers the handshake and opens what it is sent. */
class FakeHost {
  public key: RemoteCryptoKey | undefined;
  public received: Array<Record<string, unknown>> = [];
  public receivedCounters: number[] = [];
  private _sendCounter = 0;
  private _receiveCounter = 0;
  public handlers: PhoneSocketHandlers | undefined;
  /** How many openings arrived. */
  public openings = 0;
  /** How many openings to leave unanswered — a host gone silent. */
  public ignoreOpenings = 0;
  /** Hold the answers to the openings instead of sending them — a slow network. */
  public holdChallenges = false;
  /** The answers held, in the order of their openings. */
  public held: Uint8Array[] = [];

  /** The client sent a text on its socket. */
  public async fromClient(text: string): Promise<void> {
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok || parsed.envelope.op !== 'frame') throw new Error('not a frame');
    const bytes = base64Decode(parsed.envelope.ct);
    if (isOpenHandshakeFrame(bytes)) {
      this.openings += 1;
      if (this.ignoreOpenings > 0) {
        this.ignoreOpenings -= 1;
        return;
      }
      const init = parseRemoteHandshakeMessage(JSON.parse(fromUtf8(bytes)));
      if (!init.ok || !('nD' in init.message)) throw new Error('not an opening');
      const deviceNonce = decodeNonce(init.message.nD)!;
      const hostNonce = createHandshakeNonce(crypto);
      this.key = await deriveHandshakeSessionKey(crypto, KEY, deviceNonce, hostNonce, ROOM);
      this._sendCounter = 0;
      this._receiveCounter = 0;
      const challenge = await buildHandshakeChallenge(crypto, ROOM, DEVICE, this.key, hostNonce);
      const answer = utf8(JSON.stringify(challenge));
      if (this.holdChallenges) this.held.push(answer);
      else this.deliver(answer);
      return;
    }
    const counter = this._receiveCounter;
    this._receiveCounter += 1;
    const plaintext = await openFrame(
      crypto,
      this.key!,
      counter,
      DIRECTION_DEVICE_TO_HOST,
      frameAad(ROOM, DEVICE),
      bytes,
    );
    this.receivedCounters.push(counter);
    this.received.push(JSON.parse(fromUtf8(plaintext)) as Record<string, unknown>);
  }

  /** Seal a message and hand it to the client. */
  public async send(message: unknown): Promise<void> {
    const counter = this._sendCounter;
    this._sendCounter += 1;
    const sealed = await sealFrame(
      crypto,
      this.key!,
      counter,
      DIRECTION_HOST_TO_DEVICE,
      frameAad(ROOM, DEVICE),
      utf8(JSON.stringify(message)),
    );
    this.deliver(sealed);
  }

  /** Hand raw bytes to the client, as a frame of the room. */
  public deliver(bytes: Uint8Array): void {
    this.handlers?.onMessage(
      encodeRelayEnvelope({ op: 'frame', room: ROOM, ct: base64Encode(bytes) }),
    );
  }
}

/**
 * A client whose socket is the hand-made host.
 *
 * `wire.refuseSends` makes that many sends fail — a connection that cannot
 * carry a frame — and `wire.ignoreOpenings` makes the host leave that many
 * openings unanswered. Both are set before the client starts.
 */
async function start(
  options: Partial<DeviceClientOptions> = {},
  wire: {
    refuseSends?: number;
    ignoreOpenings?: number;
    /** A listener of the test's own, told of the rooms like the page's. */
    onRooms?: (rooms: readonly RoomInfo[], client: DeviceClient) => void;
  } = {},
): Promise<{
  client: DeviceClient;
  host: FakeHost;
  rooms: () => RoomInfo[];
  other: Array<Record<string, unknown>>;
  /** Every state the rooms went through, in order. */
  history: string[];
  /** Make the next `n` sends fail. */
  refuse: (n: number) => void;
}> {
  const host = new FakeHost();
  host.ignoreOpenings = wire.ignoreOpenings ?? 0;
  let refuse = wire.refuseSends ?? 0;
  let rooms: RoomInfo[] = [];
  const history: string[] = [];
  const other: Array<Record<string, unknown>> = [];
  let chain = Promise.resolve();
  const client = new DeviceClient({
    crypto,
    connect: (_url, handlers) => {
      host.handlers = handlers;
      return {
        send: (text) => {
          if (refuse > 0) {
            refuse -= 1;
            return false;
          }
          chain = chain.then(() => host.fromClient(text)).catch(() => undefined);
          return true;
        },
        close: () => undefined,
      };
    },
    relayBase: 'ws://relay.test',
    machine: 'machine-1',
    deviceId: DEVICE,
    deviceKey: await importDeviceKey(crypto, KEY),
    loaderVersion: '1',
    cachedUi: async () => 'a'.repeat(64),
    keepBundle: async () => true,
    visible: true,
    roomRetryMs: 30,
    ...options,
    events: {
      onRooms: (list) => {
        rooms = list.slice();
        const state = list[0]?.state;
        if (state && history[history.length - 1] !== state) history.push(state);
        wire.onRooms?.(list, client);
      },
      onOther: (_room, message) => other.push(message),
    },
  });
  clients.push(client);
  client.start();
  host.handlers?.onOpen();
  host.handlers?.onMessage(encodeRelayEnvelope({ op: 'rooms', rooms: [ROOM] }));
  return {
    client,
    host,
    rooms: () => rooms,
    other,
    history,
    refuse: (n) => {
      refuse = n;
    },
  };
}

/**
 * A client whose connections the test opens and drops itself, with
 * listeners of the test's own — the client's re-entrancy points.
 */
async function controlledClient(
  onState?: (state: DeviceClientState, client: DeviceClient) => void,
  onRooms?: (rooms: readonly RoomInfo[], client: DeviceClient) => void,
): Promise<{
  client: DeviceClient;
  sockets: PhoneSocketHandlers[];
  /** Close connection `index` the way a dropped network does. */
  dropConnection: (index: number) => void;
  /** List rooms on connection `index`. */
  listRooms: (index: number, rooms: string[]) => void;
}> {
  const sockets: PhoneSocketHandlers[] = [];
  const client: DeviceClient = new DeviceClient({
    crypto,
    connect: (_url, handlers) => {
      sockets.push(handlers);
      return { send: () => true, close: () => undefined };
    },
    relayBase: 'ws://relay.test',
    machine: 'machine-1',
    deviceId: DEVICE,
    deviceKey: await importDeviceKey(crypto, KEY),
    loaderVersion: '1',
    cachedUi: async () => undefined,
    keepBundle: async () => true,
    visible: true,
    backoffBaseMs: 10,
    backoffCapMs: 20,
    random: () => 0,
    events: {
      onState: (state) => onState?.(state, client),
      onRooms: (rooms) => onRooms?.(rooms, client),
    },
  });
  clients.push(client);
  client.start();
  sockets[0]?.onOpen();
  return {
    client,
    sockets,
    dropConnection: (index) => sockets[index]?.onClose(1006, ''),
    listRooms: (index, rooms) =>
      sockets[index]?.onMessage(encodeRelayEnvelope({ op: 'rooms', rooms })),
  };
}

/** The platform's WebCrypto, with a seal that can be made to fail once. */
function faultyCrypto(): { crypto: RemoteCrypto; failNextSeal: () => void } {
  let fail = false;
  const subtle = new Proxy(crypto.subtle, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (typeof value !== 'function') return value;
      if (prop !== 'encrypt') return value.bind(target);
      return async (...args: unknown[]) => {
        if (fail) {
          fail = false;
          throw new Error('the platform refused the seal');
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    crypto: { subtle, getRandomValues: (array) => crypto.getRandomValues(array) },
    failNextSeal: () => {
      fail = true;
    },
  };
}

/** Answer the greeting the way the host does when the phone has the UI. */
async function answerGreeting(host: FakeHost): Promise<void> {
  await waitUntil(() => host.received.some((m) => m['t'] === 'hello'), 'the greeting');
  await host.send({
    t: 'helloReply',
    protocolVersion: 1,
    room: ROOM,
    roomName: 'a folder',
    uiVersion: '0.4.7',
    uiHash: 'a'.repeat(64),
    uiBytes: 10,
  });
}

describe("the phone's client, against a hand-made host", () => {
  it('passes a message this build does not know on to the UI', async () => {
    const { host, rooms, other } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    await host.send({ t: 'pushKey', key: 'BASE64' });

    await waitUntil(() => other.length > 0, 'the message');
    expect(other[0]).toEqual({ t: 'pushKey', key: 'BASE64' });
  });

  it("passes push's messages between the UI and the host as they are — as the loader in the relays does", async () => {
    const { client, host, rooms, other } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    expect(await client.sendInner(ROOM, { t: 'pushQuery' })).toBe(true);
    expect(
      await client.sendInner(ROOM, {
        t: 'pushSubscribe',
        subscription: { endpoint: 'https://fcm.googleapis.com/x' },
        vapidPublicKey: 'BKey',
      }),
    ).toBe(true);
    await waitUntil(() => host.received.length >= 3, 'the messages');
    expect(host.received.map((m) => m['t'])).toEqual(['hello', 'pushQuery', 'pushSubscribe']);

    await host.send({ t: 'pushStatus', publicKey: 'BKey', subscribed: true });
    await waitUntil(() => other.length > 0, 'the status');
    expect(other[0]).toEqual({ t: 'pushStatus', publicKey: 'BKey', subscribed: true });
  });

  it('lets the UI send its own messages, and not the protocol\'s', async () => {
    const { client, host, rooms } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    expect(await client.sendInner(ROOM, { t: 'hello', protocolVersion: 1 })).toBe(false);
    expect(await client.sendInner(ROOM, { t: 'catchup' })).toBe(false);
    expect(await client.sendInner(ROOM, { t: 'clientMessage', message: { type: 'ready' } })).toBe(
      false,
    );
    expect(await client.sendInner(ROOM, { t: 'pushUnsubscribe', endpoint: 'https://push' })).toBe(
      true,
    );
    expect(await client.sendInner(ROOM, { t: 'somethingNew' })).toBe(true);

    await waitUntil(() => host.received.length >= 3, 'the messages');
    expect(host.received.map((m) => m['t'])).toEqual(['hello', 'pushUnsubscribe', 'somethingNew']);
  });

  it('sends its frames in the order of their counters', async () => {
    const { client, host, rooms } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    // Many at once: each seal takes its own time, and the frames must still
    // leave in the order the counters were taken.
    const sends = Array.from({ length: 20 }, (_, i) =>
      client.sendClient(ROOM, { type: 'sendPrompt', text: `prompt ${i}` }),
    );
    expect(await Promise.all(sends)).toEqual(Array(20).fill(true));

    await waitUntil(() => host.received.length === 21, 'every frame');
    expect(host.receivedCounters).toEqual(Array.from({ length: 21 }, (_, i) => i));
    const texts = host.received
      .slice(1)
      .map((m) => (m['message'] as { text: string }).text);
    expect(texts).toEqual(Array.from({ length: 20 }, (_, i) => `prompt ${i}`));
  });

  it('greets the window again when the greeting is not answered', async () => {
    const { host, rooms } = await start({ greetingTimeoutMs: 40 });

    // The host never answers the first greeting.
    await waitUntil(() => rooms()[0]?.state === 'failed', 'the failure');
    expect(rooms()[0]?.problem?.code).toBe('no-answer');

    // The room is greeted again — a new handshake — and this time answered.
    host.received = [];
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
  });

  it('starts the session again when a frame does not open', async () => {
    const { host, rooms } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
    const handshakes = (): number => host.received.filter((m) => m['t'] === 'hello').length;

    // A frame sealed under another key.
    const sealed = await sealFrame(
      crypto,
      await importAes(new Uint8Array(32).fill(1)),
      1,
      DIRECTION_HOST_TO_DEVICE,
      frameAad(ROOM, DEVICE),
      utf8('{"t":"hostMessage","message":{"type":"x"}}'),
    );
    host.deliver(sealed);

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the break');
    expect(rooms()[0]?.problem?.code).toBe('broken');
    await waitUntil(() => handshakes() === 2, 'a new greeting');
  });

  it('holds what the UI sends until the greeting is answered, and asks for the room first', async () => {
    const { client, host } = await start();
    await waitUntil(() => host.received.some((m) => m['t'] === 'hello'), 'the greeting');

    client.openRoom(ROOM);
    const sent = client.sendClient(ROOM, { type: 'abortTurn' });
    await flush();
    // Nothing but the greeting has gone out.
    expect(host.received.map((m) => m['t'])).toEqual(['hello']);

    await answerGreeting(host);
    expect(await sent).toBe(true);
    await waitUntil(() => host.received.length === 3, 'the request');
    expect(host.received[1]).toEqual({ t: 'catchup' });
    expect(host.received[2]).toEqual({ t: 'clientMessage', message: { type: 'abortTurn' } });
  });

  it('asks for the open room again on every new session', async () => {
    const { client, host, rooms } = await start();
    client.openRoom(ROOM);
    await answerGreeting(host);
    await waitUntil(() => host.received.some((m) => m['t'] === 'catchup'), 'the first request');

    // A frame that does not open: the session starts over.
    host.deliver(new Uint8Array(40));
    await waitUntil(() => rooms()[0]?.state === 'failed', 'the break');
    host.received = [];
    await answerGreeting(host);

    await waitUntil(() => host.received.some((m) => m['t'] === 'catchup'), 'the request again');
  });

  it('starts the session of the room it left over, so that the host stops sending it', async () => {
    const { client, host, rooms } = await start();
    client.openRoom(ROOM);
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
    host.received = [];

    client.openRoom(undefined);

    // A new greeting is a new session, which the host lists and does not send.
    await waitUntil(() => host.received.some((m) => m['t'] === 'hello'), 'a new greeting');
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room again');
    expect(host.received.some((m) => m['t'] === 'catchup')).toBe(false);
  });

  it('does not wait for ever for a host that never answers the opening', async () => {
    const { client, host, rooms, history } = await start(
      { handshakeTimeoutMs: 40 },
      { ignoreOpenings: 1 },
    );
    // What the UI asked for waits with the room — and is let go with it.
    const sent = client.sendClient(ROOM, { type: 'abortTurn' });

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the failure');
    expect(rooms()[0]?.problem?.code).toBe('no-answer');
    expect(await sent).toBe(false);

    // The room is opened again — and this time the host answers.
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
    expect(host.openings).toBe(2);
    expect(history).toEqual(['connecting', 'failed', 'connecting', 'ready']);
  });

  it('opens the session again when the opening could not be sent', async () => {
    const { host, rooms, history } = await start({}, { refuseSends: 1 });

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the failure');
    expect(rooms()[0]?.problem?.code).toBe('broken');

    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
    // The first opening never reached the host; the second one did.
    expect(host.openings).toBe(1);
    expect(history).toEqual(['failed', 'connecting', 'ready']);
  });

  it('does not let a greeting that never ends hold the other rooms back', async () => {
    let reads = 0;
    const { host, rooms } = await start({
      greetingTimeoutMs: 40,
      // The first read of what the page keeps never comes back.
      cachedUi: () => {
        reads += 1;
        return reads === 1 ? new Promise<string | undefined>(() => undefined) : Promise.resolve('a'.repeat(64));
      },
    });

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the failure');
    expect(rooms()[0]?.problem?.code).toBe('no-answer');
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
  });

  it('starts the session over when a frame cannot be sealed, and sends in order again', async () => {
    const faulty = faultyCrypto();
    const { client, host, rooms } = await start({ crypto: faulty.crypto });
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    faulty.failNextSeal();
    expect(await client.sendClient(ROOM, { type: 'abortTurn' })).toBe(false);

    // The spent counter is not left behind: the session breaks, opens again…
    await waitUntil(() => rooms()[0]?.state === 'failed', 'the break');
    expect(rooms()[0]?.problem?.code).toBe('broken');
    host.received = [];
    host.receivedCounters = [];
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room again');

    // …and the frames of the new session carry the counters the host expects.
    expect(await client.sendClient(ROOM, { type: 'abortTurn' })).toBe(true);
    await waitUntil(() => host.received.length === 2, 'the message');
    expect(host.receivedCounters).toEqual([0, 1]);
  });

  it('starts the session over when a frame cannot be sent after the room is ready', async () => {
    const { client, host, rooms, refuse } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    refuse(1);
    expect(await client.sendClient(ROOM, { type: 'abortTurn' })).toBe(false);

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the break');
    host.received = [];
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room again');
    expect(host.openings).toBe(2);
  });

  it('lets a late answer to an earlier opening go, and takes the current one', async () => {
    const { host, rooms } = await start({ handshakeTimeoutMs: 40 });
    host.holdChallenges = true;

    // The first opening is answered too late: the page opens again.
    await waitUntil(() => host.openings === 2 && host.held.length === 2, 'the second opening');
    const [late, current] = host.held;
    host.holdChallenges = false;

    // The answer to the first opening arrives first — it is not a stranger's.
    host.deliver(late!);
    host.deliver(current!);

    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');
    expect(rooms()[0]?.problem).toBeUndefined();

    // A late answer that arrives after the session is made changes nothing.
    host.deliver(late!);
    await flush();
    expect(rooms()[0]?.state).toBe('ready');
  });

  it('still says so when a proof opens under none of its openings', async () => {
    const { host, rooms } = await start({
      // The phone holds a key the host does not.
      deviceKey: await importDeviceKey(crypto, new Uint8Array(32).fill(9)),
    });

    await waitUntil(() => rooms()[0]?.state === 'failed', 'the failure');
    expect(rooms()[0]?.problem?.code).toBe('not-the-host');
    expect(host.openings).toBe(1);
  });

  it('asks for the room before a listener that hears it is ready can send', async () => {
    let sent = false;
    const { client, host } = await start({}, {
      onRooms: (list, phone) => {
        // The page sends the moment it hears the room is ready.
        if (!sent && list[0]?.state === 'ready') {
          sent = true;
          void phone.sendClient(ROOM, { type: 'abortTurn' });
        }
      },
    });
    client.openRoom(ROOM);

    await answerGreeting(host);

    await waitUntil(() => host.received.length === 3, 'the messages');
    expect(host.received.map((m) => m['t'])).toEqual(['hello', 'catchup', 'clientMessage']);
  });

  it('opens no socket when a listener stops it on hearing that it connects', async () => {
    let sockets = 0;
    const states: string[] = [];
    const client: DeviceClient = new DeviceClient({
      crypto,
      connect: () => {
        sockets += 1;
        return { send: () => true, close: () => undefined };
      },
      relayBase: 'ws://relay.test',
      machine: 'machine-1',
      deviceId: DEVICE,
      deviceKey: KEY,
      loaderVersion: '1',
      cachedUi: async () => undefined,
      keepBundle: async () => true,
      visible: true,
      events: {
        onState: (state) => {
          states.push(state.kind);
          if (state.kind === 'connecting') client.stop();
        },
      },
    });
    clients.push(client);

    client.start();

    expect(sockets).toBe(0);
    expect(states).toEqual(['connecting', 'stopped']);
    expect(client.state.kind).toBe('stopped');
  });

  it('arms no retry when a listener stops it on hearing the connection dropped', async () => {
    const phone = await controlledClient((state, client) => {
      if (state.kind === 'reconnecting') client.stop();
    });

    phone.dropConnection(0);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(phone.sockets.length).toBe(1);
    expect(phone.client.state.kind).toBe('stopped');
  });

  it('keeps one connection when a listener stops and starts it on hearing the connection dropped', async () => {
    let restarted = false;
    const phone = await controlledClient((state, client) => {
      if (state.kind === 'reconnecting' && !restarted) {
        restarted = true;
        client.stop();
        client.start();
      }
    });

    phone.dropConnection(0);
    await new Promise((resolve) => setTimeout(resolve, 60));

    // The listener's start opened the second; the old close armed nothing.
    expect(phone.sockets.length).toBe(2);
    expect(phone.client.state.kind).toBe('connecting');
  });

  it('keeps one connection when a listener stops and starts it as the rooms go', async () => {
    let restarted = false;
    const phone = await controlledClient(undefined, (rooms, client) => {
      if (rooms.length === 0 && !restarted) {
        restarted = true;
        client.stop();
        client.start();
      }
    });
    phone.listRooms(0, [ROOM]);

    phone.dropConnection(0);
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(phone.sockets.length).toBe(2);
    expect(phone.client.state.kind).toBe('connecting');
  });

  it('tells every greeted room when the page goes off screen', async () => {
    const { client, host, rooms } = await start();
    await answerGreeting(host);
    await waitUntil(() => rooms()[0]?.state === 'ready', 'the room');

    client.setVisible(false);

    await waitUntil(() => host.received.length === 2, 'the notice');
    expect(host.received[1]).toEqual({ t: 'visibility', visible: false });
  });
});

/** An AES key from raw bytes — a key that is not the session's. */
async function importAes(raw: Uint8Array): Promise<RemoteCryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}
