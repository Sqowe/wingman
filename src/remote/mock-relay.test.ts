/**
 * Tests for the in-process mock relay.
 *
 * These exercise the routing rules the extension host depends on: token
 * authentication, the device allow-list, frame routing in both directions,
 * presence, pairing channels and the frame size cap.
 */

import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from './mock-relay';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_HOST_PATH,
  RELAY_MAX_PAIRS,
  RELAY_MAX_ROOMS,
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '../shared/remote-envelope';

const TOKEN = 'relay-token-for-tests';

let relay: MockRelay | undefined;

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
});

/**
 * A client connection that buffers envelopes.
 *
 * The relay sends a frame the moment a connection is accepted, which can
 * happen *before* the client has finished its own handshake — so a listener
 * attached after `open` would miss it. Buffering from the first byte removes
 * the race instead of papering over it with a sleep.
 */
class TestClient {
  public readonly socket: WebSocket;
  private readonly _queue: RelayEnvelope[] = [];
  private readonly _waiters: Array<(envelope: RelayEnvelope) => void> = [];
  /** The close code, recorded from the moment the connection was made. */
  private _closeCode: number | undefined;
  private _closeWaiters: Array<(code: number) => void> = [];

  constructor(socket: WebSocket) {
    this.socket = socket;
    // The close is recorded from the start, so a socket that closed before
    // the test attached its listener is not missed.
    socket.on('close', (code: number) => {
      this._closeCode = code;
      for (const waiter of this._closeWaiters) waiter(code);
      this._closeWaiters = [];
    });
    socket.on('message', (data: Buffer) => {
      const parsed = decodeRelayEnvelope(data.toString('utf8'));
      if (!parsed.ok) return; // a malformed frame is the relay's problem
      const waiter = this._waiters.shift();
      if (waiter) waiter(parsed.envelope);
      else this._queue.push(parsed.envelope);
    });
  }

  /** Close the connection. */
  public close(): void {
    this.socket.close();
  }

  /** Wait for the connection to close, whether it has closed already or not. */
  public waitForClose(timeoutMs = 2000): Promise<number> {
    if (this._closeCode !== undefined) return Promise.resolve(this._closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for the socket to close')),
        timeoutMs,
      );
      this._closeWaiters.push((code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  /** The envelopes received so far, oldest first. */
  public received(): RelayEnvelope[] {
    return [...this._queue];
  }

  /** Wait for the next envelope, or one already buffered. */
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

  /** Send an envelope to the relay. */
  public send(envelope: RelayEnvelope): void {
    this.socket.send(encodeRelayEnvelope(envelope));
  }
}

/** Open a client connection and wait for it to be established. */
function connect(url: string, headers?: Record<string, string>): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    const client = new TestClient(socket);
    socket.once('open', () => resolve(client));
    socket.once('error', reject);
  });
}

/**
 * Wait for the next envelope with a given op.
 *
 * The relay interleaves presence messages with payloads, so a test that
 * wants one specific envelope reads until it finds it.
 */
async function nextOf(peer: TestClient, op: string): Promise<RelayEnvelope> {
  for (;;) {
    const envelope = await peer.next();
    if (envelope.op === op) return envelope;
  }
}

