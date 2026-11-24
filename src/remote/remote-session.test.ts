/**
 * Tests for the Remote Session — the window's ownership of its connection.
 *
 * The policy is what these check: which failures are worth retrying, which
 * are not, and what happens to the room id when the connection comes back.
 * They run against the in-process mock relay, so the real envelope and the
 * real rules are in play.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';

vi.mock('vscode', async () => import('../__mocks__/vscode'));
import { MockRelay } from './mock-relay';
import {
  RemoteSession,
  backoffDelay,
  type RemoteFatalReason,
  type RemoteSessionState,
} from './remote-session';
import type { RelayClient, RelayClientEvents, RelayClientOptions } from './relay-client';
import { RelayClient as RealRelayClient } from './relay-client';
import { encodeRelayEnvelope, RELAY_REVISION } from '../shared/remote-envelope';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';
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
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A client that does nothing until the test tells it to. */
class FakeClient {
  public readonly events: RelayClientEvents;
  public connected = false;
  public closed = false;

  constructor(options: RelayClientOptions) {
    this.events = options.events ?? {};
  }

  public connect(): void {
    this.connected = true;
  }

  public close(): void {
    this.closed = true;
  }

  public get isOpen(): boolean {
    return this.connected && !this.closed;
  }
}

/** A session that records what it reports. */
function makeSession(
  overrides: Partial<ConstructorParameters<typeof RemoteSession>[0]> = {},
): {
  session: RemoteSession;
  states: RemoteSessionState[];
  fatals: RemoteFatalReason[];
} {
  const states: RemoteSessionState[] = [];
  const fatals: RemoteFatalReason[] = [];
  const { events: overrideEvents, ...rest } = overrides;
  const session = new RemoteSession({
    machineId: MACHINE,
    relayUrl: '',
    token: TOKEN,
    roomId: ROOM,
    backoffBaseMs: 20,
    backoffCapMs: 60,
    random: () => 0.5,
    welcomeTimeoutMs: 500,
    ...rest,
    events: {
      onStateChange: (state) => states.push(state),
      onFatal: (reason) => fatals.push(reason),
      ...(overrideEvents ?? {}),
    },
  });
  return { session, states, fatals };
}

describe('RemoteSession — starting', () => {
  it('connects and reports itself online', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the session to come online');
    expect(session.state).toBe('online');
    expect(session.running).toBe(true);
    session.dispose();
  });

  it('opens the room at the relay', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the session to come online');
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
    expect(relay?.hostOps[0]).toMatchObject({ op: 'open', machine: MACHINE, room: ROOM });
    session.dispose();
  });

  it('refuses to start without a relay', async () => {
    const { session, states, fatals } = makeSession({ relayUrl: '' });
    session.start();
    expect(fatals).toEqual(['no-relay-url']);
    expect(states).toContain('error');
    session.dispose();
  });
});

describe('RemoteSession — failures that are not retried', () => {
  it('stops on a wrong token, and says so', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states, fatals } = makeSession({
      relayUrl: relay.httpBaseUrl,
      token: 'the-wrong-token',
    });
    session.start();
    await waitUntil(() => fatals.length > 0, 'the refusal');
    expect(fatals).toEqual(['unauthorized']);
    expect(states).toContain('error');
    session.dispose();
  });

  it('stops on a relay that is too old, and says so', async () => {
    // A relay that greets with a revision older than the one this extension
    // needs — it speaks `v1`, but not the `v1` this extension speaks.
    scriptedServer = new WebSocketServer({ port: 0 });
    const port = (scriptedServer.address() as AddressInfo).port;
    scriptedServer.on('connection', (socket) => {
      socket.send(encodeRelayEnvelope({ op: 'welcome', rev: 0 }));
    });
    const { session, fatals } = makeSession({
      relayUrl: `http://127.0.0.1:${port}`,
    });
    session.start();
    await waitUntil(() => fatals.length > 0, 'the refusal');
    expect(fatals).toEqual(['old-relay']);
    session.dispose();
  });

  it('does not reconnect after a failure that retrying cannot fix', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, fatals } = makeSession({
      relayUrl: relay.httpBaseUrl,
      token: 'the-wrong-token',
    });
    session.start();
    await waitUntil(() => fatals.length > 0, 'the refusal');
    const attempts = relay?.stats.hostsRefused ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(relay?.stats.hostsRefused).toBe(attempts);
    session.dispose();
  });
});

