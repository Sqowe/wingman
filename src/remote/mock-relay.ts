/**
 * An in-process stand-in for the `wingman-relay` relay.
 *
 * The real relay lives in its own repository, because every user deploys
 * their own and nobody should have to trust a shared one. This module is the
 * test double the extension's own tests run against: a real WebSocket server
 * on an ephemeral port, speaking the real envelope, with the real routing
 * rules — so the host's connection, handshake, framing and reconnection code
 * is exercised over an actual socket rather than against a hand-written
 * object.
 *
 * ## It is a test double, not a second implementation
 *
 * The routing rules here are deliberately only as complete as the host needs
 * them to be tested against:
 *
 * - the host connection must present the relay token;
 * - the relay forwards frames between a host and a device, and between the
 *   two ends of a pairing channel;
 * - a device whose id the host has not announced is refused;
 * - the machine's online rooms are reported to its devices;
 * - a frame beyond the size cap is refused.
 *
 * Anything the *relay* needs for its own sake — rate limiting, the Durable
 * Object hibernation bookkeeping, the static loader — lives in the relay
 * repository and is not duplicated here.
 *
 * ## The rules it does enforce
 *
 * A relay is a security boundary, so the mock enforces the same rules the
 * real relay does (revision {@link RELAY_REVISION} of the `v1` contract), or
 * the host's code would be tested against a weaker relay than it will meet —
 * or a stricter one, which hides the cases the host must handle:
 *
 * - a host is greeted with `welcome` and the relay's revision, first thing;
 * - a host is **bound to one machine** — by the `?machine=` query of its
 *   upgrade, which the extension always sends, or else by its first `open` —
 *   and every machine-scoped operation it sends applies to that machine
 *   alone. Room and pairing ids are only unique *within* a machine, so
 *   without the binding one host's `close` would close every machine's room
 *   with that id;
 * - every room and pairing channel has an **owner**, and only the window
 *   that opened it may send on it or close it;
 * - a newer connection of the machine that opens a room an older one holds
 *   **takes it over** — that is the window reconnecting — and the older one
 *   is closed once it holds no room;
 * - a device or pairing session that reconnects **replaces** the older
 *   connection, and the older one is closed rather than left able to send;
 * - the machine admits phones only while a **connected window has announced**
 *   the device list; a pairing channel is open only while its window is
 *   connected;
 * - a phone that may not connect is **accepted and closed at once with a
 *   close code** — `4503` machine offline, `4403` not paired, `4404` unknown
 *   pairing channel — because a browser cannot read the HTTP status of a
 *   refused upgrade; the same codes close a connected phone when the same
 *   thing becomes true of it;
 * - a device's connection carries room traffic only;
 * - when a host goes away, its pairing sessions go with it.
 *
 * The contract itself is `docs/protocol.md` in the relay repository.
 *
 * ## What it deliberately does not do
 *
 * It stores nothing. It learns machine, room and device ids, and the size and
 * timing of the traffic — exactly what the real relay learns, and nothing
 * more, because everything else travels encrypted inside the envelope.
 *
 * See `docs/design/remote-control.md` §5.1 and §11.
 */

import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import * as http from 'node:http';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_DEVICE_PATH,
  RELAY_HOST_PATH,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_MAX_PAIRS,
  RELAY_MAX_ROOMS,
  RELAY_PAIR_PATH,
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '../shared/remote-envelope';

/** How a phone is refused: the close code and the reason it reads. */
interface Refusal {
  code: number;
  reason: string;
}

/** The refusals, worded exactly as the relay words them. */
const MACHINE_OFFLINE: Refusal = { code: RELAY_CLOSE_MACHINE_OFFLINE, reason: 'machine offline' };
const NOT_PAIRED: Refusal = { code: RELAY_CLOSE_NOT_PAIRED, reason: 'not paired' };
const UNKNOWN_PAIRING: Refusal = {
  code: RELAY_CLOSE_UNKNOWN_PAIRING,
  reason: 'unknown pairing channel',
};

/** Options for {@link MockRelay.start}. */
export interface MockRelayOptions {
  /**
   * The relay token the host must present as `Authorization: Bearer <token>`.
   *
   * The relay's owner chooses it; it stops strangers from opening rooms on
   * somebody else's relay.
   */
  token: string;
  /** Maximum size of one WebSocket message, in bytes. */
  maxMessageBytes?: number;
  /**
   * Refuse a host connection whose token does not match. Defaults to true;
   * a test that is not about authentication can turn it off.
   */
  requireToken?: boolean;
  /**
   * Maximum number of connections per IP within {@link rateWindowMs}.
   * `0` disables the limit. Defaults to 0 — the limit exists in the relay
   * repository, and is opt-in here so a test can exercise it deliberately.
   */
  rateLimit?: number;
  /** Length of the rate-limit window, in milliseconds. Defaults to 60 000. */
  rateWindowMs?: number;
}

