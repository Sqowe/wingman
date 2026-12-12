/**
 * The phone's sessions, played by the phone's own code against the real host.
 *
 * `remote-device-client` of `@sqowe/remote-protocol` is what the phone page
 * runs; here it runs in Node, over the mock relay, against the real session,
 * the real hub, the real device store and the real UI provider reading a real
 * build. What is proved: the phone reaches every window, greets them one
 * after another, takes the UI once and checks it, opens a room and is given
 * it, speaks to the host, and is told every ending the user has to know
 * about.
 */

import { webcrypto } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay, testPhoneSockets, type TestPhoneSockets } from '@sqowe/remote-protocol/testing';
import {
  RemoteSession,
  DeviceStore,
  RemoteUiBundleProvider,
  type DeviceSecrets,
  type RemoteUiProvider,
} from '@sqowe/remote-protocol/host';
import { ViewHub, type RemoteHostBridge } from './view-hub';
import {
  base64Decode,
  importDeviceKey,
  randomBytes,
  DeviceClient,
  unpackUiBundle,
  type RemoteCrypto,
  type DeviceClientOptions,
  type DeviceClientState,
  type RoomInfo,
  type RemoteUiFiles,
} from '@sqowe/remote-protocol';
import type { HostMessage } from '../shared/messages';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';

let relay: MockRelay | undefined;
const windows: Array<{ session: RemoteSession; hub: ViewHub }> = [];
const clients: DeviceClient[] = [];
let sockets: TestPhoneSockets | undefined;
let buildDir: string | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop();
  sockets?.closeAll();
  sockets = undefined;
  for (const window of windows.splice(0)) {
    window.hub.dispose();
    window.session.dispose();
  }
  await relay?.stop();
  relay = undefined;
  if (buildDir) await rm(buildDir, { recursive: true, force: true });
  buildDir = undefined;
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

/** The phone page's UI, as the remote build writes it. */
const FILES: RemoteUiFiles = {
  js: 'console.log("the phone page");',
  css: 'body { color: black; }',
};

/** A real UI provider over a real build in a temporary directory. */
async function realUi(): Promise<RemoteUiProvider> {
  buildDir ??= await mkdtemp(path.join(tmpdir(), 'wingman-remote-'));
  await writeFile(path.join(buildDir, 'main.js'), FILES.js, 'utf8');
  await writeFile(path.join(buildDir, 'main.css'), FILES.css, 'utf8');
  return new RemoteUiBundleProvider({ dir: buildDir, version: '0.4.7', crypto });
}

interface Machine {
  store: DeviceStore;
  deviceId: string;
  deviceKey: Uint8Array;
  /** What the host was told by the phone. */
  received: Array<{ deviceId: string; raw: unknown }>;
}

/** The computer: a relay, a device store with one phone in it. */
async function startMachine(): Promise<Machine> {
  relay = await MockRelay.start({ token: TOKEN });
  const store = new DeviceStore(makeSecrets());
  const device = await store.add({ name: 'a phone', pairedAt: Date.now() });
  return { store, deviceId: device.id, deviceKey: base64Decode(device.key), received: [] };
}