describe('RemoteSession — reconnecting', () => {
  it('keeps the room id across a reconnect', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the first connection');
    const roomBefore = session.roomId;

    // Another connection of the same machine opens the same room — the
    // window coming back while the relay still holds the old connection.
    // The relay hands the room over and closes the older connection.
    const other = new WebSocket(relay!.hostUrl(MACHINE), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await new Promise<void>((resolve, reject) => {
      other.on('open', () => resolve());
      other.on('error', reject);
    });
    other.send(encodeRelayEnvelope({ op: 'open', machine: MACHINE, room: ROOM }));

    await waitUntil(() => states.filter((s) => s === 'online').length >= 2, 'the reconnect');
    expect(session.roomId).toBe(roomBefore);
    const opens = relay?.hostOps.filter((op) => op.op === 'open') ?? [];
    expect(opens.length).toBeGreaterThanOrEqual(2);
    expect(opens.every((op) => op.room === roomBefore)).toBe(true);
    other.close();
    session.dispose();
  });

  it('announces the device list on every connection', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({
      relayUrl: relay.httpBaseUrl,
      devices: () => ['device-a'],
    });
    session.start();
    await waitUntil(() => states.includes('online'), 'the first connection');
    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 1,
      'the announcement',
    );
    expect(relay?.hostOps.find((op) => op.op === 'devices')?.devices).toEqual(['device-a']);

    // Another connection of the same machine opens the same room — the
    // window coming back. The list must be announced again: the relay admits
    // phones only while a window that has announced **on its current
    // connection** is connected.
    const other = new WebSocket(relay!.hostUrl(MACHINE), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await new Promise<void>((resolve, reject) => {
      other.on('open', () => resolve());
      other.on('error', reject);
    });
    other.send(encodeRelayEnvelope({ op: 'open', machine: MACHINE, room: ROOM }));

    await waitUntil(
      () => (relay?.hostOps.filter((op) => op.op === 'devices').length ?? 0) >= 2,
      'the second announcement',
    );
    const announcements = relay?.hostOps.filter((op) => op.op === 'devices') ?? [];
    expect(announcements.length).toBeGreaterThanOrEqual(2);
    expect(announcements.every((op) => op.devices?.includes('device-a'))).toBe(true);
    other.close();
    session.dispose();
  });
});

describe('RemoteSession — pairing channels', () => {
  it('does not announce a pairing channel again on the next connection', async () => {
    // The relay forgets a window's pairing channels with the connection that
    // announced them, and tells a phone looking for one that the code is
    // gone. Announcing it again would show the user a code the phone was
    // told is dead — the pairing ends its attempts instead.
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the first connection');
    expect(session.openPairingChannel('pair-1')).toBe(true);
    await waitUntil(() => relay?.hasPair(MACHINE, 'pair-1') === true, 'the channel');

    // The window comes back on a new connection.
    const other = new WebSocket(relay!.hostUrl(MACHINE), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await new Promise<void>((resolve, reject) => {
      other.on('open', () => resolve());
      other.on('error', reject);
    });
    other.send(encodeRelayEnvelope({ op: 'open', machine: MACHINE, room: ROOM }));
    await waitUntil(() => states.filter((s) => s === 'online').length >= 2, 'the reconnect');

    // The relay forgot the channel, and the window did not announce it again.
    expect(relay?.hasPair(MACHINE, 'pair-1')).toBe(false);
    expect(relay?.hostOps.filter((op) => op.op === 'pairOpen')).toHaveLength(1);
    other.close();
    session.dispose();
  });
});

describe('RemoteSession — stopping', () => {
  it('closes the room at the relay', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the connection');
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
    session.stop();
    await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === false, 'the room to close');
    expect(session.state).toBe('off');
    expect(session.running).toBe(false);
  });

  it('does not reconnect after a stop', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the connection');
    session.stop();
    const attempts = relay?.stats.hostsAccepted ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(relay?.stats.hostsAccepted).toBe(attempts);
    expect(states.filter((s) => s === 'online').length).toBe(1);
  });
});

describe('RemoteSession — stale callbacks', () => {
  it('ignores a greeting that arrives after the session was stopped', () => {
    const clients: FakeClient[] = [];
    const { session } = makeSession({
      relayUrl: 'https://relay.example.com',
      clientFactory: (options) => {
        const client = new FakeClient(options);
        clients.push(client);
        return client as unknown as RelayClient;
      },
    });
    session.start();
    expect(session.state).toBe('connecting');
    session.stop();
    clients[0].events.onWelcome?.(RELAY_REVISION);
    expect(session.state).toBe('off');
  });

  it('ignores a greeting from a client that is no longer the current one', () => {
    const clients: FakeClient[] = [];
    const { session } = makeSession({
      relayUrl: 'https://relay.example.com',
      clientFactory: (options) => {
        const client = new FakeClient(options);
        clients.push(client);
        return client as unknown as RelayClient;
      },
    });
    session.start();
    const stale = clients[0];
    session.stop();
    session.start();
    const current = clients[1];

    stale.events.onWelcome?.(RELAY_REVISION);
    expect(session.state).toBe('connecting');

    current.events.onWelcome?.(RELAY_REVISION);
    expect(session.state).toBe('online');
  });

  it('ignores a frame that arrives after the session failed', () => {
    const clients: FakeClient[] = [];
    const frames: string[] = [];
    const { session, fatals } = makeSession({
      relayUrl: 'https://relay.example.com',
      clientFactory: (options) => {
        const client = new FakeClient(options);
        clients.push(client);
        return client as unknown as RelayClient;
      },
      events: {
        onFrame: (_room, _device, ct) => frames.push(ct),
      },
    });
    session.start();
    clients[0].events.onWelcome?.(0); // a relay that is too old
    expect(fatals).toEqual(['old-relay']);
    clients[0].events.onFrame?.(ROOM, 'device-1', 'AAAA');
    expect(frames).toEqual([]);
  });
});

