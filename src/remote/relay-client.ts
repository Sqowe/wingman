/**
 * RelayClient — the extension host's WebSocket client to the relay.
 *
 * The client owns **one** connection: the host path, the relay token, and the
 * machine the window belongs to. It speaks the relay's outer envelope
 * (`src/shared/remote-envelope.ts`) and nothing else — every Wingman message
 * travels inside a sealed frame, which the client does not look at.
 *
 * **What the client does not decide.** Whether a failed connection is worth
 * retrying, what the user is told about a wrong token, and when to give up
 * on a relay that is too old: those belong to `RemoteSession`, which owns the
 * policy. The client reports what happened and does what it is told.
 *
 * **The order on every connection.** The host's first message must be `open`
 * (the relay refuses a host that does not open), and the device list follows
 * it — the relay admits phones only while a window that has announced the
 * list *on its current connection* is connected, so a window that reconnects
 * has to announce again before any phone is let in.
 *
 * The relay greets the host with `welcome` and its revision. A relay that
 * greets with a revision older than {@link RELAY_REVISION} cannot serve the
 * contract this extension speaks, and a relay that never greets at all
 * predates the greeting — both are reported as `no-welcome` / an old revision
 * rather than as a mysterious disconnect.
 */

import WebSocket from 'ws';
import {
  RELAY_REVISION,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '../shared/remote-envelope';

/** Why a connection ended. */
export type RelayCloseReason =
  /** We closed it ourselves. */
  | 'stopped'
  /** The socket closed — a network drop, a relay restart, a room taken over. */
  | 'closed'
  /** The socket failed. */
  | 'error'
  /** The relay refused the upgrade: the token is wrong. */
  | 'unauthorized'
  /** The relay refused the upgrade: too many connections from this address. */
  | 'rate-limited'
  /** The relay never greeted us — it predates the greeting. */
  | 'no-welcome';

/** What happened to the connection. */
export interface RelayCloseInfo {
  reason: RelayCloseReason;
  /** The HTTP status of a refused upgrade, when there was one. */
  status?: number;
  /** The WebSocket close code, when the socket had opened. */
  code?: number;
  /** A human-readable detail, for the log. */
  message?: string;
}

/** What the client reports while it is connected. */
export interface RelayClientEvents {
  /** The relay greeted us. Its revision is the additions it has to `v1`. */
  onWelcome?: (rev: number) => void;
  /** The socket is open. `open` and `devices` have been sent. */
  onReady?: () => void;
  /** A device sent a frame for a room. */
  onFrame?: (room: string, device: string | undefined, ct: string) => void;
  /** A device attached to a room. */
  onDeviceJoined?: (room: string, device: string) => void;
  /** A device detached from a room. */
  onDeviceLeft?: (room: string, device: string) => void;
  /** The phone that is pairing sent a frame on the pairing channel. */
  onPairFrame?: (pairId: string, ct: string) => void;
  /** The connection ended. */
  onClosed?: (info: RelayCloseInfo) => void;
}

/** How the client is set up. */
export interface RelayClientOptions {
  /** The full host URL, machine included. */
  url: string;
  /** The relay token, presented as `Authorization: Bearer`. */
  token: string;
  /** The machine this window belongs to. */
  machine: string;
  /** The room this window opens. */
  room: string;
  /**
   * The device ids to announce — called on **every** connection.
   *
   * `undefined` means the list is **not known**: nothing is announced, and
   * the relay keeps the list it has. Announcing an empty list instead would
   * drop every paired phone.
   */
  devices: () => readonly string[] | undefined;
  /**
   * How long to wait for the relay's greeting.
   *
   * A relay that predates the greeting stays silent, and the host would
   * otherwise wait for ever on a connection that can never work.
   */
  welcomeTimeoutMs?: number;
  /**
   * How long the WebSocket handshake may take.
   *
   * A server that accepts the connection and never answers the upgrade
   * would otherwise leave the host waiting for ever — with no failure, and
   * so with no reconnect.
   */
  handshakeTimeoutMs?: number;
  /**
   * How often the host pings the relay.
   *
   * Zero turns the heartbeat off. It is on by default: a connection that is
   * half open produces no error and no close event, and the host would
   * otherwise believe it is online while the phone has lost it.
   */
  heartbeatIntervalMs?: number;
  /** How long the relay has to answer a ping before the connection is dead. */
  heartbeatTimeoutMs?: number;
  events?: RelayClientEvents;
  /**
   * The device list was sent to the relay — the ids it was told.
   *
   * The relay's list is the truth about what the relay allows, and it is
   * only known from a list that was **sent**: the announcement on a new
   * connection and the one after a change.
   */
  onAnnounced?: (devices: readonly string[]) => void;
  /** Where the client's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/** How long to wait for the relay's greeting, when nothing says otherwise. */
export const RELAY_WELCOME_TIMEOUT_MS = 5_000;

/** How long the WebSocket handshake may take, when nothing says otherwise. */
export const RELAY_HANDSHAKE_TIMEOUT_MS = 20_000;

/**
 * How often the host pings the relay.
 *
 * The relay pings the host, and the host answers — but that only proves the
 * relay can reach the host. A connection that is half open (a dropped route,
 * a relay that died without closing) produces no error and no close event,
 * and the host would sit there thinking it is online while the phone has
 * lost it. So the host pings too, and waits for the answer.
 *
 * A **protocol** ping, never an application message: on the Cloudflare free
 * plan an incoming message is a request, and a ping is not.
 */
export const RELAY_HEARTBEAT_INTERVAL_MS = 30_000;

/** How long the relay has to answer a ping before the connection is dead. */
export const RELAY_HEARTBEAT_TIMEOUT_MS = 10_000;

/**
 * The extension host's client for one relay connection.
 *
 * One instance owns one socket. The session creates a new one for every
 * connection attempt, because a socket that has been closed cannot be
 * reopened — the reconnect creates a fresh client.
 */
export class RelayClient {
  private _socket?: WebSocket;
  private _finished = false;
  private _stopping = false;
  private _welcomeTimer?: ReturnType<typeof setTimeout>;
  /** The interval that pings the relay. */
  private _heartbeatTimer?: ReturnType<typeof setInterval>;
  /** The deadline for the relay's answer to the last ping. */
  private _pongDeadline?: ReturnType<typeof setTimeout>;
  /** Whether a ping is still unanswered. */
  private _awaitingPong = false;

  constructor(private readonly _options: RelayClientOptions) {}

  /** Open the connection. */
  public connect(): void {
    const socket = new WebSocket(this._options.url, {
      headers: { Authorization: `Bearer ${this._options.token}` },
      // A server that accepts the connection and never answers the upgrade
      // must not leave the host waiting for ever: the handshake fails, the
      // connection is reported as failed, and the session retries.
      handshakeTimeout: this._options.handshakeTimeoutMs ?? RELAY_HANDSHAKE_TIMEOUT_MS,
    });
    this._socket = socket;

    socket.on('open', () => {
      this._log('the relay connection is open');
      // The relay admits phones only while a window that has announced the
      // device list on its current connection is connected — so the list is
      // announced on every connection, not only on the first one.
      this._send({ op: 'open', machine: this._options.machine, room: this._options.room });
      const devices = this._options.devices();
      if (devices === undefined) {
        // The list is not known. Announcing nothing keeps the list the relay
        // has; announcing an empty one would drop every paired phone.
        this._log('the device list is not known — it is not announced');
      } else {
        this._announce(devices);
      }
      this._options.events?.onReady?.();
      this._armWelcomeTimer();
      this._startHeartbeat();
    });

    // The relay's answer to our ping. Its absence is what says the
    // connection is dead.
    socket.on('pong', () => {
      this._awaitingPong = false;
      if (this._pongDeadline) {
        clearTimeout(this._pongDeadline);
        this._pongDeadline = undefined;
      }
    });

    socket.on('message', (data, isBinary) => {
      // The relay speaks JSON **text** frames. A binary frame is not part of
      // this protocol, and decoding one as UTF-8 would turn a mistake into a
      // frame the host believes it read.
      if (isBinary) {
        this._log('the relay sent a binary frame — the protocol has none');
        return;
      }
      this._onMessage(data);
    });

    // The relay refuses a host at the HTTP level, before the upgrade: a
    // browser cannot read that status, but this client can. `ws` hands the
    // response over and leaves it to the caller to dispose of it.
    socket.on('unexpected-response', (_req, res) => {
      const status = res.statusCode;
      res.destroy();
      this._finish({
        reason: status === 401 ? 'unauthorized' : status === 429 ? 'rate-limited' : 'error',
        status,
        message: `the relay refused the connection with ${status}`,
      });
    });

    socket.on('error', (err: Error) => {
      this._log(`the relay connection failed: ${err.message}`);
      this._finish({ reason: 'error', message: err.message });
    });

    socket.on('close', (code: number, reason: Buffer) => {
      const text = reason.toString('utf8');
      this._finish({
        reason: this._stopping ? 'stopped' : 'closed',
        code,
        message: text === '' ? undefined : text,
      });
    });
  }

  /**
   * Send one envelope to the relay.
   *
   * Returns false when the socket is not open — the caller decides whether
   * that is worth a retry, and the session does.
   */
  public send(envelope: RelayEnvelope): boolean {
    if (!this._socket || this._socket.readyState !== WebSocket.OPEN) return false;
    this._socket.send(encodeRelayEnvelope(envelope));
    return true;
  }

  /**
   * Announce the device list — again.
   *
   * The list is announced on every connection, but a phone that has just
   * been paired has to be admitted **now**: the relay refuses a device it
   * has not been told about, and the phone wants to connect the moment it
   * has its key.
   */
  public announceDevices(devices?: readonly string[]): boolean {
    // The list the caller took is announced — the exact ids it decided on —
    // so that the relay is told what the caller meant to tell it, even when
    // the store has changed in the meantime.
    const list = devices ?? this._options.devices();
    if (list === undefined) {
      // The list is not known: the relay keeps the one it has.
      this._log('the device list is not known — it is not announced');
      return false;
    }
    return this._announce(list);
  }

  /**
   * Send the device list to the relay, and record it when it went.
   *
   * The relay's list is the truth about what the relay allows, and it is
   * only known from a list that was **sent**: a list that could not be sent
   * is not a list the relay has.
   */
  private _announce(devices: readonly string[]): boolean {
    const sent = this.send({
      op: 'devices',
      machine: this._options.machine,
      devices: [...devices],
    });
    if (sent) this._options.onAnnounced?.([...devices]);
    return sent;
  }

  /**
   * Close the connection, telling the relay the room is gone first.
   *
   * The `close` envelope is what takes the room offline at once; without it
   * the relay would keep the room until the socket itself died, and the phone
   * would show a window that is no longer there.
   */
  public close(): void {
    this._stopping = true;
    this._send({ op: 'close', room: this._options.room });
    this._clearWelcomeTimer();
    if (this._socket) {
      try {
        this._socket.close(1000, 'stopped');
      } catch {
        this._socket.terminate();
      }
    }
    this._finish({ reason: 'stopped' });
  }

  /** Whether the socket is open and usable. */
  public get isOpen(): boolean {
    return this._socket?.readyState === WebSocket.OPEN;
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private _send(envelope: RelayEnvelope): void {
    if (!this.send(envelope)) {
      this._log(`the relay is not connected — ${envelope.op} was not sent`);
    }
  }

  private _onMessage(data: WebSocket.RawData): void {
    const text = toText(data);
    if (text === null) return;
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok) {
      this._log(`the relay sent something unreadable: ${parsed.reason}`);
      return;
    }
    const envelope = parsed.envelope;
    switch (envelope.op) {
      case 'welcome':
        this._clearWelcomeTimer();
        this._log(`the relay greeted us — revision ${envelope.rev}`);
        this._options.events?.onWelcome?.(envelope.rev);
        return;
      case 'frame':
        this._options.events?.onFrame?.(envelope.room, envelope.device, envelope.ct);
        return;
      case 'deviceJoined':
        this._options.events?.onDeviceJoined?.(envelope.room, envelope.device);
        return;
      case 'deviceLeft':
        this._options.events?.onDeviceLeft?.(envelope.room, envelope.device);
        return;
      case 'pairFrame':
        this._options.events?.onPairFrame?.(envelope.pairId, envelope.ct);
        return;
      default:
        // An op a host must never receive. The relay's own parser refuses to
        // send one; a stranger who speaks the envelope could.
        this._log(`the relay sent an op a host must not receive: ${envelope.op}`);
        return;
    }
  }

  private _armWelcomeTimer(): void {
    const timeout = this._options.welcomeTimeoutMs ?? RELAY_WELCOME_TIMEOUT_MS;
    if (timeout <= 0) return;
    this._welcomeTimer = setTimeout(() => {
      this._log('the relay did not greet us — it predates the greeting');
      this._finish({ reason: 'no-welcome', message: 'no welcome from the relay' });
      // The socket is still open; the relay may be an old one that would
      // never work. It has to go.
      try {
        this._socket?.close(1000, 'no welcome');
      } catch {
        this._socket?.terminate();
      }
    }, timeout);
    // The timer must not hold the extension host's event loop open.
    this._welcomeTimer.unref?.();
  }

  /**
   * Start the heartbeat.
   *
   * The host pings the relay and waits for the answer. A protocol ping, not
   * an application message: on the Cloudflare free plan an incoming message
   * is a request, and a ping is not.
   */
  private _startHeartbeat(): void {
    const interval = this._options.heartbeatIntervalMs ?? RELAY_HEARTBEAT_INTERVAL_MS;
    if (interval <= 0) return;
    this._heartbeatTimer = setInterval(() => this._ping(), interval);
    this._heartbeatTimer.unref?.();
  }

  /**
   * Ping the relay, and watch for the answer.
   *
   * A ping that is never answered means the connection is half open: there is
   * no error and no close event coming, and the phone has already lost it.
   * The socket is terminated, so that the ordinary close handling schedules
   * the reconnect — with the same room, as always.
   */
  private _ping(): void {
    const socket = this._socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (this._awaitingPong) {
      this._log('the relay did not answer the last ping — the connection is dead');
      this._terminate();
      return;
    }
    this._awaitingPong = true;
    try {
      socket.ping();
    } catch (err) {
      this._log(`the ping could not be sent: ${String(err)}`);
      this._terminate();
      return;
    }
    const timeout = this._options.heartbeatTimeoutMs ?? RELAY_HEARTBEAT_TIMEOUT_MS;
    this._pongDeadline = setTimeout(() => {
      if (!this._awaitingPong) return;
      this._log('the relay did not answer the ping in time — the connection is dead');
      this._terminate();
    }, timeout);
    this._pongDeadline.unref?.();
  }

  /** Destroy the socket: no close handshake, and no waiting. */
  private _terminate(): void {
    try {
      this._socket?.terminate();
    } catch {
      // The socket is going away anyway.
    }
  }

  private _clearWelcomeTimer(): void {
    if (this._welcomeTimer) {
      clearTimeout(this._welcomeTimer);
      this._welcomeTimer = undefined;
    }
  }

  private _clearHeartbeat(): void {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = undefined;
    }
    if (this._pongDeadline) {
      clearTimeout(this._pongDeadline);
      this._pongDeadline = undefined;
    }
    this._awaitingPong = false;
  }

  /** Report the end of the connection — exactly once. */
  private _finish(info: RelayCloseInfo): void {
    if (this._finished) return;
    this._finished = true;
    this._clearWelcomeTimer();
    this._clearHeartbeat();
    this._options.events?.onClosed?.(info);
  }

  private _log(line: string): void {
    this._options.log?.(line);
  }
}

/**
 * The text of a WebSocket message.
 *
 * The relay sends JSON text frames, so the common case is a Buffer. A binary
 * frame is not something this protocol uses — it is refused rather than
 * decoded, because a decoding mistake here would turn into a frame the host
 * believes it read.
 */
function toText(data: WebSocket.RawData): string | null {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return null;
}

/**
 * Whether the relay that greeted us is new enough.
 *
 * The path carries the envelope version, and within it the relay's
 * revision carries the additions it has. A relay that predates the greeting
 * is revision 0 — it speaks `v1`, but not the `v1` this extension speaks.
 */
export function relayIsTooOld(rev: number): boolean {
  return rev < RELAY_REVISION;
}