/**
 * Wait until a condition holds.
 *
 * The relay processes each connection on its own, so a test that sends the
 * host's announcement and immediately connects the device is racing: the
 * device may be refused because the relay has not processed the
 * announcement yet. Polling the relay's own state is the fix — the timeout
 * is a failure bound, not the synchronisation.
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

/** Wait for a socket to close, and report the code. */
function closed(socket: WebSocket, timeoutMs = 2000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('timed out waiting for the socket to close')),
      timeoutMs,
    );
    socket.once('close', (code: number) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

/** Wait for a client's connection to close — recorded from its creation. */
function closedClient(client: TestClient, timeoutMs = 2000): Promise<number> {
  return client.waitForClose(timeoutMs);
}

/**
 * Connect a host the way the extension does — with its machine in the query
 * and the relay token — and read the relay's greeting, which comes first.
 */
async function connectHost(started: MockRelay, machine = 'machine-1'): Promise<TestClient> {
  const host = await connect(started.hostUrl(machine), { Authorization: `Bearer ${TOKEN}` });
  expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
  return host;
}

/**
 * Connect a phone that the relay is expected to refuse, and return the
 * close code it was refused with.
 *
 * A refused phone is accepted and closed at once with a code — a browser
 * cannot read the status of a refused upgrade — so the connection opens,
 * and nothing but the close arrives on it.
 */
async function refusedWith(url: string): Promise<number> {
  const client = await connect(url);
  const code = await client.waitForClose();
  expect(client.received()).toEqual([]);
  return code;
}

/** Start a relay with a host connected and one room open. */
async function startWithHost(
  options: Partial<Parameters<typeof MockRelay.start>[0]> = {},
): Promise<{ relay: MockRelay; host: TestClient }> {
  const started = await MockRelay.start({ token: TOKEN, ...options });
  relay = started;
  const host = await connectHost(started);
  host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
  host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
  // The relay processes the host's messages on its own; wait until they are
  // in, so a device that connects next is not refused for a race.
  await waitUntil(
    () => started.hasRoom('machine-1', 'room-1') && started.hasDevice('machine-1', 'device-1'),
    'the host announcement to be processed',
  );
  return { relay: started, host };
}

describe('MockRelay — host authentication', () => {
  it('accepts a host that presents the relay token', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
    expect(started.stats.hostsAccepted).toBe(1);
  });

  it('refuses a host with the wrong token', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    // The server refuses the upgrade, so the client sees an error.
    await expect(connect(started.hostUrl('machine-1'), { Authorization: 'Bearer wrong' })).rejects.toThrow();
    expect(started.stats.hostsRefused).toBe(1);
  });

  it('refuses a host with no token at all', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    await expect(connect(started.hostUrl('machine-1'))).rejects.toThrow();
    expect(started.stats.hostsRefused).toBe(1);
  });
});

describe('MockRelay — device allow-list', () => {
  it('accepts a device the host announced', async () => {
    const { relay: started } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    expect(device.socket.readyState).toBe(WebSocket.OPEN);
    expect(started.stats.devicesAccepted).toBe(1);
  });

  it('refuses a device the host did not announce, saying it is not paired', async () => {
    const { relay: started } = await startWithHost();
    expect(await refusedWith(started.deviceUrl('machine-1', 'stranger'))).toBe(
      RELAY_CLOSE_NOT_PAIRED,
    );
    expect(started.stats.devicesRefused).toBe(1);
  });

  it('refuses a device for a machine with no host online, saying it is offline', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    expect(await refusedWith(started.deviceUrl('machine-1', 'device-1'))).toBe(
      RELAY_CLOSE_MACHINE_OFFLINE,
    );
    expect(started.stats.devicesRefused).toBe(1);
  });

  it('says the machine is offline while its window has not announced the devices', async () => {
    // A window that has just come back opens its room before it sends its
    // device list; a phone in between must not be told it was unpaired.
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    await waitUntil(() => started.hasRoom('machine-1', 'room-1'), 'the room to open');
    expect(await refusedWith(started.deviceUrl('machine-1', 'device-1'))).toBe(
      RELAY_CLOSE_MACHINE_OFFLINE,
    );
  });

  it('refuses a device connection without a device id', async () => {
    const { relay: started } = await startWithHost();
    await expect(connect(`${started.baseUrl}/ws/v1/device?machine=machine-1`)).rejects.toThrow();
  });
});

describe('MockRelay — rooms', () => {
  it('reports the online rooms to a device when it connects', async () => {
    const { relay: started } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1'] });
  });

  it('reports a room that opens later', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next(); // the initial rooms report
    host.send({ op: 'open', machine: 'machine-1', room: 'room-2' });
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1', 'room-2'] });
  });

  it('reports a room that closes', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    host.send({ op: 'close', room: 'room-1' });
    expect(await device.next()).toEqual({ op: 'rooms', rooms: [] });
  });

  it('takes the rooms offline when the host goes away', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    host.socket.close();
    expect(await device.next()).toEqual({ op: 'rooms', rooms: [] });
    // And the phone is told the machine went offline, not that it was
    // unpaired.
    expect(await device.waitForClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
  });
});

