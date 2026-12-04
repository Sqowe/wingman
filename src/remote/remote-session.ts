/**
 * RemoteSession — the window's ownership of its Remote Control connection.
 *
 * One session per VS Code window. It owns:
 *
 *  - the **room** — a random id created when Remote Control starts in this
 *    window and **kept across the window's reconnects**. It must be random:
 *    the relay hands a room over to whichever connection of the machine opens
 *    it last, so two windows that shared one would take it from each other.
 *  - the **connection** — a `RelayClient` per attempt, a backoff between
 *    attempts, and the decision of whether a failure is worth retrying at all.
 *  - the **policy** — a wrong token and a relay that is too old are not
 *    retried; they are reported once, and the user is told what to do.
 *
 * The session holds no secrets of its own: the relay token and the machine id
 * are handed in, and the device list is a callback — the device store that
 * owns them arrives with the pairing stage.
 */

import { randomBytes } from 'node:crypto';
import type { RelayEnvelope } from '../shared/remote-envelope';
import {
  RelayClient,
  relayIsTooOld,
  type RelayClientEvents,
  type RelayClientOptions,
  type RelayCloseInfo,
} from './relay-client';
import { relayWebSocketUrl } from './settings';

/** What the session is doing. */
export type RemoteSessionState =
  /** Not running. */
  | 'off'
  /** Connecting, or waiting to reconnect. */
  | 'connecting'
  /** Connected, and the relay greeted us. */
  | 'online'
  /** Stopped by a failure that retrying cannot fix. */
  | 'error';

/**
 * The context key that holds the window's {@link RemoteSessionState}.
 *
 * Published by the status-bar item and read by the `enablement` clauses of
 * the Remote Control commands in `package.json` (design doc §15.20). It lives
 * here, beside the states it holds, so that tests of the manifest can read it
 * without loading the `vscode` module.
 */
export const REMOTE_STATE_CONTEXT_KEY = 'sqoweWingman.remote.state';

/**
 * A failure that ends the session.
 *
 * None of these is retried: each one needs the user (or the operator of the
 * relay) to do something first.
 */
export type RemoteFatalReason =
  /** No relay is configured — the setting is empty or unusable. */
  | 'no-relay-url'
  /** The relay refused the token. */
  | 'unauthorized'
  /** The relay is older than the contract this extension speaks. */
  | 'old-relay';

/** What the session reports. */
export interface RemoteSessionEvents {
  /** The session's state changed. `detail` carries the reason, when there is one. */
  onStateChange?: (state: RemoteSessionState, detail?: string) => void;
  /** The session ended for good. */
  onFatal?: (reason: RemoteFatalReason, detail?: string) => void;
  /** A device sent a frame for a room. */
  onFrame?: (room: string, device: string | undefined, ct: string) => void;
  /** A device attached to a room. */
  onDeviceJoined?: (room: string, device: string) => void;
  /** A device detached from a room. */
  onDeviceLeft?: (room: string, device: string) => void;
  /** The phone that is pairing sent a frame on the pairing channel. */
  onPairFrame?: (pairId: string, ct: string) => void;
}

