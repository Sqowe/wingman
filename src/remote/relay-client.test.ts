/**
 * Tests for the relay client — the host's side of the relay's outer envelope.
 *
 * They run against the in-process mock relay (`src/remote/mock-relay.ts`),
 * which enforces exactly the real relay's rules: the token is checked before
 * the upgrade, a host is bound to one machine, the greeting comes first, and
 * the host's first message must be `open`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { MockRelay } from './mock-relay';
import { RelayClient, type RelayCloseInfo } from './relay-client';
import {
  RELAY_REVISION,
  encodeRelayEnvelope,
} from '../shared/remote-envelope';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';
const DEVICE = 'device-1';

let relay: MockRelay | undefined;
let scriptedServer: WebSocketServer | undefined;

afterEach(async () => {
  await relay?.stop();
  relay = undefined;
  if (scriptedServer) {
    await new Promise<void>((resolve) => scriptedServer?.close(() => resolve()));
    scriptedServer = undefined;
  }
});

/** Wait until a condition holds. */
async function waitUntil(
  predicate: () => boolean,
  what: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A client that records what it is told. */
function makeClient(
  overrides: Partial<ConstructorParameters<typeof RelayClient>[0]> = {},
): {
  client: RelayClient;
  welcomes: number[];
  closes: RelayCloseInfo[];
  frames: Array<{ room: string; device: string | undefined; ct: string }>;
  joined: Array<{ room: string; device: string }>;
  left: Array<{ room: string; device: string }>;
} {
  const welcomes: number[] = [];
  const closes: RelayCloseInfo[] = [];
  const frames: Array<{ room: string; device: string | undefined; ct: string }> = [];
  const joined: Array<{ room: string; device: string }> = [];
  const left: Array<{ room: string; device: string }> = [];
  const client = new RelayClient({
    url: 'ws://127.0.0.1:1/ws/v1/host?machine=machine-1',
    token: TOKEN,
    machine: MACHINE,
    room: ROOM,
    devices: () => [],
    ...overrides,
    events: {
      onWelcome: (rev) => welcomes.push(rev),
      onClosed: (info) => closes.push(info),
      onFrame: (room, device, ct) => frames.push({ room, device, ct }),
      onDeviceJoined: (room, device) => joined.push({ room, device }),
      onDeviceLeft: (room, device) => left.push({ room, device }),
    },
  });
  return { client, welcomes, closes, frames, joined, left };
}

describe('RelayClient — connecting', () => {
  it('is greeted with the relay’s revision', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes } = makeClient({ url: relay.hostUrl(MACHINE) });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    expect(welcomes[0]).toBe(RELAY_REVISION);
    client.close();
  });

  it('opens the room and announces the devices, in that order', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => ['device-a', 'device-b'],
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s two ops');
    const ops = relay?.hostOps ?? [];
    expect(ops[0]).toMatchObject({ op: 'open', machine: MACHINE, room: ROOM });
    expect(ops[1]).toMatchObject({
      op: 'devices',
      machine: MACHINE,
      devices: ['device-a', 'device-b'],
    });
    client.close();
  });

  it('announces the list it is given, not the one the store holds a moment later', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    let stored = ['device-a', 'device-b'];
    const announced: string[][] = [];
    const { client, welcomes } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => stored,
      onAnnounced: (devices) => announced.push([...devices]),
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s two ops');
    // The caller took its snapshot; the store moves on before it is sent.
    const snapshot = ['device-a'];
    stored = ['device-c'];
    expect(client.announceDevices(snapshot)).toBe(true);
    // A change to the caller's array afterwards changes nothing.
    snapshot.push('device-z');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 3, 'the new list');
    expect(relay?.hostOps[2]).toMatchObject({ op: 'devices', machine: MACHINE, devices: ['device-a'] });
    expect(announced).toEqual([['device-a', 'device-b'], ['device-a']]);
    client.close();
  });

  it('announces an empty list when it is given one', async () => {
    // Every phone was revoked: an empty snapshot is a list, not an unknown one.
    relay = await MockRelay.start({ token: TOKEN });
    const announced: string[][] = [];
    const { client, welcomes } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => ['device-a'],
      onAnnounced: (devices) => announced.push([...devices]),
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s two ops');
    expect(client.announceDevices([])).toBe(true);
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 3, 'the empty list');
    expect(relay?.hostOps[2]).toMatchObject({ op: 'devices', devices: [] });
    expect(announced).toEqual([['device-a'], []]);
    client.close();
  });

  it('does not record a list that could not be sent', () => {
    // No connection: the relay was told nothing, so nothing is recorded.
    const announced: string[][] = [];
    const { client } = makeClient({ onAnnounced: (devices) => announced.push([...devices]) });
    expect(client.announceDevices(['device-a'])).toBe(false);
    expect(announced).toEqual([]);
  });

  it('does not announce a list that is not known', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const announced: string[][] = [];
    const { client, welcomes } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => undefined,
      onAnnounced: (devices) => announced.push([...devices]),
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 1, 'the open');
    expect(client.announceDevices()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(relay?.hostOps.map((op) => op.op)).toEqual(['open']);
    expect(announced).toEqual([]);
    client.close();
  });

  it('binds the machine it names in the query', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes } = makeClient({ url: relay.hostUrl(MACHINE) });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s ops');
    expect(relay?.rooms(MACHINE)).toContain(ROOM);
    client.close();
  });

  it('reports a wrong token as unauthorized, with the status', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, closes } = makeClient({
      url: relay.hostUrl(MACHINE),
      token: 'the-wrong-token',
    });
    client.connect();
    await waitUntil(() => closes.length > 0, 'the refusal');
    expect(closes[0].reason).toBe('unauthorized');
    expect(closes[0].status).toBe(401);
  });

  it('reports a relay that never greets as no-welcome', async () => {
    // A relay that predates the greeting: it accepts the connection and says
    // nothing at all.
    scriptedServer = new WebSocketServer({ port: 0 });
    const port = (scriptedServer.address() as AddressInfo).port;
    const { client, closes } = makeClient({
      url: `ws://127.0.0.1:${port}/ws/v1/host?machine=${MACHINE}`,
      welcomeTimeoutMs: 100,
    });
    client.connect();
    await waitUntil(() => closes.length > 0, 'the missing greeting');
    expect(closes[0].reason).toBe('no-welcome');
  });

  it('gives up on a server that never answers the upgrade', async () => {
    // The connection is accepted and the upgrade is never answered — the
    // handshake has to time out, or the host would wait for ever with no
    // failure and so with no reconnect.
    const stalled = http.createServer();
    const stalledSockets: Duplex[] = [];
    stalled.on('upgrade', (_req, socket) => {
      stalledSockets.push(socket);
      // Deliberately silent: the socket stays open and nothing is answered.
    });
    await new Promise<void>((resolve) =>
      stalled.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (stalled.address() as AddressInfo).port;
    const { client, closes } = makeClient({
      url: `ws://127.0.0.1:${port}/ws/v1/host?machine=${MACHINE}`,
      handshakeTimeoutMs: 150,
    });
    client.connect();
    await waitUntil(() => closes.length > 0, 'the handshake to fail');
    expect(closes[0].reason).toBe('error');
    // The server's socket is still open — the upgrade was never answered.
    for (const socket of stalledSockets) socket.destroy();
    await new Promise<void>((resolve) => stalled.close(() => resolve()));
  });
});