describe('MockRelay — revision 1 of the relay contract', () => {
  it('greets a host with the relay revision, before anything else', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connect(started.hostUrl('machine-1'), { Authorization: `Bearer ${TOKEN}` });
    expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
  });

  it('binds a host to the machine in its query, before it sends anything', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started, 'machine-1');
    // An open for another machine is dropped; the one for its own is applied.
    host.send({ op: 'open', machine: 'machine-2', room: 'room-x' });
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    await waitUntil(() => started.hasRoom('machine-1', 'room-1'), 'the room to open');
    expect(started.hasRoom('machine-2', 'room-x')).toBe(false);
  });

  it('binds a host with no machine in its query on its first open', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connect(`${started.baseUrl}${RELAY_HOST_PATH}`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'open', machine: 'machine-2', room: 'room-x' });
    host.send({ op: 'open', machine: 'machine-1', room: 'room-2' });
    await waitUntil(() => started.hasRoom('machine-1', 'room-2'), 'the second room to open');
    expect(started.hasRoom('machine-2', 'room-x')).toBe(false);
  });

  it('hands the room to a window that reconnects while its old connection lingers', async () => {
    // After a network change the relay often still holds the window's old
    // connection when the window connects again with the same room id.
    const { relay: started, host: oldHost } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1'] });
    device.send({ op: 'frame', room: 'room-1', ct: 'QUFBQQ==' });
    await nextOf(oldHost, 'frame');

    const oldClosed = oldHost.waitForClose();
    const newHost = await connectHost(started);
    newHost.send({ op: 'open', machine: 'machine-1', room: 'room-1' });

    // The device sees the room go away and come back: its session was with
    // the old connection.
    expect(await device.next()).toEqual({ op: 'rooms', rooms: [] });
    for (;;) {
      const envelope = await device.next();
      if (envelope.op === 'rooms' && envelope.rooms.includes('room-1')) break;
    }
    expect(await oldClosed).toBe(1000);

    // The room's traffic goes to the new connection, and the device joins
    // the room afresh.
    device.send({ op: 'frame', room: 'room-1', ct: 'QkJCQg==' });
    expect(await newHost.next()).toEqual({
      op: 'deviceJoined',
      room: 'room-1',
      device: 'device-1',
    });
    expect(await newHost.next()).toEqual({
      op: 'frame',
      room: 'room-1',
      device: 'device-1',
      ct: 'QkJCQg==',
    });
  });

  it('takes only the handed-over room from an older connection that holds another', async () => {
    // The relay's rule, mirrored: the older connection is closed once it
    // holds no room (relay: `_handOverRoom`, and its router test "keeps an
    // older connection that still holds another room"). A window holds one
    // room, so in practice the older connection is always closed — but a
    // stricter mock would test the extension against a relay that does not
    // exist. What must hold either way: the older connection loses every
    // right over the room it gave up.
    const { relay: started, host: oldHost } = await startWithHost();
    oldHost.send({ op: 'open', machine: 'machine-1', room: 'room-2' });
    await waitUntil(() => started.hasRoom('machine-1', 'room-2'), 'the second room');
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1', 'room-2'] });

    const newHost = await connectHost(started);
    newHost.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    let sawGone = false;
    for (;;) {
      const envelope = await device.next();
      if (envelope.op !== 'rooms') continue;
      if (!envelope.rooms.includes('room-1')) sawGone = true;
      if (sawGone && envelope.rooms.includes('room-1')) break;
    }

    // Into the room it gave up, the older connection can no longer write;
    // into the room it still holds, it can. A frame sent after the forbidden
    // one on the same connection arrives only once that one was dealt with.
    oldHost.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'Q0NDQw==' });
    oldHost.send({ op: 'frame', room: 'room-2', device: 'device-1', ct: 'RERERA==' });
    expect(await nextOf(device, 'frame')).toEqual({
      op: 'frame',
      room: 'room-2',
      device: 'device-1',
      ct: 'RERERA==',
    });
    // Nor can it close it.
    oldHost.send({ op: 'close', room: 'room-1' });
    oldHost.send({ op: 'close', room: 'room-2' });
    await waitUntil(() => !started.hasRoom('machine-1', 'room-2'), 'its own room to close');
    expect(started.hasRoom('machine-1', 'room-1')).toBe(true);
    // Once it holds no room it is no different from any other window
    // without one: still connected, owning nothing.
    expect(oldHost.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('keeps the latest list when its announcer leaves and another announcer stays', async () => {
    // As in the relay: the list is the machine's — every window announces
    // the same one from the shared secret storage — so the latest
    // announcement is the newer truth, and it is not rolled back to an older
    // window's list when the latest announcer leaves.
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const hostA = await connectHost(started);
    const hostB = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    hostA.send({ op: 'devices', machine: 'machine-1', devices: ['device-a'] });
    await waitUntil(() => started.hasDevice('machine-1', 'device-a'), "A's announcement");
    hostB.send({ op: 'devices', machine: 'machine-1', devices: ['device-b'] });
    await waitUntil(() => started.hasDevice('machine-1', 'device-b'), "B's announcement");

    const bClosed = hostB.waitForClose();
    hostB.close();
    await bClosed;
    await waitUntil(() => !started.hasRoom('machine-1', 'room-b'), "B's room to go");

    // A has announced and is connected, so the machine is ready; the list is
    // B's, the latest.
    const deviceB = await connect(started.deviceUrl('machine-1', 'device-b'));
    expect(await deviceB.next()).toEqual({ op: 'rooms', rooms: ['room-a'] });
    expect(await refusedWith(started.deviceUrl('machine-1', 'device-a'))).toBe(
      RELAY_CLOSE_NOT_PAIRED,
    );
  });

  it('is not ready for phones after a reconnect until the window announces again', async () => {
    const { relay: started, host: oldHost } = await startWithHost();
    const newHost = await connectHost(started);
    newHost.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    // The old connection is closed once its room is handed over.
    expect(await oldHost.waitForClose()).toBe(1000);
    // The list the old connection announced is not the new one's.
    expect(await refusedWith(started.deviceUrl('machine-1', 'device-1'))).toBe(
      RELAY_CLOSE_MACHINE_OFFLINE,
    );
    newHost.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(() => started.hasDevice('machine-1', 'device-1'), 'the announcement');
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    expect(await device.next()).toEqual({ op: 'rooms', rooms: ['room-1'] });
  });

  it('drops a pairing frame sent over a device connection', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(() => started.hasPair('machine-1', 'pair-1'), 'the pairing channel');
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    // The relay keeps one connection's order, so the room frame sent after
    // the forbidden one arrives only after it was dealt with — and would
    // arrive after it, had it been forwarded.
    device.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'Q0NDQw==' });
    device.send({ op: 'frame', room: 'room-1', ct: 'RERERA==' });
    expect(await host.next()).toEqual({ op: 'deviceJoined', room: 'room-1', device: 'device-1' });
    expect(await host.next()).toEqual({
      op: 'frame',
      room: 'room-1',
      device: 'device-1',
      ct: 'RERERA==',
    });
  });

  it('refuses a pairing session whose window left, though another window stays', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const hostA = await connectHost(started);
    const hostB = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    hostA.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(() => started.hasPair('machine-1', 'pair-1'), 'the pairing channel');

    hostA.close();
    await waitUntil(() => !started.hasPair('machine-1', 'pair-1'), 'the channel to go');
    expect(await refusedWith(started.pairUrl('machine-1', 'pair-1'))).toBe(
      RELAY_CLOSE_UNKNOWN_PAIRING,
    );
  });
});