/** How the session is set up. */
export interface RemoteSessionOptions {
  /** The machine this window belongs to — created once, kept in a file (`machine-id.ts`). */
  machineId: string;
  /** The base URL of the user's own relay. */
  relayUrl: string;
  /** The relay token. */
  token: string;
  /**
   * The device ids to announce on every connection.
   *
   * `undefined` means the list is **not known**: nothing is announced, and
   * the relay keeps the list it has. Announcing an empty list instead would
   * drop every paired phone.
   */
  devices?: () => readonly string[] | undefined;
  /** The room id — injected by the tests; a random one otherwise. */
  roomId?: string;
  /** The first delay between two attempts, in milliseconds. */
  backoffBaseMs?: number;
  /** The longest delay between two attempts, in milliseconds. */
  backoffCapMs?: number;
  /** How long to wait for the relay's greeting. */
  welcomeTimeoutMs?: number;
  /** How long the WebSocket handshake may take. */
  handshakeTimeoutMs?: number;
  /** How often the host pings the relay. */
  heartbeatIntervalMs?: number;
  /** How long the relay has to answer a ping before the connection is dead. */
  heartbeatTimeoutMs?: number;
  /**
   * The device list was sent to the relay — the ids it was told.
   *
   * The relay's list is the truth about what the relay allows, and it is
   * only known from a list that was **sent**.
   */
  onAnnounced?: (devices: readonly string[]) => void;
  /** The jitter source — injected so that the tests are deterministic. */
  random?: () => number;
  /** The client factory — injected by the tests. */
  clientFactory?: (options: RelayClientOptions) => RelayClient;
  events?: RemoteSessionEvents;
  /** Where the session's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/** The first delay between two attempts, in milliseconds. */
export const REMOTE_BACKOFF_BASE_MS = 1_000;
/** The longest delay between two attempts, in milliseconds. */
export const REMOTE_BACKOFF_CAP_MS = 60_000;

/**
 * How long to wait before the next attempt.
 *
 * Exponential, with a cap, and with jitter: many windows of one developer
 * reconnecting at once after a network change would otherwise hit the relay
 * in lockstep, which is exactly what its rate limit is there to refuse.
 *
 * The jitter only ever shortens the wait, so the cap stays a cap.
 */
export function backoffDelay(
  attempt: number,
  baseMs: number,
  capMs: number,
  random: () => number,
): number {
  const grown = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  const jittered = grown * (0.5 + random() * 0.5);
  return Math.max(1, Math.round(jittered));
}

/** A room id: random, and short enough for the relay's id limit. */
export function newRoomId(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The window's Remote Control connection.
 *
 * The session is the only thing that talks to the relay on the host's behalf;
 * everything it learns is passed on as an event.
 */
export class RemoteSession {
  private readonly _options: RemoteSessionOptions;
  private _client?: RelayClient;
  private _timer?: ReturnType<typeof setTimeout>;
  private _attempt = 0;
  private _state: RemoteSessionState = 'off';
  private _fatal?: RemoteFatalReason;
  private readonly _roomId: string;
  /** The watchers of the session's state. */
  private readonly _stateListeners = new Set<(state: RemoteSessionState) => void>();

  constructor(options: RemoteSessionOptions) {
    this._options = options;
    this._roomId = options.roomId ?? newRoomId();
  }

  /** The room this window opens. Stable for the window's whole life. */
  public get roomId(): string {
    return this._roomId;
  }

  /** What the session is doing. */
  public get state(): RemoteSessionState {
    return this._state;
  }

  /** Whether the session is running at all. */
  public get running(): boolean {
    return this._state !== 'off' && this._state !== 'error';
  }

  /**
   * Start the session.
   *
   * Does nothing when it is already running. A session that **failed** is
   * started again: the failure was the relay's revision, or a token the user
   * has since corrected, and a new attempt is exactly what is wanted.
   */
  public start(): void {
    if (this._state === 'connecting' || this._state === 'online') return;
    this._fatal = undefined;
    this._attempt = 0;
    this._connect();
  }

  /**
   * Stop the session and close the connection.
   *
   * The room is closed at the relay, so the phone sees the window go offline
   * at once rather than when the socket happens to die.
   */
  public stop(): void {
    this._clearTimer();
    const client = this._client;
    this._client = undefined;
    if (client) {
      try {
        client.close();
      } catch (err) {
        this._log(`closing the relay connection failed: ${String(err)}`);
      }
    }
    this._setState('off');
  }

  /** Release everything the session holds. */
  public dispose(): void {
    this.stop();
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private _connect(): void {
    const url = relayWebSocketUrl(this._options.relayUrl, this._options.machineId);
    if (url === null) {
      this._fail('no-relay-url');
      return;
    }

    const client = (this._options.clientFactory ?? ((o) => new RelayClient(o)))({
      url,
      token: this._options.token,
      machine: this._options.machineId,
      room: this._roomId,
      devices: this._options.devices ?? (() => []),
      events: {
        onWelcome: (rev) => {
          if (this._client !== client) return; // a stale client
          this._onWelcome(rev);
        },
        onFrame: (room, device, ct) => {
          if (this._client !== client) return;
          this._options.events?.onFrame?.(room, device, ct);
        },
        onDeviceJoined: (room, device) => {
          if (this._client !== client) return;
          this._options.events?.onDeviceJoined?.(room, device);
        },
        onDeviceLeft: (room, device) => {
          if (this._client !== client) return;
          this._options.events?.onDeviceLeft?.(room, device);
        },
        onPairFrame: (pairId, ct) => {
          if (this._client !== client) return;
          this._options.events?.onPairFrame?.(pairId, ct);
        },
        onClosed: (info) => {
          if (this._client !== client) return; // a stale client
          this._onClosed(info);
        },
      },
      log: (line) => this._log(line),
      ...(this._options.welcomeTimeoutMs !== undefined
        ? { welcomeTimeoutMs: this._options.welcomeTimeoutMs }
        : {}),
      ...(this._options.handshakeTimeoutMs !== undefined
        ? { handshakeTimeoutMs: this._options.handshakeTimeoutMs }
        : {}),
      ...(this._options.heartbeatIntervalMs !== undefined
        ? { heartbeatIntervalMs: this._options.heartbeatIntervalMs }
        : {}),
      ...(this._options.heartbeatTimeoutMs !== undefined
        ? { heartbeatTimeoutMs: this._options.heartbeatTimeoutMs }
        : {}),
      ...(this._options.onAnnounced ? { onAnnounced: this._options.onAnnounced } : {}),
    });

    this._setState('connecting');
    this._client = client;
    try {
      client.connect();
    } catch (err) {
      // The socket could not even be opened. That is a transient failure, so
      // it is retried like any other — but the session must not be left
      // "connecting" with nothing behind it.
      this._log(`the connection could not be opened: ${String(err)}`);
      this._client = undefined;
      this._scheduleReconnect('error');
    }
  }

  private _send(envelope: RelayEnvelope): boolean {
    return this._client?.send(envelope) ?? false;
  }

  /**
   * Watch the session's state.
   *
   * The state is a fact about the connection, and something that has to be
   * waited for: the pairing channel can only be announced when the relay
   * connection is up.
   */
  public onStateChange(listener: (state: RemoteSessionState) => void): { dispose(): void } {
    this._stateListeners.add(listener);
    return {
      dispose: () => {
        this._stateListeners.delete(listener);
      },
    };
  }

  /**
   * Resolve when the session is online.
   *
   * Returns false when it did not happen in time — the connection may be
   * down, or the relay may be refusing it. A caller that has to announce
   * something at the relay waits for this: a frame sent on a socket that is
   * not open is lost, and the relay would never learn of it.
   */
  public async whenOnline(timeoutMs = 15_000): Promise<boolean> {
    if (this._state === 'online') return true;
    // The session is already over: waiting for it to come online would leave
    // the caller hanging for no reason.
    if (this._state === 'off' || this._state === 'error') return false;
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        subscription.dispose();
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      const subscription = this.onStateChange((state) => {
        if (state === 'online') {
          clearTimeout(timer);
          subscription.dispose();
          resolve(true);
          return;
        }
        // The session is over — stopped, or failed. Waiting for it to come
        // online would leave the caller hanging for no reason.
        if (state === 'off' || state === 'error') {
          clearTimeout(timer);
          subscription.dispose();
          resolve(false);
        }
      });
    });
  }

  /**
   * Open a pairing channel at the relay.
   *
   * The channel lives as long as **this connection**: the relay forgets a
   * window's pairing channels when the connection that announced them goes,
   * and tells a page that comes looking for one that the code is gone. So a
   * channel is never announced again on the next connection — the pairing
   * ends its attempts when the connection drops instead
   * (`PairingManager.onConnectionLost`).
   */
  public openPairingChannel(pairId: string): boolean {
    return this._send({
      op: 'pairOpen',
      machine: this._options.machineId,
      pairId,
    });
  }

  /** Close a pairing channel at the relay. */
  public closePairingChannel(pairId: string): boolean {
    return this._send({ op: 'pairClose', pairId });
  }

  /** Send a frame on a pairing channel. */
  public sendPairFrame(pairId: string, ct: string): boolean {
    return this._send({ op: 'pairFrame', pairId, ct });
  }

  /**
   * Announce the device list to the relay again.
   *
   * `devices` is the list to announce — the exact snapshot the caller took.
   * Without it the client's own list is read, which is right for the
   * announcement on a new connection and wrong for anything that follows an
   * await: the list may have changed in the meantime, and the relay would
   * be told a list the caller never looked at.
   */
  public announceDevices(devices?: readonly string[]): boolean {
    return this._client?.announceDevices(devices) ?? false;
  }

  /**
   * Send a sealed frame to one phone.
   *
   * The host names the device it is sending to, inside its own room: the
   * relay refuses a frame for a room the window does not own, and one for a
   * device that is not connected (protocol.md, rule 8).
   */
  public sendFrame(device: string, ct: string): boolean {
    return this._send({ op: 'frame', room: this._roomId, device, ct });
  }

  /**
   * The relay greeted us.
   *
   * A revision older than the one this extension needs means the relay cannot
   * serve the contract: the connection is closed and the session ends, rather
   * than half-working.
   *
   * Only a session that is connecting can come online — a greeting that
   * arrives after the session was stopped, or after it failed, must not
   * resurrect it.
   */
  private _onWelcome(rev: number): void {
    if (this._state !== 'connecting') return;
    if (relayIsTooOld(rev)) {
      this._fail('old-relay', `the relay speaks revision ${rev}`);
      return;
    }
    this._attempt = 0;
    this._setState('online');
  }

  /**
   * The connection ended.
   *
   * A failure that retrying cannot fix ends the session; everything else
   * waits and tries again, with the room id unchanged.
   */
  private _onClosed(info: RelayCloseInfo): void {
    this._client = undefined;
    if (this._fatal !== undefined) return; // already reported
    if (this._state === 'off') return; // we closed it ourselves

    switch (info.reason) {
      case 'unauthorized':
        this._fail('unauthorized', info.message);
        return;
      case 'no-welcome':
        this._fail('old-relay', info.message);
        return;
      case 'stopped':
        return;
      default:
        this._scheduleReconnect(info.reason);
        return;
    }
  }

  /** Wait, then try again with the same room. */
  private _scheduleReconnect(reason: RelayCloseInfo['reason']): void {
    const base = this._options.backoffBaseMs ?? REMOTE_BACKOFF_BASE_MS;
    const cap = this._options.backoffCapMs ?? REMOTE_BACKOFF_CAP_MS;
    const random = this._options.random ?? Math.random;
    let delay = backoffDelay(this._attempt, base, cap, random);
    this._attempt += 1;
    // A rate-limited refusal is the relay saying "not now" — it means the
    // address is over its limit, so the next attempt waits considerably
    // longer than the ordinary backoff.
    if (reason === 'rate-limited') delay *= 4;
    this._log(
      `the relay connection ended (${reason}) — retrying in ${Math.round(delay)} ms`,
    );
    this._setState('connecting', reason);
    this._timer = setTimeout(() => {
      this._timer = undefined;
      if (this._state === 'off' || this._fatal !== undefined) return;
      this._connect();
    }, delay);
    this._timer.unref?.();
  }

  /** End the session for good, and say why. */
  private _fail(reason: RemoteFatalReason, detail?: string): void {
    this._fatal = reason;
    this._clearTimer();
    const client = this._client;
    this._client = undefined;
    if (client) {
      try {
        client.close();
      } catch {
        // The connection is going away anyway.
      }
    }
    this._setState('error', reason);
    this._options.events?.onFatal?.(reason, detail);
  }

  private _setState(state: RemoteSessionState, detail?: string): void {
    if (this._state === state) return;
    this._state = state;
    this._options.events?.onStateChange?.(state, detail);
    for (const listener of [...this._stateListeners]) {
      try {
        listener(state);
      } catch {
        // A listener that throws must not stop the others.
      }
    }
  }

  private _clearTimer(): void {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
    }
  }

  private _log(line: string): void {
    this._options.log?.(line);
  }
}