/** One window of the computer: a session at the relay, with a hub on it. */
async function openWindow(
  machine: Machine,
  room: string,
  options: { name?: string; ui?: RemoteUiProvider; bridge?: Partial<RemoteHostBridge> } = {},
): Promise<{ session: RemoteSession; hub: ViewHub }> {
  let hubRef: ViewHub | undefined;
  const session = new RemoteSession({
    machineId: MACHINE,
    relayUrl: relay!.httpBaseUrl,
    token: TOKEN,
    roomId: room,
    devices: () => machine.store.cachedIds(),
    backoffBaseMs: 20,
    backoffCapMs: 60,
    random: () => 0.5,
    events: {
      onFrame: (_room, deviceId, ct) => {
        if (deviceId) void hubRef?.onFrame(deviceId, ct);
      },
      onDeviceLeft: (_room, deviceId) => hubRef?.disconnect(deviceId),
    },
  });
  const hub = new ViewHub({
    crypto,
    room,
    roomName: options.name ?? `folder of ${room}`,
    version: '0.4.7',
    devices: machine.store,
    send: (deviceId, ct) => session.sendFrame(deviceId, ct),
    ui: options.ui ?? (await realUi()),
    bridge: {
      catchupStatus: () => [],
      catchupMessages: async () => [],
      catchupDialogs: () => [],
      handleRemoteClientMessage: (deviceId, raw) => machine.received.push({ deviceId, raw }),
      setPhoneChannel: () => undefined,
      ...options.bridge,
    },
  });
  hubRef = hub;
  session.start();
  await waitUntil(() => relay?.hasRoom(MACHINE, room) === true, `the room ${room}`);
  const window = { session, hub };
  windows.push(window);
  return window;
}

/** What the phone saw. */
interface PhoneLog {
  states: DeviceClientState[];
  rooms: RoomInfo[];
  /** Every state each room went through, in order — `room-1: ready`, `room-1: failed`, … */
  history: string[];
  host: Array<{ room: string; message: Record<string, unknown> }>;
  /** The UIs the phone kept, by hash. */
  kept: Map<string, Uint8Array>;
  /** How many bundles arrived. */
  bundles: number;
}

/** The phone: its real client, with a page's storage played by maps. */
async function startPhone(
  machine: Machine,
  options: Partial<DeviceClientOptions> & { cache?: Map<string, Uint8Array> } = {},
): Promise<{ client: DeviceClient; log: PhoneLog }> {
  sockets ??= testPhoneSockets();
  const log: PhoneLog = {
    states: [],
    rooms: [],
    history: [],
    host: [],
    kept: options.cache ?? new Map(),
    bundles: 0,
  };
  /** Each room's state as last reported — so that a state is recorded once. */
  const lastState = new Map<string, RoomInfo['state']>();
  const client = new DeviceClient({
    crypto,
    connect: sockets.connect,
    relayBase: relay!.baseUrl,
    machine: MACHINE,
    deviceId: machine.deviceId,
    // The phone holds its key as a key object it cannot read back.
    deviceKey: await importDeviceKey(crypto, machine.deviceKey),
    loaderVersion: '1',
    cachedUi: async () => [...log.kept.keys()].pop(),
    keepBundle: async (bundle, expected) => {
      log.bundles += 1;
      const result = await unpackUiBundle(crypto, bundle, expected, async (bytes, max) =>
        new Uint8Array(gunzipSync(bytes, { maxOutputLength: max })),
      );
      if (!result.ok) return false;
      log.kept.set(expected.uiHash, result.bytes);
      return true;
    },
    visible: true,
    backoffBaseMs: 20,
    backoffCapMs: 60,
    offlineBaseMs: 20,
    offlineCapMs: 60,
    roomRetryMs: 50,
    random: () => 0.5,
    ...options,
    events: {
      onState: (state) => log.states.push(state),
      onRooms: (rooms) => {
        log.rooms = rooms.slice();
        // The order a room's states came in: a room that was told something
        // and came back shows `failed` between its two `ready`s.
        for (const info of rooms) {
          if (lastState.get(info.room) === info.state) continue;
          lastState.set(info.room, info.state);
          log.history.push(`${info.room}: ${info.state}`);
        }
      },
      onHostMessages: (room, messages) => {
        for (const message of messages) log.host.push({ room, message });
      },
      ...options.events,
    },
  });
  clients.push(client);
  client.start();
  return { client, log };
}

function room(log: PhoneLog, id: string): RoomInfo | undefined {
  return log.rooms.find((info) => info.room === id);
}