describe('MockRelay — frame routing', () => {
  it('routes a frame from the host to the device', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    host.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'AAAA' });
    expect(await device.next()).toEqual({
      op: 'frame',
      room: 'room-1',
      device: 'device-1',
      ct: 'AAAA',
    });
  });

  it('routes a frame from the device to the host, tagged with the device id', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    device.send({ op: 'frame', room: 'room-1', ct: 'BBBB' });
    // The relay reports the device joining the room before the payload.
    expect(await host.next()).toEqual({ op: 'deviceJoined', room: 'room-1', device: 'device-1' });
    expect(await host.next()).toEqual({
      op: 'frame',
      room: 'room-1',
      device: 'device-1',
      ct: 'BBBB',
    });
  });

  it('reports a device joining a room', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    device.send({ op: 'frame', room: 'room-1', ct: 'BBBB' });
    expect(await host.next()).toEqual({ op: 'deviceJoined', room: 'room-1', device: 'device-1' });
  });

  it('reports a device leaving a room when it disconnects', async () => {
    const { relay: started, host } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    device.send({ op: 'frame', room: 'room-1', ct: 'BBBB' });
    await host.next(); // deviceJoined
    await host.next(); // the frame itself
    device.socket.close();
    expect(await host.next()).toEqual({ op: 'deviceLeft', room: 'room-1', device: 'device-1' });
  });

  it('drops a frame for a device that is not connected', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'AAAA' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the frame to be dropped',
    );
  });

  it('drops a frame for a room the host has not opened', async () => {
    const { relay: started } = await startWithHost();
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    device.send({ op: 'frame', room: 'room-unknown', ct: 'BBBB' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the frame to be dropped',
    );
  });

  it('counts a malformed envelope as malformed, not as a routing failure', async () => {
    const { relay: started, host } = await startWithHost();
    host.socket.send('{not json');
    host.socket.send(encodeRelayEnvelope({ op: 'nonsense' } as unknown as RelayEnvelope));
    await waitUntil(
      () => started.stats.framesMalformed === 2,
      'the malformed envelopes to be counted',
    );
  });
});