/** Counters the tests assert on. */
export interface MockRelayStats {
  /** Host connections accepted. */
  hostsAccepted: number;
  /** Host connections refused (bad token or wrong path). */
  hostsRefused: number;
  /** Device connections accepted. */
  devicesAccepted: number;
  /** Device connections refused (unknown machine, or an unannounced device). */
  devicesRefused: number;
  /** Frames dropped because the peer was not connected. */
  framesDropped: number;
  /** Frames dropped because they were malformed. */
  framesMalformed: number;
  /** Frames dropped because they exceeded the size cap. */
  framesTooLarge: number;
}

/** One host op the relay received — what the host actually said. */
export interface HostOpRecord {
  op: RelayEnvelope['op'];
  /** The machine the op named, when it named one. */
  machine?: string;
  /** The room the op named, when it named one. */
  room?: string;
  /** The device the op named, when it named one. */
  device?: string;
  /** The device list of a `devices` op. */
  devices?: string[];
  /** The pairing channel of a `pairFrame` op. */
  pairId?: string;
}

/** One connected device. */
interface DeviceConnection {
  socket: WebSocket;
  device: string;
  machine: string;
  /** The rooms this device has an open session in. */
  rooms: Set<string>;
}

/** The state the relay keeps for one machine. */
interface MachineState {
  /** The hosts of this machine, and the rooms each one opened. */
  hosts: Map<WebSocket, Set<string>>;
  /** Which host opened a room. */
  roomOwners: Map<string, WebSocket>;
  /** Every open room of the machine. */
  rooms: Set<string>;
  /**
   * The device ids the machine allows — the latest announcement, as in the
   * relay. The list is the machine's: every window announces the same one
   * from the shared secret storage, so each announcement replaces it, and
   * when two differ the latest is the newer truth.
   */
  allowedDevices: Set<string>;
  /**
   * The host connections that have announced the device list on their
   * current connection. Readiness belongs to them: phones are admitted only
   * while one of them is still connected, so a reconnecting window that was
   * the only announcer is not ready until it announces again.
   */
  announcers: Set<WebSocket>;
  /** Connected devices, by id. */
  devices: Map<string, DeviceConnection>;
  /** Pairing channels the host has opened, by pair id. */
  announcedPairs: Set<string>;
  /** Which host opened a pairing channel, by pair id. */
  pairOwners: Map<string, WebSocket>;
  /** Connected pairing sockets (the phone side), by pair id. */
  pairs: Map<string, WebSocket>;
}

/** A relay that runs inside the test process. */
export class MockRelay {
  private readonly _server: WebSocketServer;
  /** The HTTP server the WebSocket upgrades arrive on. */
  private _http: http.Server | undefined;
  /** The raw sockets behind upgraded connections, so they can be destroyed. */
  private readonly _sockets = new Set<Duplex>();
  private readonly _options: Required<MockRelayOptions>;
  private readonly _machines = new Map<string, MachineState>();
  /** The machine each host socket is bound to. */
  private readonly _hostMachines = new Map<WebSocket, string>();
  private readonly _connectionsByIp = new Map<string, { count: number; resetAt: number }>();
  private readonly _stats: MockRelayStats = {
    hostsAccepted: 0,
    hostsRefused: 0,
    devicesAccepted: 0,
    devicesRefused: 0,
    framesDropped: 0,
    framesMalformed: 0,
    framesTooLarge: 0,
  };
  /**
   * Every host op the relay received, in order.
   *
   * Observation only — it changes nothing about how the relay behaves. It
   * lets the extension's tests assert what the host actually sent (that
   * `open` comes before `devices`, that the room id survives a reconnect)
   * without reaching into the relay's internals.
   */
  private readonly _hostOps: HostOpRecord[] = [];
  private _port = 0;

  private constructor(server: WebSocketServer, options: Required<MockRelayOptions>) {
    this._server = server;
    this._options = options;
  }