describe("the phone's sessions", () => {
  it('greets the window, keeps its UI after checking it, and lists it by name', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1', { name: 'wingman' });

    const { log } = await startPhone(machine);

    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');
    expect(room(log, 'room-1')?.name).toBe('wingman');
    expect(room(log, 'room-1')?.uiVersion).toBe('0.4.7');
    // The UI the phone kept is the build, byte for byte.
    const kept = log.kept.get(room(log, 'room-1')?.uiHash ?? '');
    expect(kept && JSON.parse(new TextDecoder().decode(kept))).toEqual(FILES);
  });

  it('does not take the UI again when it has it', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');
    const first = await startPhone(machine);
    await waitUntil(() => room(first.log, 'room-1')?.state === 'ready', 'the first greeting');
    first.client.stop();

    const second = await startPhone(machine, { cache: first.log.kept });

    await waitUntil(() => room(second.log, 'room-1')?.state === 'ready', 'the second greeting');
    expect(second.log.bundles).toBe(0);
  });

  it('greets two windows one after another, and takes the UI once', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');
    await openWindow(machine, 'room-2');

    const { log } = await startPhone(machine);

    await waitUntil(
      () => room(log, 'room-1')?.state === 'ready' && room(log, 'room-2')?.state === 'ready',
      'both rooms',
    );
    expect(log.bundles).toBe(1);
  });

  it('asks for a room and is given it — the transcript included', async () => {
    const machine = await startMachine();
    const status: HostMessage = { type: 'agentStatus', running: true };
    await openWindow(machine, 'room-1', {
      bridge: {
        catchupStatus: () => [status],
        catchupMessages: async () => [{ role: 'user', content: 'hello there', timestamp: 1 }],
      },
    });
    const { client, log } = await startPhone(machine);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');
    // Nothing of the room comes before the phone asks for it (§6.3).
    expect(log.host).toHaveLength(0);

    client.openRoom('room-1');

    await waitUntil(
      () => log.host.some((entry) => entry.message['type'] === 'sessionMessages'),
      'the transcript',
    );
    const types = log.host.map((entry) => entry.message['type']);
    expect(types).toContain('agentStatus');
    const transcript = log.host.find((entry) => entry.message['type'] === 'sessionMessages');
    expect(transcript?.room).toBe('room-1');
    expect(transcript?.message['messages']).toEqual([
      { role: 'user', content: 'hello there', timestamp: 1 },
    ]);
  });

  it('joins a transcript that came in parts', async () => {
    const machine = await startMachine();
    // Larger than one part (512 KiB) as a whole, in characters that are three
    // bytes each — and every message under the phone's cut, so that what
    // arrives is what was sent.
    const transcript = Array.from({ length: 80 }, (_, index) => ({
      role: 'user',
      content: `${index}:${'文'.repeat(10_000)}`,
      timestamp: index,
    }));
    await openWindow(machine, 'room-1', {
      bridge: {
        catchupMessages: async () => transcript,
      },
    });
    const { client, log } = await startPhone(machine);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    client.openRoom('room-1');

    await waitUntil(
      () => log.host.some((entry) => entry.message['type'] === 'sessionMessages'),
      'the transcript',
      10_000,
    );
    const arrived = log.host.find((entry) => entry.message['type'] === 'sessionMessages');
    expect(arrived?.message['messages']).toEqual(transcript);
  });

  it("hands the UI's messages to the host", async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');
    const { client, log } = await startPhone(machine);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');
    client.openRoom('room-1');

    expect(await client.sendClient('room-1', { type: 'sendPrompt', text: 'go on' })).toBe(true);

    await waitUntil(() => machine.received.length > 0, 'the prompt');
    expect(machine.received[0]).toEqual({
      deviceId: machine.deviceId,
      raw: { type: 'sendPrompt', text: 'go on' },
    });
  });

  it('asks for the room it opened as soon as the room is ready', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');
    const { client, log } = await startPhone(machine);
    await waitUntil(() => log.rooms.length > 0, 'the room to be listed');

    // The page opens the room at once — the greeting has not been answered.
    client.openRoom('room-1');

    await waitUntil(
      () => log.host.some((entry) => entry.message['type'] === 'sessionMessages'),
      'the transcript',
    );
  });

  it('asks for the open room again when its window comes back', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1', {
      bridge: { catchupMessages: async () => [{ role: 'user', content: 'one', timestamp: 1 }] },
    });
    const { client, log } = await startPhone(machine);
    client.openRoom('room-1');
    await waitUntil(() => log.host.length > 0, 'the first transcript');

    // The window goes and comes back: for the host the phone is a new
    // connection, and the room is held back until the phone asks again.
    window.hub.dispose();
    window.session.dispose();
    await waitUntil(() => log.rooms.length === 0, 'the room to go');
    log.host = [];
    await openWindow(machine, 'room-1', {
      bridge: { catchupMessages: async () => [{ role: 'user', content: 'two', timestamp: 2 }] },
    });

    await waitUntil(
      () => log.host.some((entry) => entry.message['type'] === 'sessionMessages'),
      'the transcript again',
      10_000,
    );
    const transcript = log.host.find((entry) => entry.message['type'] === 'sessionMessages');
    expect(transcript?.message['messages']).toEqual([{ role: 'user', content: 'two', timestamp: 2 }]);
  });

  it('is not sent a room it has left', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const { client, log } = await startPhone(machine);
    client.openRoom('room-1');
    await waitUntil(() => log.host.length > 0, 'the room');

    client.openRoom(undefined);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room greeted again');
    log.host = [];
    window.hub.post({ type: 'uiTitle', title: 'busy' });
    await new Promise((resolve) => setTimeout(resolve, 150));

    // The room's own traffic does not reach a phone that only lists it.
    expect(log.host).toHaveLength(0);
  });

  it('stops for good when the phone is revoked', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const { log } = await startPhone(machine);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    await window.hub.revoke(machine.deviceId);

    await waitUntil(() => log.states.some((state) => state.kind === 'unpaired'), 'the notice');
    expect(log.states[log.states.length - 1]).toEqual({ kind: 'unpaired', reason: 'revoked' });
  });

  it('stops for good when the relay says the phone is not paired', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');

    const { log } = await startPhone(machine, { deviceId: 'a-phone-nobody-paired' });

    await waitUntil(() => log.states.some((state) => state.kind === 'unpaired'), 'the refusal');
    expect(log.states[log.states.length - 1]).toEqual({ kind: 'unpaired', reason: 'not-paired' });
  });

  it('waits while the computer is offline, and comes back with it', async () => {
    const machine = await startMachine();

    const { log } = await startPhone(machine);

    await waitUntil(() => log.states.some((state) => state.kind === 'offline'), 'offline');
    await openWindow(machine, 'room-1');
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room', 10_000);
  });

  it('greets a window again when it comes back', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const { log } = await startPhone(machine);
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    // The window goes away; the relay takes the phones offline with it.
    window.hub.dispose();
    window.session.dispose();
    await waitUntil(() => log.rooms.length === 0, 'the room to go');
    await openWindow(machine, 'room-1');

    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room again', 10_000);
  });

  it('says so when a window cannot prove it is the computer', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');

    // A key that is not the one the computer holds for this phone.
    const { log } = await startPhone(machine, {
      deviceKey: await importDeviceKey(crypto, randomBytes(crypto, 32)),
    });

    await waitUntil(() => room(log, 'room-1')?.state === 'failed', 'the failure');
    expect(room(log, 'room-1')?.problem?.code).toBe('not-the-host');
  });

  it('is told to update the relay when its loader is too old', async () => {
    const machine = await startMachine();
    await openWindow(machine, 'room-1');

    const { log } = await startPhone(machine, { loaderVersion: '0' });

    await waitUntil(() => room(log, 'room-1')?.state === 'failed', 'the notice');
    expect(room(log, 'room-1')?.problem?.code).toBe('update-relay');
  });

  it('does not keep a UI that does not match its hash', async () => {
    const machine = await startMachine();
    const real = await realUi();
    // A host gone wrong: the hash it names is not the one of what it sends.
    await openWindow(machine, 'room-1', {
      ui: {
        getBundle: async () => {
          const bundle = await real.getBundle();
          return bundle && { ...bundle, hash: 'b'.repeat(64) };
        },
      },
    });

    const { log } = await startPhone(machine);

    await waitUntil(() => room(log, 'room-1')?.state === 'failed', 'the refusal');
    expect(room(log, 'room-1')?.problem?.code).toBe('broken');
    expect(log.kept.size).toBe(0);
  });
});