describe('MockRelay — pairing', () => {
  it('accepts a pairing connection for a channel the host opened', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-1'));
    expect(pairing.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('refuses a pairing connection for a channel the host did not open', async () => {
    const { relay: started } = await startWithHost();
    expect(await refusedWith(started.pairUrl('machine-1', 'pair-unknown'))).toBe(
      RELAY_CLOSE_UNKNOWN_PAIRING,
    );
  });

  it('refuses a pairing connection for a machine with no host online', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    expect(await refusedWith(started.pairUrl('machine-1', 'pair-1'))).toBe(
      RELAY_CLOSE_MACHINE_OFFLINE,
    );
  });

  it('routes a pairing frame from the phone to the host', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-1'));
    pairing.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'CCCC' });
    expect(await host.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: 'CCCC' });
  });

  it('routes a pairing frame from the host to the phone', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-1'));
    host.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
    expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
  });

  it('closes the pairing channel when the host closes it', async () => {
    const { relay: started, host } = await startWithHost();
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-1'));
    host.send({ op: 'pairClose', pairId: 'pair-1' });
    // Closing a channel is the normal end of a pairing.
    expect(await closed(pairing.socket)).toBe(1000);
  });
});

describe('MockRelay — frame size cap', () => {
  it('refuses a frame beyond the cap', async () => {
    const started = await MockRelay.start({ token: TOKEN, maxMessageBytes: 1024 });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasRoom('machine-1', 'room-1') && started.hasDevice('machine-1', 'device-1'),
      'the host announcement to be processed',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    // A frame whose payload exceeds the cap.
    host.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'A'.repeat(4096) });
    // The oversized message is refused at the socket, so the device sees the
    // host go away rather than the frame.
    expect(await closed(device.socket)).toBeGreaterThan(0);
    expect(started.stats.framesTooLarge).toBe(1);
  });
});

describe('MockRelay — rate limit', () => {
  it('refuses connections beyond the limit', async () => {
    const started = await MockRelay.start({ token: TOKEN, rateLimit: 1 });
    relay = started;
    const headers = { Authorization: `Bearer ${TOKEN}` };
    await connect(started.hostUrl('machine-1'), headers);
    await expect(connect(started.hostUrl('machine-1'), headers)).rejects.toThrow();
    expect(started.stats.hostsRefused).toBe(1);
  });
});