describe('RemoteSession — a client that cannot even start', () => {
  it('retries when the socket cannot be opened', async () => {
    let attempts = 0;
    const { session, states } = makeSession({
      relayUrl: 'https://relay.example.com',
      backoffBaseMs: 10,
      backoffCapMs: 20,
      clientFactory: (options) => {
        attempts += 1;
        const client = new FakeClient(options);
        client.connect = () => {
          throw new Error('the socket could not be opened');
        };
        return client as unknown as RelayClient;
      },
    });
    session.start();
    // The failure is transient, so it is retried — and the session is never
    // left "connecting" with nothing behind it.
    await waitUntil(() => attempts >= 2, 'the retry');
    expect(states).toContain('connecting');
    session.dispose();
  });
  it('reconnects when the connection dies silently', async () => {
    // A relay that answers the handshake and the greeting, and then goes
    // silent. The connection is half open: no error, no close event — only
    // the heartbeat notices, and the session reconnects with the same room.
    const silent = new WebSocketServer({ port: 0, autoPong: false });
    const port = (silent.address() as AddressInfo).port;
    silent.on('connection', (socket) => {
      socket.send(encodeRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION }));
    });
    const clients: RelayClient[] = [];
    const { session, states } = makeSession({
      relayUrl: `http://127.0.0.1:${port}`,
      heartbeatIntervalMs: 50,
      heartbeatTimeoutMs: 50,
      clientFactory: (options) => {
        const client = new RealRelayClient(options);
        clients.push(client);
        return client;
      },
    });
    session.start();
    await waitUntil(() => states.includes('online'), 'the first connection');
    await waitUntil(() => clients.length >= 2, 'the reconnect');
    expect(session.roomId).toBe(ROOM);
    session.dispose();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
  });
});


describe('RemoteSession — whenOnline', () => {
  it('resolves at once when the session is already online', async () => {
    relay = await MockRelay.start({ token: TOKEN });
    const { session, states } = makeSession({ relayUrl: relay.httpBaseUrl });
    session.start();
    await waitUntil(() => states.includes('online'), 'the session to come online');
    expect(await session.whenOnline(1000)).toBe(true);
    session.dispose();
  });

  it('gives up when the session does not come online', async () => {
    // There is no relay at that address: the session keeps trying, and the
    // wait ends rather than hanging.
    const { session, states } = makeSession({ relayUrl: 'https://relay.example.com' });
    session.start();
    expect(states).toContain('connecting');
    const started = Date.now();
    expect(await session.whenOnline(200)).toBe(false);
    // The wait lasted as long as it was asked to, and not for ever.
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    session.dispose();
  });

  it('resolves at once when the session is already off', async () => {
    const { session } = makeSession({ relayUrl: 'https://relay.example.com' });
    session.stop();
    // The session is over: waiting would leave the caller hanging for no
    // reason.
    expect(await session.whenOnline(5000)).toBe(false);
    session.dispose();
  });

  it('resolves at once when the session has failed', async () => {
    // The relay refuses the token: the session gives up, and a caller
    // waiting for it is released at once.
    relay = await MockRelay.start({ token: 'the-right-token' });
    const { session, states } = makeSession({
      relayUrl: relay.httpBaseUrl,
      token: 'the-wrong-token',
    });
    session.start();
    const waiting = session.whenOnline(5000);
    await waitUntil(() => states.includes('error'), 'the session to fail');
    expect(await waiting).toBe(false);
    // And a call made after the failure is answered at once.
    expect(await session.whenOnline(5000)).toBe(false);
    session.dispose();
  });
});

describe('backoffDelay', () => {
  it('grows with the attempt', () => {
    const first = backoffDelay(0, 1000, 60_000, () => 0.5);
    const second = backoffDelay(1, 1000, 60_000, () => 0.5);
    const third = backoffDelay(2, 1000, 60_000, () => 0.5);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  it('never grows past the cap', () => {
    expect(backoffDelay(20, 1000, 60_000, () => 1)).toBeLessThanOrEqual(60_000);
  });

  it('jitters, so many windows do not reconnect in lockstep', () => {
    const low = backoffDelay(3, 1000, 60_000, () => 0);
    const high = backoffDelay(3, 1000, 60_000, () => 1);
    expect(low).toBeLessThan(high);
    expect(low).toBeGreaterThan(0);
  });

  it('is never zero — a zero delay would be a busy loop', () => {
    expect(backoffDelay(0, 0, 0, () => 0)).toBeGreaterThan(0);
  });
});