/**
 * A session the computer closes.
 *
 * The phone's connection to the relay stays, so nothing else tells it that
 * the session is over: its next frame would reach a host that has forgotten
 * the key and be dropped without an answer. The kit's session therefore
 * sends a sealed `sessionClosed` when it closes a session it can still seal
 * to — and only to a loader that reads it (version 3 and later), because an
 * older loader hands an inner message it does not know to the app's UI.
 */
describe('a session the computer closes', () => {
  it('is told to the phone, which greets the room again and is ready', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const others: Array<Record<string, unknown>> = [];
    const { client, log } = await startPhone(machine, {
      loaderVersion: '3',
      roomRetryCapMs: 100,
      events: { onOther: (_room, message) => others.push(message) },
    });
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    // The computer closes this phone's session — the room, the hub and the
    // phone's own connection to the relay all stay.
    window.hub.disconnect(machine.deviceId, 'the phone could not keep up');

    await waitUntil(
      () =>
        window.hub.sessionCount === 1 &&
        room(log, 'room-1')?.state === 'ready' &&
        log.history.filter((state) => state === 'room-1: ready').length === 2,
      'the room to be ready again',
    );
    // It was told in between: the room failed, and came back.
    expect(log.history).toContain('room-1: failed');
    expect(log.history.indexOf('room-1: failed')).toBeGreaterThan(
      log.history.indexOf('room-1: ready'),
    );
    expect(log.history.lastIndexOf('room-1: ready')).toBeGreaterThan(
      log.history.indexOf('room-1: failed'),
    );
    // The notice is the loader's own business — the page's UI is not told.
    expect(others).toEqual([]);

    // And the new session carries what the phone sends.
    expect(await client.sendClient('room-1', { type: 'sendPrompt', text: 'go on' })).toBe(true);
    await waitUntil(() => machine.received.length > 0, 'the prompt');
    expect(machine.received[0]).toEqual({
      deviceId: machine.deviceId,
      raw: { type: 'sendPrompt', text: 'go on' },
    });
  });

  it('is not told to an older loader, which is not broken by it', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const others: Array<Record<string, unknown>> = [];
    const { log } = await startPhone(machine, {
      loaderVersion: '2',
      events: { onOther: (_room, message) => others.push(message) },
    });
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    window.hub.disconnect(machine.deviceId, 'the phone could not keep up');
    // Nothing is sent: give the relay and both ends time to deliver, so that
    // a notice that should not exist would have arrived.
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(room(log, 'room-1')?.state).toBe('ready');
    expect(others).toEqual([]);
    // The host has forgotten the phone, as it does today.
    expect(window.hub.sessionCount).toBe(0);
    // And the phone's connection to the relay is still up.
    expect(relay?.connectedDevices(MACHINE)).toContain(machine.deviceId);
  });

  it('does not keep a revoked phone from being told it is revoked', async () => {
    const machine = await startMachine();
    const window = await openWindow(machine, 'room-1');
    const { log } = await startPhone(machine, { loaderVersion: '3' });
    await waitUntil(() => room(log, 'room-1')?.state === 'ready', 'the room');

    await window.hub.revoke(machine.deviceId);

    // The closing notice follows the revocation's own: it must not turn a
    // phone that is on its way out into one that greets the room again.
    await waitUntil(() => log.states.some((state) => state.kind === 'unpaired'), 'the notice');
    expect(log.states[log.states.length - 1]).toEqual({ kind: 'unpaired', reason: 'revoked' });
  });
});