describe('MockRelay — the rules a relay has to enforce', () => {
  it('refuses a frame whose ciphertext is over the cap', async () => {
    const started = await MockRelay.start({ token: TOKEN, maxMessageBytes: 1024 });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasRoom('machine-1', 'room-1') && started.hasDevice('machine-1', 'device-1'),
      'the host announcement to be processed',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    // A frame whose payload exceeds the cap.
    host.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'A'.repeat(4096) });
    // The oversized message is refused at the socket, so the device sees the
    // host go away rather than the frame.
    expect(await closed(device.socket)).toBeGreaterThan(0);
    expect(started.stats.framesTooLarge).toBe(1);
  });

  it('keeps two machines apart when their room ids collide', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'shared-room' });
    const hostB = await connectHost(started, 'machine-2');
    hostB.send({ op: 'open', machine: 'machine-2', room: 'shared-room' });

    await waitUntil(
      () => started.hasRoom('machine-1', 'shared-room') && started.hasRoom('machine-2', 'shared-room'),
      'both rooms to be open',
    );

    // The first host closing its room leaves the other machine alone.
    hostA.send({ op: 'close', room: 'shared-room' });
    await waitUntil(
      () => !started.hasRoom('machine-1', 'shared-room'),
      'the first room to close',
    );
    expect(started.hasRoom('machine-2', 'shared-room')).toBe(true);
  });

  it('does not let one host close another machine\'s room', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    const hostB = await connectHost(started, 'machine-2');
    hostB.send({ op: 'open', machine: 'machine-2', room: 'room-b' });
    await waitUntil(
      () => started.hasRoom('machine-1', 'room-a') && started.hasRoom('machine-2', 'room-b'),
      'both rooms to be open',
    );

    // The second host names the first machine's room — it does not own it.
    hostB.send({ op: 'close', room: 'room-a' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(started.hasRoom('machine-1', 'room-a')).toBe(true);
  });

  it('replaces a device that reconnects, and keeps the replacement working', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasDevice('machine-1', 'device-1'),
      'the device to be announced',
    );

    const first = await connect(started.deviceUrl('machine-1', 'device-1'));
    await first.next();

    // The device reconnects — the old connection is replaced.
    const second = await connect(started.deviceUrl('machine-1', 'device-1'));
    await second.next();

    // The old connection closing must not take the new one out of the table.
    first.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(started.connectedDevices('machine-1')).toContain('device-1');

    // And the replacement still receives frames.
    host.send({ op: 'frame', room: 'room-1', device: 'device-1', ct: 'AAAA' });
    const envelope = await second.next();
    expect(envelope).toMatchObject({ op: 'frame', room: 'room-1', ct: 'AAAA' });
  });

  it('closes the pairing sessions when the host goes away', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-1'));

    // The host goes away — the pairing session has nothing to talk to any
    // more, so it is closed.
    const pairingClosed = closedClient(pairing);
    host.close();
    // The code it scanned is gone with the window: it needs a new one.
    expect(await pairingClosed).toBe(RELAY_CLOSE_UNKNOWN_PAIRING);
  });

  it('drops a device from the allow-list, and closes its connection', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasDevice('machine-1', 'device-1'),
      'the device to be announced',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    // The host drops it from the list.
    const deviceClosed = closedClient(device);
    host.send({ op: 'devices', machine: 'machine-1', devices: [] });
    // It is told why — the code it would be refused with if it connected now.
    expect(await deviceClosed).toBe(RELAY_CLOSE_NOT_PAIRED);
    expect(started.connectedDevices('machine-1')).not.toContain('device-1');
  });
});