describe('RelayClient — closing', () => {
  it('closes the room at the relay, so the phone sees the window go offline', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes } = makeClient({ url: relay.hostUrl(MACHINE) });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
    client.close();
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === false, 'the room to go');
    expect(relay?.hostOps.some((op) => op.op === 'close' && op.room === ROOM)).toBe(true);
  });

  it('reports the end of the connection exactly once', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes, closes } = makeClient({ url: relay.hostUrl(MACHINE) });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    client.close();
    client.close();
    await waitUntil(() => closes.length > 0, 'the close');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(closes.length).toBe(1);
    expect(closes[0].reason).toBe('stopped');
  });
});

describe('RelayClient — what the relay sends', () => {
  it('reports a device’s frame', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes, frames } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => [DEVICE],
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s ops');

    // The phone connects and sends a frame for the room.
    const phone = new WebSocket(relay!.deviceUrl(MACHINE, DEVICE));
    await new Promise<void>((resolve, reject) => {
      phone.on('open', () => resolve());
      phone.on('error', reject);
    });
    phone.send(encodeRelayEnvelope({ op: 'frame', room: ROOM, ct: 'AAAA' }));

    await waitUntil(() => frames.length > 0, 'the frame');
    expect(frames[0]).toMatchObject({ room: ROOM, device: DEVICE, ct: 'AAAA' });
    phone.close();
    client.close();
  });

  it('reports a device joining and leaving the room', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes, joined, left } = makeClient({
      url: relay.hostUrl(MACHINE),
      devices: () => [DEVICE],
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => (relay?.hostOps.length ?? 0) >= 2, 'the host’s ops');

    const phone = new WebSocket(relay!.deviceUrl(MACHINE, DEVICE));
    await new Promise<void>((resolve, reject) => {
      phone.on('open', () => resolve());
      phone.on('error', reject);
    });
    phone.send(encodeRelayEnvelope({ op: 'frame', room: ROOM, ct: 'AAAA' }));
    await waitUntil(() => joined.length > 0, 'the device to join');

    phone.close();
    await waitUntil(() => left.length > 0, 'the device to leave');
    expect(joined[0]).toMatchObject({ room: ROOM, device: DEVICE });
    expect(left[0]).toMatchObject({ room: ROOM, device: DEVICE });
    client.close();
  });

  it('notices a connection that stopped answering', async () => {
    // A relay that answers the handshake and the greeting, and then goes
    // silent: the connection is half open. There is no error and no close
    // event coming, so only the heartbeat can notice.
    const silent = new WebSocketServer({ port: 0, autoPong: false });
    const port = (silent.address() as AddressInfo).port;
    silent.on('connection', (socket) => {
      socket.send(encodeRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION }));
      // No pong: the server is told not to answer pings.
    });
    const { client, welcomes, closes } = makeClient({
      url: `ws://127.0.0.1:${port}/ws/v1/host?machine=${MACHINE}`,
      heartbeatIntervalMs: 50,
      heartbeatTimeoutMs: 50,
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await waitUntil(() => closes.length > 0, 'the dead connection to be noticed');
    expect(closes[0].reason).toBe('closed');
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });

  it('keeps a healthy connection alive', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { client, welcomes, closes } = makeClient({
      url: relay.hostUrl(MACHINE),
      heartbeatIntervalMs: 30,
      heartbeatTimeoutMs: 200,
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(closes).toEqual([]);
    client.close();
  });

  it('discards a binary frame — the protocol has none', async () => {
    const server = new WebSocketServer({ port: 0 });
    const port = (server.address() as AddressInfo).port;
    server.on('connection', (socket) => {
      socket.send(encodeRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION }));
      // The same envelope, but as a binary frame. Decoding it as UTF-8 would
      // turn a protocol mistake into a frame the host believes it read.
      socket.send(Buffer.from(encodeRelayEnvelope({ op: 'welcome', rev: 0 })));
    });
    const { client, welcomes, closes, frames } = makeClient({
      url: `ws://127.0.0.1:${port}/ws/v1/host?machine=${MACHINE}`,
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(welcomes).toEqual([RELAY_REVISION]);
    expect(frames).toEqual([]);
    expect(closes).toEqual([]);
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('ignores an op a host must never receive', async () => {
    // `rooms` is what the relay sends to a *device*, never to a host. A
    // stranger who speaks the envelope could send it, so the client has to
    // drop it rather than act on it.
    const server = new WebSocketServer({ port: 0 });
    const port = (server.address() as AddressInfo).port;
    server.on('connection', (socket) => {
      socket.send(encodeRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION }));
      socket.send(encodeRelayEnvelope({ op: 'rooms', rooms: [ROOM] }));
    });
    const { client, welcomes, closes, frames, joined, left } = makeClient({
      url: `ws://127.0.0.1:${port}/ws/v1/host?machine=${MACHINE}`,
    });
    client.connect();
    await waitUntil(() => welcomes.length > 0, 'the greeting');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(frames).toEqual([]);
    expect(joined).toEqual([]);
    expect(left).toEqual([]);
    expect(closes).toEqual([]);
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