  /** Start a relay on an ephemeral port. */
  public static async start(options: MockRelayOptions): Promise<MockRelay> {
    const resolved: Required<MockRelayOptions> = {
      token: options.token,
      maxMessageBytes: options.maxMessageBytes ?? RELAY_MAX_MESSAGE_BYTES,
      requireToken: options.requireToken ?? true,
      rateLimit: options.rateLimit ?? 0,
      rateWindowMs: options.rateWindowMs ?? 60_000,
    };

    const server = new WebSocketServer({
      // The frame cap is enforced by the library as well as by the routing
      // code below: an oversized message is refused at the socket, before it
      // is ever parsed. The limit is on the *message* — the base64 the
      // ciphertext travels in, plus the envelope around it.
      maxPayload: resolved.maxMessageBytes,
      noServer: true,
    });

    const httpServer = http.createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('This is a Wingman relay. It speaks WebSocket, not HTTP.\n');
    });

    const relay = new MockRelay(server, resolved);
    relay._http = httpServer;

    httpServer.on('upgrade', (request, socket, head) => relay._onUpgrade(request, socket, head));

    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(0, '127.0.0.1', () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    const address = httpServer.address() as AddressInfo;
    relay._port = address.port;
    return relay;
  }

  /** The base URL of the relay. */
  public get baseUrl(): string {
    return `ws://127.0.0.1:${this._port}`;
  }

  /**
   * The relay's address as a user would enter it in the settings.
   *
   * The extension takes an `http:`/`https:` address and derives the WebSocket
   * URL from it, so a test that drives the whole session needs this form —
   * the plain `ws:` one is for a test that speaks the envelope directly.
   */
  public get httpBaseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  /**
   * The URL a host connects to.
   *
   * It carries the machine, as the extension's always does: the Cloudflare
   * target cannot route the upgrade without it, and both targets bind the
   * host to it before a single frame is exchanged.
   */
  public hostUrl(machine: string): string {
    return `${this.baseUrl}${RELAY_HOST_PATH}?machine=${encodeURIComponent(machine)}`;
  }

  /** The URL a device connects to. */
  public deviceUrl(machine: string, device: string): string {
    return `${this.baseUrl}${RELAY_DEVICE_PATH}?machine=${encodeURIComponent(machine)}&device=${encodeURIComponent(device)}`;
  }

  /** The URL a pairing session connects to. */
  public pairUrl(machine: string, pairId: string): string {
    return `${this.baseUrl}${RELAY_PAIR_PATH}?machine=${encodeURIComponent(machine)}&pair=${encodeURIComponent(pairId)}`;
  }

  /** Counters, for assertions. */
  public get stats(): Readonly<MockRelayStats> {
    return { ...this._stats };
  }

  /** Every host op the relay received, in order. */
  public get hostOps(): readonly HostOpRecord[] {
    return this._hostOps;
  }

  /** The rooms currently open for a machine. */
  public rooms(machine: string): string[] {
    return [...(this._machines.get(machine)?.rooms ?? [])];
  }

  /** The devices currently connected to a machine. */
  public connectedDevices(machine: string): string[] {
    return [...(this._machines.get(machine)?.devices.keys() ?? [])];
  }

  /**
   * Whether the machine's device allow-list already holds the device.
   *
   * The tests use it to wait for the relay to have processed a host's
   * announcement, instead of sleeping and hoping.
   */
  public hasDevice(machine: string, device: string): boolean {
    return this._machines.get(machine)?.allowedDevices.has(device) === true;
  }

  /** Whether the machine has the room open. */
  public hasRoom(machine: string, room: string): boolean {
    return this._machines.get(machine)?.rooms.has(room) === true;
  }

  /** Whether the machine has the pairing channel open. */
  public hasPair(machine: string, pairId: string): boolean {
    return this._machines.get(machine)?.announcedPairs.has(pairId) === true;
  }

  /** Stop the relay and close every connection. */
  public async stop(): Promise<void> {
    this._machines.clear();
    // The raw sockets behind the upgraded connections keep the HTTP server
    // open; destroying them lets it finish closing.
    for (const socket of this._sockets) socket.destroy();
    this._sockets.clear();
    try {
      this._server.close();
    } catch {
      // The server was never listening.
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this._http?.close(finish);
      // Force any connection the HTTP server still considers open.
      const closeAll = (
        this._http as unknown as { closeAllConnections?: () => void } | undefined
      )?.closeAllConnections;
      closeAll?.call(this._http);
      // A test helper must never hang the suite, so the close is capped.
      const timer = setTimeout(finish, 2000);
      timer.unref?.();
    });
  }

  // ─── Connection handling ───────────────────────────────────────────────────

  /**
   * Decide a connection before anything is routed on it.
   *
   * A host, a malformed request and a request over the rate limit are
   * refused as an HTTP error before the WebSocket handshake. A phone — a
   * device or a pairing session — that may not connect is accepted and closed
   * at once with a close code instead, because a browser shows a page the
   * code but never the status. Either way no ciphertext is ever exchanged
   * with a stranger.
   */
  private _onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;

    // Every path is limited, and the limit comes first — as in the relay.
    if (!this._allowByIp(request)) {
      if (path === RELAY_HOST_PATH) this._stats.hostsRefused++;
      else if (path === RELAY_DEVICE_PATH) this._stats.devicesRefused++;
      rejectUpgrade(socket, 429, 'rate limited');
      return;
    }

    if (path === RELAY_HOST_PATH) {
      if (this._options.requireToken) {
        const expected = `Bearer ${this._options.token}`;
        if (request.headers['authorization'] !== expected) {
          this._stats.hostsRefused++;
          rejectUpgrade(socket, 401, 'unauthorized');
          return;
        }
      }
      this._stats.hostsAccepted++;
      // The machine the host names in its query binds it at the upgrade.
      this._accept(request, socket, head, 'host', url.searchParams.get('machine') ?? '');
      return;
    }

    if (path === RELAY_DEVICE_PATH) {
      const machine = url.searchParams.get('machine') ?? '';
      const device = url.searchParams.get('device') ?? '';
      if (!machine || !device) {
        this._stats.devicesRefused++;
        rejectUpgrade(socket, 400, 'machine and device are required');
        return;
      }
      const refusal = this._deviceRefusal(machine, device);
      if (refusal) {
        this._stats.devicesRefused++;
        this._refuseAfterUpgrade(request, socket, head, refusal);
        return;
      }
      this._accept(request, socket, head, 'device', machine, device);
      return;
    }

    if (path === RELAY_PAIR_PATH) {
      const machine = url.searchParams.get('machine') ?? '';
      const pairId = url.searchParams.get('pair') ?? '';
      if (!machine || !pairId) {
        rejectUpgrade(socket, 400, 'machine and pair are required');
        return;
      }
      const refusal = this._pairRefusal(machine, pairId);
      if (refusal) {
        this._refuseAfterUpgrade(request, socket, head, refusal);
        return;
      }
      this._accept(request, socket, head, 'pair', machine, '', pairId);
      return;
    }

    rejectUpgrade(socket, 404, 'unknown path');
  }

  /**
   * Why a device may not connect, or `undefined` when it may.
   *
   * The machine is ready for phones only while a window that is connected
   * now has announced the device list; until then a phone is told the
   * machine is offline — never that it was unpaired.
   */
  private _deviceRefusal(machine: string, device: string): Refusal | undefined {
    const state = this._machines.get(machine);
    if (!state || state.hosts.size === 0 || !this._hasLiveAnnouncer(state)) {
      return MACHINE_OFFLINE;
    }
    return state.allowedDevices.has(device) ? undefined : NOT_PAIRED;
  }

  /** Why a pairing session may not connect, or `undefined` when it may. */
  private _pairRefusal(machine: string, pairId: string): Refusal | undefined {
    const state = this._machines.get(machine);
    if (!state || state.hosts.size === 0) return MACHINE_OFFLINE;
    const owner = state.pairOwners.get(pairId);
    // A channel is open only while the window that announced it is connected.
    if (!state.announcedPairs.has(pairId) || !owner || !state.hosts.has(owner)) {
      return UNKNOWN_PAIRING;
    }
    return undefined;
  }

  /** Whether a window that is connected right now has announced the devices. */
  private _hasLiveAnnouncer(state: MachineState): boolean {
    for (const host of state.announcers) {
      if (state.hosts.has(host)) return true;
    }
    return false;
  }

  /**
   * Refuse a phone: accept its connection and close it at once with a code.
   *
   * Nothing but the close is ever sent on it, and it never joins a machine.
   */
  private _refuseAfterUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    refusal: Refusal,
  ): void {
    this._sockets.add(socket);
    this._server.handleUpgrade(request, socket, head, (ws) => {
      ws.on('error', () => ws.terminate());
      ws.close(refusal.code, refusal.reason);
    });
  }

  private _accept(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    role: 'host' | 'device' | 'pair',
    machine = '',
    device = '',
    pairId = '',
  ): void {
    this._sockets.add(socket);
    this._server.handleUpgrade(request, socket, head, (ws) => {
      if (role === 'host') {
        // A host that named its machine in the query is bound to it now,
        // before a single frame is exchanged, and counts as the machine's
        // window from this moment.
        if (machine) {
          this._hostMachines.set(ws, machine);
          this._ensureMachine(machine).hosts.set(ws, new Set());
        }
        ws.on('message', (data: Buffer) => this._onHostMessage(ws, data));
        ws.on('close', () => this._onHostClosed(ws));
        ws.on('error', (err: Error) => this._onSocketError(ws, err));
        // The greeting comes before anything else on the connection.
        this._send(ws, { op: 'welcome', rev: RELAY_REVISION });
        return;
      }
      if (role === 'device') {
        const state = this._ensureMachine(machine);
        // One connection per device: a new one replaces the old, and the old
        // one is closed — otherwise it stays able to send as the same device,
        // and its eventual close would take the new one out of the table.
        const previous = state.devices.get(device);
        if (previous) {
          state.devices.delete(device);
          previous.rooms.clear();
          previous.socket.close(1000, 'replaced');
        }
        const connection: DeviceConnection = { socket: ws, device, machine, rooms: new Set() };
        state.devices.set(device, connection);
        this._stats.devicesAccepted++;
        // No presence event here: `deviceJoined` carries a room, and the
        // device has not joined one yet. The host is told when the device
        // sends its first frame for a room.
        this._sendRooms(state);
        ws.on('message', (data: Buffer) => this._onDeviceMessage(connection, data));
        ws.on('close', () => this._onDeviceClosed(connection));
        ws.on('error', (err: Error) => this._onSocketError(ws, err));
        return;
      }
      const state = this._ensureMachine(machine);
      // One connection per pairing channel: a new one replaces the old, and
      // the old one is closed — otherwise it stays able to inject frames on
      // the channel, and its eventual close would take the new one out of
      // the table.
      const previous = state.pairs.get(pairId);
      if (previous) {
        state.pairs.delete(pairId);
        previous.removeAllListeners('message');
        previous.terminate();
      }
      state.pairs.set(pairId, ws);
      ws.on('message', (data: Buffer) => this._onPairMessage(state, pairId, ws, data));
      ws.on('close', () => {
        if (state.pairs.get(pairId) === ws) state.pairs.delete(pairId);
      });
      ws.on('error', (err: Error) => this._onSocketError(ws, err));
    });
  }

  /**
   * Handle a socket error.
   *
   * The one that matters is the frame size cap: `ws` refuses an oversized
   * message by raising an error, which is the relay's way of saying "this
   * frame is too big" — the connection is dropped rather than the frame
   * being truncated, because a truncated frame would be a corrupt frame.
   */
  private _onSocketError(socket: WebSocket, err: Error): void {
    const code = (err as { code?: string }).code;
    if (code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
      this._stats.framesTooLarge++;
    }
    socket.terminate();
  }





  // ─── Message handling ──────────────────────────────────────────────────────

  private _onHostMessage(socket: WebSocket, data: Buffer): void {
    const parsed = decodeRelayEnvelope(data.toString('utf8'));
    if (!parsed.ok) {
      this._stats.framesMalformed++;
      return;
    }
    const envelope = parsed.envelope;
    const bound = this._hostMachines.get(socket);
    this._hostOps.push(recordOf(envelope));

    switch (envelope.op) {
      case 'open': {
        // A host is bound to one machine: a second `open` for another
        // machine is refused, so one window cannot act for two.
        if (bound && bound !== envelope.machine) {
          this._stats.framesMalformed++;
          return;
        }
        const state = this._ensureMachine(envelope.machine);
        // The first `open` binds a host that named no machine in its query.
        // The binding comes before anything else, so that the machine counts
        // this connection as one of its windows from here on — a hand-over
        // below must not mistake the old connection for the last window.
        if (!bound) this._hostMachines.set(socket, envelope.machine);
        if (!state.hosts.has(socket)) state.hosts.set(socket, new Set());
        // A room held by another connection of this machine is this window
        // coming back — the newer connection takes it over.
        const owner = state.roomOwners.get(envelope.room);
        if (owner && owner !== socket) {
          this._handOverRoom(state, envelope.room, owner);
        }
        // The machine's rooms are bounded — a `rooms` report beyond the limit
        // would be an envelope the relay's own parser rejects, and the devices
        // would lose the presence updates entirely.
        if (!state.rooms.has(envelope.room) && state.rooms.size >= RELAY_MAX_ROOMS) {
          this._stats.framesDropped++;
          return;
        }
        state.roomOwners.set(envelope.room, socket);
        state.rooms.add(envelope.room);
        state.hosts.get(socket)?.add(envelope.room);
        this._sendRooms(state);
        return;
      }
      case 'close': {
        // Only the window that opened a room may close it, and only within
        // the machine the socket is bound to.
        if (!bound) return;
        const state = this._machines.get(bound);
        if (!state || state.roomOwners.get(envelope.room) !== socket) return;
        // The devices are told the room is gone **before** the owner is
        // dropped — the notice goes to the window that opened the room, so it
        // has to still be the owner when the notice is sent.
        this._leaveRoom(state, envelope.room, socket);
        state.rooms.delete(envelope.room);
        state.roomOwners.delete(envelope.room);
        state.hosts.get(socket)?.delete(envelope.room);
        this._sendRooms(state);
        return;
      }
      case 'devices': {
        // The device list belongs to the machine the socket is bound to.
        if (!bound || envelope.machine !== bound) {
          this._stats.framesMalformed++;
          return;
        }
        const state = this._ensureMachine(bound);
        state.allowedDevices = new Set(envelope.devices);
        // This connection has spoken: the machine may admit phones while it
        // stays connected.
        state.announcers.add(socket);
        // A device that is no longer on the list loses its connection at
        // once — it must not keep sending until it happens to disconnect —
        // and is told why, with the code it would be refused with now.
        for (const [device, connection] of [...state.devices]) {
          if (state.allowedDevices.has(device)) continue;
          state.devices.delete(device);
          for (const room of connection.rooms) {
            this._send(this._hostForRoom(state, room), { op: 'deviceLeft', room, device });
          }
          connection.rooms.clear();
          // Nothing it sends from here on is read: the closing handshake
          // takes a moment, and a revoked device may not use it.
          connection.socket.removeAllListeners('message');
          connection.socket.close(NOT_PAIRED.code, NOT_PAIRED.reason);
        }
        return;
      }
      case 'frame': {
        // The host names the device it is sending to, within its own
        // machine — and the room has to be one it owns, exactly as a device's
        // frame has to name a room that is open. Without that a host could
        // write into a room another window owns.
        if (!bound) return;
        const state = this._machines.get(bound);
        if (!state || state.roomOwners.get(envelope.room) !== socket) {
          this._stats.framesDropped++;
          return;
        }
        const target = state?.devices.get(envelope.device ?? '');
        if (!target) {
          this._stats.framesDropped++;
          return;
        }
        this._send(target.socket, {
          op: 'frame',
          room: envelope.room,
          device: envelope.device,
          ct: envelope.ct,
        });
        return;
      }
      case 'pairOpen': {
        if (!bound || envelope.machine !== bound) {
          this._stats.framesMalformed++;
          return;
        }
        const state = this._ensureMachine(bound);
        // A pairing channel belongs to the window that opened it.
        const owner = state.pairOwners.get(envelope.pairId);
        if (owner && owner !== socket) {
          this._stats.framesDropped++;
          return;
        }
        // The channels are bounded: a host that opens them without limit
        // would grow the relay's state for that machine without bound.
        if (!state.announcedPairs.has(envelope.pairId) && state.announcedPairs.size >= RELAY_MAX_PAIRS) {
          this._stats.framesDropped++;
          return;
        }
        state.announcedPairs.add(envelope.pairId);
        state.pairOwners.set(envelope.pairId, socket);
        return;
      }
      case 'pairFrame': {
        // The host sends to the phone that is pairing — and only on a channel
        // it opened itself.
        if (!bound) return;
        const state = this._machines.get(bound);
        if (!state || state.pairOwners.get(envelope.pairId) !== socket) {
          this._stats.framesDropped++;
          return;
        }
        const target = state?.pairs.get(envelope.pairId);
        if (!target) {
          this._stats.framesDropped++;
          return;
        }
        this._send(target, { op: 'pairFrame', pairId: envelope.pairId, ct: envelope.ct });
        return;
      }
      case 'pairClose': {
        // Only the window that opened the channel may close it.
        if (!bound) return;
        const state = this._machines.get(bound);
        if (!state) return;
        if (state.pairOwners.get(envelope.pairId) !== socket) {
          this._stats.framesDropped++;
          return;
        }
        state.announcedPairs.delete(envelope.pairId);
        state.pairOwners.delete(envelope.pairId);
        const pairing = state.pairs.get(envelope.pairId);
        if (pairing) {
          state.pairs.delete(envelope.pairId);
          pairing.close(1000, 'pairing closed');
        }
        return;
      }
      default:
        this._stats.framesMalformed++;
        return;
    }
  }

  private _onDeviceMessage(connection: DeviceConnection, data: Buffer): void {
    const parsed = decodeRelayEnvelope(data.toString('utf8'));
    if (!parsed.ok) {
      this._stats.framesMalformed++;
      return;
    }
    const envelope = parsed.envelope;
    const state = this._machines.get(connection.machine);

    // A device that has been replaced, or dropped from the allow-list, may
    // not keep sending — the connection is closed, but the closing handshake
    // takes a moment, and a frame that was already in flight would
    // otherwise still be routed.
    if (
      !state ||
      state.devices.get(connection.device) !== connection ||
      !state.allowedDevices.has(connection.device)
    ) {
      this._stats.framesDropped++;
      return;
    }

    switch (envelope.op) {
      case 'frame': {
        // The device does not name itself — the relay knows the connection.
        if (!state?.hosts.size) {
          this._stats.framesDropped++;
          return;
        }
        // A frame for a room the host has not opened is dropped.
        if (!state.rooms.has(envelope.room)) {
          this._stats.framesDropped++;
          return;
        }
        // The device joins a room when it first sends a frame for it.
        if (!connection.rooms.has(envelope.room)) {
          connection.rooms.add(envelope.room);
          this._send(this._hostForRoom(state, envelope.room), {
            op: 'deviceJoined',
            room: envelope.room,
            device: connection.device,
          });
        }
        this._send(this._hostForRoom(state, envelope.room), {
          op: 'frame',
          room: envelope.room,
          device: connection.device,
          ct: envelope.ct,
        });
        return;
      }
      // A device's connection carries room traffic only: pairing has its own
      // connection, admitted for one channel. A `pairFrame` here falls
      // through to the refusal below.
      default:
        this._stats.framesMalformed++;
        return;
    }
  }

  private _onPairMessage(
    state: MachineState,
    pairId: string,
    socket: WebSocket,
    data: Buffer,
  ): void {
    const parsed = decodeRelayEnvelope(data.toString('utf8'));
    if (!parsed.ok) {
      this._stats.framesMalformed++;
      return;
    }
    const envelope = parsed.envelope;
    if (envelope.op !== 'pairFrame') {
      this._stats.framesMalformed++;
      return;
    }
    // The socket must still be the one that was admitted for this channel —
    // a replaced connection may not keep injecting frames — the channel must
    // still be announced, and a host must be online to receive it.
    if (
      state.pairs.get(pairId) !== socket ||
      !state.announcedPairs.has(pairId) ||
      !state.hosts.size
    ) {
      this._stats.framesDropped++;
      return;
    }
    // The response goes to the window that opened the channel — not to
    // whichever host happens to be first.
    const owner = state.pairOwners.get(pairId);
    if (!owner || !state.hosts.has(owner)) {
      this._stats.framesDropped++;
      return;
    }
    this._send(owner, { op: 'pairFrame', pairId, ct: envelope.ct });
  }

  private _onHostClosed(socket: WebSocket): void {
    const machine = this._hostMachines.get(socket);
    this._hostMachines.delete(socket);
    if (!machine) return;
    const state = this._machines.get(machine);
    if (!state) return;

    // The rooms this window opened go with it. The devices are told while
    // the window is still the owner of the rooms.
    for (const room of [...state.hosts.get(socket) ?? []]) {
      this._leaveRoom(state, room, socket);
      state.rooms.delete(room);
      if (state.roomOwners.get(room) === socket) state.roomOwners.delete(room);
    }
    state.hosts.delete(socket);
    // What this connection announced goes with it.
    state.announcers.delete(socket);

    // The pairing channels **this window** opened go with it too — a pairing
    // session that outlived its host has nothing to talk to, and the code it
    // scanned is gone. Another window's channels are none of its business.
    for (const [pairId, owner] of [...state.pairOwners]) {
      if (owner !== socket) continue;
      state.pairOwners.delete(pairId);
      state.announcedPairs.delete(pairId);
      const pairSocket = state.pairs.get(pairId);
      if (pairSocket) {
        state.pairs.delete(pairId);
        pairSocket.close(UNKNOWN_PAIRING.code, UNKNOWN_PAIRING.reason);
      }
    }

    // The machine is only offline when its last window goes away.
    if (state.hosts.size > 0) {
      this._sendRooms(state);
      return;
    }
    // Tell the devices the rooms are gone *before* closing them — with the
    // code a phone that connects now would be refused with.
    this._sendRooms(state);
    for (const device of state.devices.values()) {
      device.socket.close(MACHINE_OFFLINE.code, MACHINE_OFFLINE.reason);
    }
    for (const pair of state.pairs.values()) pair.close(MACHINE_OFFLINE.code, MACHINE_OFFLINE.reason);
    state.devices.clear();
    state.pairs.clear();
    this._machines.delete(machine);
  }

  /**
   * Take a room away from the connection that holds it, for a newer
   * connection of the same machine — the window coming back.
   *
   * The devices see the room go offline here and come back when the newer
   * connection's `open` is applied: their encrypted sessions were with the old
   * connection. The old connection is revoked at once, and closed, once it
   * holds no room — what it announced goes with it, so the window is not
   * ready for phones until it announces again on its new connection.
   */
  private _handOverRoom(state: MachineState, room: string, previous: WebSocket): void {
    this._leaveRoom(state, room, previous);
    state.rooms.delete(room);
    state.roomOwners.delete(room);
    const previousRooms = state.hosts.get(previous);
    previousRooms?.delete(room);
    this._sendRooms(state);
    if (previousRooms && previousRooms.size === 0) {
      // Revoked now rather than when its close arrives: nothing it sends from
      // here on is read, and its state is gone at once.
      previous.removeAllListeners('message');
      this._onHostClosed(previous);
      previous.close(1000, 'replaced');
    }
  }

  private _onDeviceClosed(connection: DeviceConnection): void {
    const state = this._machines.get(connection.machine);
    if (!state) return;
    // The registry entry is removed only if it still points at *this*
    // connection — a replacement that connected in the meantime keeps its
    // own entry.
    if (state.devices.get(connection.device) === connection) {
      state.devices.delete(connection.device);
      for (const room of connection.rooms) {
        this._send(this._hostForRoom(state, room), {
          op: 'deviceLeft',
          room,
          device: connection.device,
        });
      }
    }
    connection.rooms.clear();
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private _ensureMachine(machine: string): MachineState {
    let state = this._machines.get(machine);
    if (!state) {
      state = {
        hosts: new Map(),
        roomOwners: new Map(),
        rooms: new Set(),
        allowedDevices: new Set(),
        announcers: new Set(),
        devices: new Map(),
        announcedPairs: new Set(),
        pairOwners: new Map(),
        pairs: new Map(),
      };
      this._machines.set(machine, state);
    }
    return state;
  }

  /** The host that owns a room. */
  private _hostForRoom(state: MachineState, room: string): WebSocket | undefined {
    return state.roomOwners.get(room);
  }

  /**
   * A room is gone: every device that had a session in it leaves it.
   *
   * The notice goes to the window that owned the room, which is passed in —
   * by the time the room is removed from the table its owner is gone, and
   * the notice would have nowhere to go.
   */
  private _leaveRoom(state: MachineState, room: string, owner?: WebSocket): void {
    for (const [device, connection] of state.devices) {
      if (!connection.rooms.delete(room)) continue;
      this._send(owner ?? this._hostForRoom(state, room), { op: 'deviceLeft', room, device });
    }
  }

  private _sendRooms(state: MachineState): void {
    const envelope: RelayEnvelope = { op: 'rooms', rooms: [...state.rooms] };
    for (const device of state.devices.values()) this._send(device.socket, envelope);
  }

  private _send(socket: WebSocket | undefined, envelope: RelayEnvelope): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(encodeRelayEnvelope(envelope));
  }

  private _allowByIp(request: IncomingMessage): boolean {
    const limit = this._options.rateLimit;
    if (limit <= 0) return true;
    const ip = request.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    const entry = this._connectionsByIp.get(ip);
    if (!entry || now > entry.resetAt) {
      this._connectionsByIp.set(ip, { count: 1, resetAt: now + this._options.rateWindowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  }
}

/**
 * What a host op said, for the record.
 *
 * The ciphertext is deliberately left out: the record exists to say **what**
 * the host did, and keeping the payload out of it keeps a test's memory
 * profile the same as the real relay's — the real relay stores nothing.
 */
function recordOf(envelope: RelayEnvelope): HostOpRecord {
  const record: HostOpRecord = { op: envelope.op };
  switch (envelope.op) {
    case 'open':
      record.machine = envelope.machine;
      record.room = envelope.room;
      break;
    case 'devices':
      record.machine = envelope.machine;
      record.devices = [...envelope.devices];
      break;
    case 'close':
      record.room = envelope.room;
      break;
    case 'frame':
      record.room = envelope.room;
      record.device = envelope.device;
      break;
    case 'pairOpen':
      record.machine = envelope.machine;
      break;
    case 'pairClose':
      break;
    case 'pairFrame':
      record.pairId = envelope.pairId;
      break;
    default:
      break;
  }
  return record;
}

/**
 * Refuse a WebSocket upgrade with an HTTP status.
 *
 * The socket is destroyed rather than closed, so the client sees the status
 * code instead of a bare close — which is the difference between "your token
 * is wrong" and "the connection dropped".
 */
function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // The socket may already be gone; the destroy below is what matters.
  }
  socket.destroy();
}