describe('MockRelay — pairing channels', () => {
  it('replaces a pairing session that reconnects, and keeps the replacement working', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-1'),
      'the pairing channel to be announced',
    );

    const first = await connect(started.pairUrl('machine-1', 'pair-1'));
    // Armed before the replacement: the old socket may close at any moment.
    const firstClosed = closedClient(first);
    const second = await connect(started.pairUrl('machine-1', 'pair-1'));

    // The old session is terminated — it may not keep injecting frames.
    expect(await firstClosed).toBeGreaterThan(0);
    first.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'CCCC' });
    // A barrier: the replacement's own frame proves the relay has processed
    // everything before it.
    const before = host.received().length;
    second.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
    const forwardedPair = await host.next();
    expect(forwardedPair).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
    // Only the replacement's frame was forwarded.
    expect(host.received().length).toBe(before);

    // The replacement works.
    second.send({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
    const envelope = await host.next();
    expect(envelope).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: 'DDDD' });
  });

  it('takes only its own pairing channels with it when a window goes away', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    hostA.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-a' });
    const hostB = await connectHost(started);
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    hostB.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-b' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-a') && started.hasPair('machine-1', 'pair-b'),
      'both pairing channels to be announced',
    );

    const pairA = await connect(started.pairUrl('machine-1', 'pair-a'));
    const pairB = await connect(started.pairUrl('machine-1', 'pair-b'));

    // The first window goes away — only its own channel goes with it.
    const pairAClosed = closedClient(pairA);
    hostA.close();
    expect(await pairAClosed).toBeGreaterThan(0);
    await waitUntil(
      () => !started.hasPair('machine-1', 'pair-a'),
      "the first window's pairing channel to be withdrawn",
    );
    expect(pairB.socket.readyState).toBe(WebSocket.OPEN);

    // And the other window's channel is still announced.
    expect(started.hasPair('machine-1', 'pair-b')).toBe(true);
    expect(started.hasPair('machine-1', 'pair-a')).toBe(false);
  });

  it('does not let one window close another window\'s pairing channel', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    hostA.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-a' });
    const hostB = await connectHost(started);
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-a'),
      'the pairing channel to be announced',
    );

    // The second window tries to close the first one's channel.
    hostB.send({ op: 'pairClose', pairId: 'pair-a' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the close to be refused',
    );
    expect(started.hasPair('machine-1', 'pair-a')).toBe(true);
  });

  it('refuses to open more rooms than the limit allows', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);

    for (let i = 0; i < RELAY_MAX_ROOMS; i++) {
      host.send({ op: 'open', machine: 'machine-1', room: `room-${i}` });
    }
    await waitUntil(
      () => started.rooms('machine-1').length === RELAY_MAX_ROOMS,
      'every room to be open',
    );

    // One beyond the limit is refused — and the rooms report stays within
    // the contract, so the devices keep hearing about the rooms.
    host.send({ op: 'open', machine: 'machine-1', room: 'one-too-many' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the open to be refused',
    );
    expect(started.rooms('machine-1')).toHaveLength(RELAY_MAX_ROOMS);
    expect(started.rooms('machine-1')).not.toContain('one-too-many');
  });

  it('does not let a host write into a room another window owns', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    const hostB = await connectHost(started);
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    hostA.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasRoom('machine-1', 'room-a') && started.hasRoom('machine-1', 'room-b'),
      'both rooms to be open',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    // The second window tries to write into the first one's room.
    hostB.send({ op: 'frame', room: 'room-a', device: 'device-1', ct: 'AAAA' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the frame to be dropped',
    );
    expect(device.received().filter((envelope) => envelope.op === 'frame')).toHaveLength(0);
  });
});


describe('MockRelay — a device that is no longer allowed', () => {
  it('drops the frames of a device that was replaced', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasDevice('machine-1', 'device-1'),
      'the device to be announced',
    );

    const first = await connect(started.deviceUrl('machine-1', 'device-1'));
    await first.next();
    const second = await connect(started.deviceUrl('machine-1', 'device-1'));
    await second.next();

    // The replaced connection is terminated, so it cannot send at all.
    first.send({ op: 'frame', room: 'room-1', ct: 'AAAA' });
    // A barrier: the replacement's own frame proves the relay has processed
    // everything before it.
    const before = host.received().length;
    second.send({ op: 'frame', room: 'room-1', ct: 'BBBB' });
    const forwarded = await nextOf(host, 'frame');
    expect(forwarded).toMatchObject({ op: 'frame', ct: 'BBBB' });
    // Only the replacement's frame was forwarded — the stale one never was.
    expect(host.received().length).toBe(before);
  });

  it('drops the frames of a device that was removed from the allow-list', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasDevice('machine-1', 'device-1'),
      'the device to be announced',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();

    // The host drops it from the list.
    host.send({ op: 'devices', machine: 'machine-1', devices: [] });
    await waitUntil(
      () => started.connectedDevices('machine-1').length === 0,
      'the device to be revoked',
    );

    // The revoked connection is terminated, so a frame that was already in
    // flight cannot be routed either.
    device.send({ op: 'frame', room: 'room-1', ct: 'AAAA' });
    await waitUntil(
      () => started.connectedDevices('machine-1').length === 0,
      'the device to stay revoked',
    );
    expect(host.received().filter((envelope) => envelope.op === 'frame')).toHaveLength(0);
  });

  it('sends the pairing response to the window that owns the channel', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;

    const hostA = await connectHost(started);
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a' });
    const hostB = await connectHost(started);
    hostB.send({ op: 'open', machine: 'machine-1', room: 'room-b' });
    hostB.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-b' });
    await waitUntil(
      () => started.hasPair('machine-1', 'pair-b'),
      'the pairing channel to be announced',
    );
    const pairing = await connect(started.pairUrl('machine-1', 'pair-b'));

    pairing.send({ op: 'pairFrame', pairId: 'pair-b', ct: 'CCCC' });

    // The window that owns the channel receives it — and the other one does
    // not.
    const envelope = await hostB.next();
    expect(envelope).toEqual({ op: 'pairFrame', pairId: 'pair-b', ct: 'CCCC' });

    // A barrier: the other window's own traffic proves the relay has
    // processed the pairing frame, and it received nothing of it.
    hostA.send({ op: 'open', machine: 'machine-1', room: 'room-a2' });
    await waitUntil(
      () => started.hasRoom('machine-1', 'room-a2'),
      'the other window to be served',
    );
    expect(hostA.received().filter((e) => e.op === 'pairFrame')).toHaveLength(0);
  });
});


describe('MockRelay — the limits and the notices', () => {
  it('refuses to open more pairing channels than the limit allows', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });

    for (let i = 0; i < RELAY_MAX_PAIRS; i++) {
      host.send({ op: 'pairOpen', machine: 'machine-1', pairId: `pair-${i}` });
    }
    await waitUntil(
      () => started.hasPair('machine-1', `pair-${RELAY_MAX_PAIRS - 1}`),
      'every pairing channel to be announced',
    );

    // One beyond the limit is refused.
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'one-too-many' });
    await waitUntil(
      () => started.stats.framesDropped === 1,
      'the channel to be refused',
    );
    expect(started.hasPair('machine-1', 'one-too-many')).toBe(false);

    // Re-opening an existing channel at the limit still works.
    host.send({ op: 'pairOpen', machine: 'machine-1', pairId: 'pair-0' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(started.hasPair('machine-1', 'pair-0')).toBe(true);
  });

  it('tells the device that a room its window closed is gone', async () => {
    const started = await MockRelay.start({ token: TOKEN });
    relay = started;
    const host = await connectHost(started);
    host.send({ op: 'open', machine: 'machine-1', room: 'room-1' });
    host.send({ op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    await waitUntil(
      () => started.hasDevice('machine-1', 'device-1'),
      'the device to be announced',
    );
    const device = await connect(started.deviceUrl('machine-1', 'device-1'));
    await device.next();
    device.send({ op: 'frame', room: 'room-1', ct: 'AAAA' });
    await nextOf(host, 'frame');

    // The window closes the room — the host is told the device left it.
    host.send({ op: 'close', room: 'room-1' });
    const left = await nextOf(host, 'deviceLeft');
    expect(left).toEqual({ op: 'deviceLeft', room: 'room-1', device: 'device-1' });
  });

  it('limits the connections of every kind, and the attempts with a wrong token', async () => {
    const started = await MockRelay.start({ token: TOKEN, rateLimit: 2 });
    relay = started;

    // The first two hosts are accepted.
    await connectHost(started);
    await connectHost(started);
    // The third is over the limit — including one with a wrong token, which
    // is exactly what the limit is for.
    await expect(connect(started.hostUrl('machine-1'), { Authorization: 'Bearer wrong' })).rejects.toThrow();
    // And a device connection counts too.
    await expect(
      connect(started.deviceUrl('machine-1', 'device-1')),
    ).rejects.toThrow();
  });
});
