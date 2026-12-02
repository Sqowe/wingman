/**
 * The phone's half of a session with its computer.
 *
 * A paired phone holds a device key, and the relay knows its device id. The
 * page opens **one** connection to the relay's device endpoint; the relay
 * tells it which windows of the machine are online (`rooms`), and the page
 * runs one encrypted session with each of them (design doc §5.3, §5.4). The
 * host's half is `src/remote/device-session.ts`.
 *
 * For each room:
 *
 * 1. **page → host**, in the clear: `{v, device, nD}`.
 * 2. **host → page**, in the clear: `{nH, proof}`. The page derives the
 *    session key and opens the proof — only the host that holds the device
 *    key can have sealed it, so a page that cannot open it has not reached
 *    its computer, and says so.
 * 3. The page's first sealed frame is `hello`; the host answers `helloReply`
 *    — the room's name and the UI of the installed extension — and sends the
 *    UI itself when the page does not have that one.
 * 4. From then on the room is **listed**: the host sends it nothing but
 *    question cards until the page asks for the room with `catchup` (§6.3).
 *
 * ## One greeting at a time
 *
 * A page with nothing cached would be sent the UI by every window it greets
 * — the same few hundred kilobytes, once per window. So the rooms greet the
 * host **one after another**: the first greeting brings the UI, the page
 * keeps it, and every greeting after it says "I have this one" (`cachedUi`).
 *
 * ## What the page owns, and what it passes on
 *
 * This module handles the protocol's own messages — the handshake, the
 * greeting, the bundle, the parts, the version notices, the revocation. The
 * host's messages for the UI (`hostMessage`, `hostBatch`) are passed on as
 * they are, and so is any inner message this build does not know: the
 * loader that runs this code is served by the relay and is updated rarely,
 * while the UI comes from the extension — so whatever a later extension adds
 * reaches the UI without a new loader. The UI applies the allow-list
 * (`remote-allow-list.ts`); this module is a pipe.
 */

import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  REMOTE_PROTOCOL_VERSION,
  RemoteCryptoError,
  base64Decode,
  base64Encode,
  frameAad,
  fromUtf8,
  openFrame,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';
import {
  buildHandshakeInit,
  decodeNonce,
  deriveHandshakeSessionKey,
  isOpenHandshakeFrame,
  openHandshakeProof,
} from './remote-handshake';
import {
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  type RemoteBundle,
  type RemoteHelloReply,
  type RemoteInnerMessage,
  type RemoteVersionNotice,
} from './remote-messages';
import { PartJoiner, messageToPlaintexts } from './remote-parts';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  isFrameWithinLimit,
} from './remote-envelope';
import {
  deviceChannelUrl,
  phoneBackoffMs,
  type PhoneSocket,
  type PhoneSocketFactory,
} from './remote-phone-link';
import type { RemoteUiExpectation } from './remote-ui-container';

// ─── What the page is told ───────────────────────────────────────────────────

/** Why a room cannot be used. */
export interface RoomProblem {
  /**
   * `update-relay`, `update-extension` and `protocol-mismatch` are the host's
   * own notices; `not-the-host` is a proof that did not open; `no-answer` is
   * a greeting that was not answered in time; `broken` is anything else the
   * protocol does not allow.
   */
  code: RemoteVersionNotice['code'] | 'not-the-host' | 'no-answer' | 'broken';
  /** A sentence the user can act on. */
  message: string;
}

/** One window of the computer, as the page knows it. */
export interface RoomInfo {
  room: string;
  /** The window's name — its folder — once the greeting has been answered. */
  name?: string;
  /** `connecting` until the greeting has been answered and the UI is kept. */
  state: 'connecting' | 'ready' | 'failed';
  /** The version of the extension in that window. */
  uiVersion?: string;
  /** The hash of that extension's UI. */
  uiHash?: string;
  problem?: RoomProblem;
}

/** The page's connection to the relay. */
export type DeviceClientState =
  | { kind: 'connecting' }
  /** Connected; the rooms are being greeted. */
  | { kind: 'online' }
  /** The computer has no window online (`4503`); the page tries again. */
  | { kind: 'offline'; retryInMs: number }
  /** The connection dropped; the page tries again. */
  | { kind: 'reconnecting'; retryInMs: number }
  /**
   * The phone is not paired any more — the relay refused it (`4403`) or the
   * host said it was revoked. The page stops for good: its key is no use.
   */
  | { kind: 'unpaired'; reason: 'not-paired' | 'revoked' }
  | { kind: 'stopped' };

/** What the client reports. */
export interface DeviceClientEvents {
  onState?(state: DeviceClientState): void;
  /** The rooms, after any change to any of them. */
  onRooms?(rooms: readonly RoomInfo[]): void;
  /**
   * Host messages of a room, in the order they came: the payloads of
   * `hostMessage` and `hostBatch`, unchanged.
   */
  onHostMessages?(room: string, messages: readonly Record<string, unknown>[]): void;
  /** An inner message this page does not handle itself. */
  onOther?(room: string, message: Record<string, unknown>): void;
}

/** How the client is set up. */
export interface DeviceClientOptions {
  crypto: RemoteCrypto;
  connect: PhoneSocketFactory;
  /** The relay's WebSocket address — `relayWebSocketBase` of the page. */
  relayBase: string;
  machine: string;
  deviceId: string;
  /** The device key: a non-extractable `CryptoKey` on the phone. */
  deviceKey: RemoteCryptoKey | Uint8Array;
  /** The loader's own version, which the host checks (§5.3, step 4). */
  loaderVersion: string;
  /** The hash of the UI the page keeps — read before every greeting. */
  cachedUi: () => Promise<string | undefined>;
  /**
   * The host sent its UI: check it and keep it.
   *
   * `true` when it was kept. A bundle that does not check out is not kept,
   * and the room cannot be shown.
   */
  keepBundle: (bundle: RemoteBundle, expected: RemoteUiExpectation) => Promise<boolean>;
  /** Whether the page is on screen when it greets a room. */
  visible: boolean;
  events?: DeviceClientEvents;
  /** The wait before a reconnect, doubling up to the cap. */
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** The wait while the computer is offline. */
  offlineBaseMs?: number;
  offlineCapMs?: number;
  /** How long the host may take to answer the opening of a session. */
  handshakeTimeoutMs?: number;
  /** How long a greeting may take, the UI included. */
  greetingTimeoutMs?: number;
  /** The wait before a room whose session broke is greeted again. */
  roomRetryMs?: number;
  random?: () => number;
  log?: (line: string) => void;
}

/**
 * The inner message types this module knows — the rest are passed on.
 *
 * `pushQuery` and `pushStatus` (stage 6) are deliberately **not** here: they
 * are the UI's business, and the loader that is already in the users' relays
 * (version 1) does not know them either — it passes them on as it passes
 * every type it does not know. Keeping them out keeps this build and that
 * one doing the same thing, so the relays need no update for push.
 */
const KNOWN_INNER_TYPES: ReadonlySet<string> = new Set<RemoteInnerMessage['t']>([
  'hello',
  'helloReply',
  'bundle',
  'part',
  'catchup',
  'visibility',
  'pushSubscribe',
  'pushUnsubscribe',
  'versionNotice',
  'deviceRevoked',
  'hostMessage',
  'hostBatch',
  'clientMessage',
]);

/**
 * The inner messages the UI may send through {@link DeviceClient.sendInner}.
 *
 * The rest of the known ones belong to this module (`hello`, `catchup`,
 * `visibility`, `part`), to the host, or have a call of their own
 * (`clientMessage` — {@link DeviceClient.sendClient}). A type this build
 * does not know is the UI's, and goes through.
 */
const UI_INNER_TYPES: ReadonlySet<string> = new Set(['pushSubscribe', 'pushUnsubscribe']);

const DEFAULT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_BACKOFF_CAP_MS = 30_000;
const DEFAULT_OFFLINE_BASE_MS = 5_000;
const DEFAULT_OFFLINE_CAP_MS = 60_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_GREETING_TIMEOUT_MS = 45_000;
const DEFAULT_ROOM_RETRY_MS = 5_000;

/** How many earlier openings of a room a late answer is recognised for. */
const MAX_OLDER_NONCES = 4;

// ─── The client ──────────────────────────────────────────────────────────────

/**
 * The page's connection to its computer, and its sessions with the windows.
 *
 * `start()` once; `stop()` when the page is done with it.
 */
export class DeviceClient {
  private readonly _options: DeviceClientOptions;
  private _socket: PhoneSocket | undefined;
  /** Each connection has a number; a handler of an older one does nothing. */
  private _connection = 0;
  private _attempt = 0;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _state: DeviceClientState = { kind: 'stopped' };
  private readonly _rooms = new Map<string, RoomSession>();
  /** The order the relay listed the rooms in. */
  private _roomOrder: string[] = [];
  /** The greetings wait for each other: the end of the last one. */
  private _greetingLock: Promise<void> = Promise.resolve();
  private _visible: boolean;
  private _stopped = true;
  private _openRoom: string | undefined;

  constructor(options: DeviceClientOptions) {
    this._options = options;
    this._visible = options.visible;
  }

  /** The page's connection, as it is now. */
  public get state(): DeviceClientState {
    return this._state;
  }

  /** The windows of the computer, in the relay's order. */
  public rooms(): RoomInfo[] {
    const out: RoomInfo[] = [];
    for (const room of this._roomOrder) {
      const session = this._rooms.get(room);
      if (session) out.push(session.info());
    }
    return out;
  }

  public start(): void {
    if (!this._stopped || this._state.kind === 'unpaired') return;
    this._stopped = false;
    this._connect();
  }

  public stop(): void {
    if (this._stopped) return;
    this._stopped = true;
    this._teardown();
    // A listener told that the rooms went may have started the client
    // again: it is running, not stopped.
    if (!this._stopped) return;
    this._setState({ kind: 'stopped' });
  }

  /**
   * Try again now, rather than when the wait ends — the network came back,
   * or the page came back on screen.
   */
  public reconnectNow(): void {
    if (this._stopped || this._retryTimer === undefined) return;
    clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    this._attempt = 0;
    this._connect();
  }

  /** The room the page has open — the one whose messages it is sent. */
  public get openRoomId(): string | undefined {
    return this._openRoom;
  }

  /**
   * Open a room — or none.
   *
   * The open room is asked for with `catchup` (§6.3): now when its session
   * is ready, and **again every time its session starts over** — a new
   * handshake is a new connection for the host, which holds the room back
   * from it until it is asked again. The room that was open before stops
   * being sent: its session starts over, and the host lists it, as it lists
   * every room the page has not opened.
   */
  public openRoom(room: string | undefined): void {
    const previous = this._openRoom;
    if (previous === room) return;
    this._openRoom = room;
    if (previous !== undefined) this._rooms.get(previous)?.restart();
    if (room !== undefined) this._rooms.get(room)?.opened();
  }

  /** Send a message of the UI to a room's host — a `WebviewMessage`. */
  public sendClient(room: string, message: Record<string, unknown>): Promise<boolean> {
    if (typeof message['type'] !== 'string') return Promise.resolve(false);
    return this._sendTo(room, { t: 'clientMessage', message });
  }

  /**
   * Send an inner message of the UI's own — a push subscription, or a type
   * a later extension added. The protocol's own messages are refused.
   */
  public sendInner(room: string, message: Record<string, unknown>): Promise<boolean> {
    const t = message['t'];
    if (typeof t !== 'string') return Promise.resolve(false);
    if (KNOWN_INNER_TYPES.has(t) && !UI_INNER_TYPES.has(t)) return Promise.resolve(false);
    return this._sendTo(room, message as unknown as RemoteInnerMessage);
  }

  /** The page went on or off screen: every room that has been greeted is told. */
  public setVisible(visible: boolean): void {
    if (visible === this._visible) return;
    this._visible = visible;
    for (const session of this._rooms.values()) session.visibilityChanged(visible);
  }

  // ─── For the room sessions ────────────────────────────────────────────────

  /** @internal */
  public get options(): DeviceClientOptions {
    return this._options;
  }

  /** @internal */
  public get visible(): boolean {
    return this._visible;
  }

  /** @internal Send a frame for a room on the current connection. */
  public sendFrame(connection: number, room: string, bytes: Uint8Array): boolean {
    if (connection !== this._connection || !this._socket) return false;
    const ct = base64Encode(bytes);
    if (!isFrameWithinLimit(ct)) {
      this._log(`a frame for ${room} is larger than the relay carries`);
      return false;
    }
    try {
      return this._socket.send(encodeRelayEnvelope({ op: 'frame', room, ct }));
    } catch (err) {
      this._log(`a frame could not be sent: ${String(err)}`);
      return false;
    }
  }

  /**
   * @internal Wait for the turn to greet. The returned function ends the
   * turn; it must be called exactly once, whatever happens.
   */
  public async greetingTurn(): Promise<() => void> {
    let release!: () => void;
    const previous = this._greetingLock;
    this._greetingLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      release();
    };
  }

  /** @internal A room's information changed. */
  public roomsChanged(): void {
    this._options.events?.onRooms?.(this.rooms());
  }

  /** @internal The host said this phone is revoked. */
  public revoked(): void {
    this._unpair('revoked');
  }

  /** @internal */
  public log(line: string): void {
    this._log(line);
  }

  // ─── The connection ───────────────────────────────────────────────────────

  private _connect(): void {
    if (this._stopped) return;
    const connection = ++this._connection;
    this._setState({ kind: 'connecting' });
    // A listener may have stopped the client on hearing that: no socket is
    // opened that nothing would close.
    if (this._stopped || connection !== this._connection) return;
    const url = deviceChannelUrl(
      this._options.relayBase,
      this._options.machine,
      this._options.deviceId,
    );
    try {
      this._socket = this._options.connect(url, {
        onOpen: () => {
          if (connection !== this._connection) return;
          this._setState({ kind: 'online' });
        },
        onMessage: (text) => {
          if (connection === this._connection) this._onText(connection, text);
        },
        onClose: (code) => {
          if (connection === this._connection) this._onClose(code);
        },
      });
    } catch (err) {
      this._log(`the relay could not be reached: ${String(err)}`);
      this._onClose(1006);
    }
  }

  private _onText(connection: number, text: string): void {
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok) {
      this._log(`an envelope that does not parse: ${parsed.reason}`);
      return;
    }
    const envelope = parsed.envelope;
    switch (envelope.op) {
      case 'rooms':
        // A connection that has its rooms works: the next drop starts the
        // wait from the beginning.
        this._attempt = 0;
        this._setRooms(connection, envelope.rooms);
        return;
      case 'frame': {
        const session = this._rooms.get(envelope.room);
        if (!session) {
          this._log(`a frame for a room that is not listed: ${envelope.room}`);
          return;
        }
        session.onFrame(envelope.ct);
        return;
      }
      default:
        this._log(`an envelope a phone is not sent: ${envelope.op}`);
    }
  }

  private _setRooms(connection: number, rooms: readonly string[]): void {
    const listed = new Set(rooms);
    for (const [room, session] of this._rooms) {
      if (listed.has(room)) continue;
      // The window went away, or went offline for a moment: when it comes
      // back it is a new session (§5.4).
      session.close();
      this._rooms.delete(room);
    }
    for (const room of rooms) {
      if (this._rooms.has(room)) continue;
      const session = new RoomSession(this, connection, room);
      this._rooms.set(room, session);
      session.start();
    }
    this._roomOrder = rooms.slice();
    this.roomsChanged();
  }

  private _onClose(code: number): void {
    // The connection that closed. A listener told of the change below may
    // stop the client — and start it again: the close then belongs to a
    // connection that is gone, and must not arm a retry beside the new one.
    const connection = this._connection;
    const current = (): boolean => !this._stopped && connection === this._connection;
    this._socket = undefined;
    this._closeRooms();
    if (!current()) return;
    if (code === RELAY_CLOSE_NOT_PAIRED) {
      this._unpair('not-paired');
      return;
    }
    const offline = code === RELAY_CLOSE_MACHINE_OFFLINE;
    const random = this._options.random ?? Math.random;
    const wait = offline
      ? phoneBackoffMs(
          this._attempt,
          this._options.offlineBaseMs ?? DEFAULT_OFFLINE_BASE_MS,
          this._options.offlineCapMs ?? DEFAULT_OFFLINE_CAP_MS,
          random,
        )
      : phoneBackoffMs(
          this._attempt,
          this._options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS,
          this._options.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS,
          random,
        );
    this._attempt += 1;
    this._setState(offline ? { kind: 'offline', retryInMs: wait } : { kind: 'reconnecting', retryInMs: wait });
    // A listener may have stopped the client on hearing that, or stopped it
    // and started it again.
    if (!current()) return;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = undefined;
      this._connect();
    }, wait);
  }

  private _unpair(reason: 'not-paired' | 'revoked'): void {
    if (this._state.kind === 'unpaired') return;
    this._stopped = true;
    this._teardown();
    this._setState({ kind: 'unpaired', reason });
  }

  /** Close the connection and every session on it. */
  private _teardown(): void {
    this._connection += 1;
    if (this._retryTimer !== undefined) clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    const socket = this._socket;
    this._socket = undefined;
    this._closeRooms();
    try {
      socket?.close(1000, 'the page is done');
    } catch {
      // The connection is gone already.
    }
  }

  private _closeRooms(): void {
    for (const session of this._rooms.values()) session.close();
    const had = this._rooms.size > 0;
    this._rooms.clear();
    this._roomOrder = [];
    // A new connection greets from the beginning; the old greetings release
    // their own turns as they close.
    this._greetingLock = Promise.resolve();
    if (had) this.roomsChanged();
  }

  private _sendTo(room: string, message: RemoteInnerMessage): Promise<boolean> {
    const session = this._rooms.get(room);
    if (!session) return Promise.resolve(false);
    return session.sendWhenReady(message);
  }

  private _setState(state: DeviceClientState): void {
    this._state = state;
    this._options.events?.onState?.(state);
  }

  private _log(line: string): void {
    this._options.log?.(`[device] ${line}`);
  }
}

// ─── One room ────────────────────────────────────────────────────────────────

type RoomPhase =
  /** The opening went out; the host's answer has not come. */
  | 'handshake'
  /** The key is derived; the room waits for its turn to greet. */
  | 'turn'
  /** `hello` went out; the answer has not come. */
  | 'greeting'
  /** The answer came; the UI it named is on its way. */
  | 'bundle'
  | 'ready'
  | 'failed'
  | 'closed';

/** The page's session with one window. */
class RoomSession {
  private _phase: RoomPhase = 'handshake';
  private _key: RemoteCryptoKey | undefined;
  private _nonce: Uint8Array | undefined;
  /**
   * The nonces of the openings before the current one, newest first.
   *
   * An opening the host was slow to answer is followed by a new one; the
   * host answers both, and the answer to the old one may arrive while the
   * page waits for the new one's. It is recognised by these and let go —
   * rather than taken for a host that cannot prove who it is.
   */
  private _olderNonces: Uint8Array[] = [];
  private _sendCounter = 0;
  private _receiveCounter = 0;
  private _partCounter = 0;
  private _joiner = new PartJoiner();
  /** The frames of the session are handled one after another. */
  private _receiveChain: Promise<void> = Promise.resolve();
  /** And sent one after another — a counter is spent in the order it was taken. */
  private _sendChain: Promise<unknown> = Promise.resolve();
  /** Each handshake of this room has a number; work of an older one does nothing. */
  private _generation = 0;
  private _reply: RemoteHelloReply | undefined;
  /** The hash the greeting said the page has. */
  private _cachedUi: string | undefined;
  private _helloSent = false;
  private _releaseTurn: (() => void) | undefined;
  /**
   * The deadline of the step the session waits on — the host's answer to the
   * opening, then the answer to the greeting. A session that waits for
   * nothing has none. The wait for the turn to greet has none of its own:
   * it ends with the greeting before it, which has its deadline.
   */
  private _deadline: ReturnType<typeof setTimeout> | undefined;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _problem: RoomProblem | undefined;
  /** Messages the UI sent before the greeting was answered. */
  private _waiting: Array<{ message: RemoteInnerMessage; done: (sent: boolean) => void }> = [];

  constructor(
    private readonly _client: DeviceClient,
    private readonly _connection: number,
    public readonly room: string,
  ) {}

  public info(): RoomInfo {
    const reply = this._reply;
    return {
      room: this.room,
      ...(reply?.roomName !== undefined ? { name: reply.roomName } : {}),
      state:
        this._phase === 'ready'
          ? 'ready'
          : this._phase === 'failed'
            ? 'failed'
            : 'connecting',
      ...(reply ? { uiVersion: reply.uiVersion, uiHash: reply.uiHash } : {}),
      ...(this._problem ? { problem: this._problem } : {}),
    };
  }

  /** Open the session: the handshake, in the clear. */
  public start(): void {
    if (this._phase === 'closed') return;
    // A greeting under way belongs to the session that is being replaced:
    // its turn is given back, and its timer stopped.
    this._endTurn();
    if (this._retryTimer !== undefined) clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    this._generation += 1;
    this._phase = 'handshake';
    this._key = undefined;
    // A new session gets queues of its own. What is still in the old ones
    // belongs to the session that is gone and does nothing when it runs —
    // and a step of it that never ends (a read of the page's storage that
    // never comes back) must not hold the new session's frames behind it.
    this._receiveChain = Promise.resolve();
    this._sendChain = Promise.resolve();
    this._sendCounter = 0;
    this._receiveCounter = 0;
    this._joiner = new PartJoiner();
    this._reply = undefined;
    this._helloSent = false;
    this._problem = undefined;
    const options = this._client.options;
    const init = buildHandshakeInit(options.crypto, options.deviceId, REMOTE_PROTOCOL_VERSION);
    if (this._nonce) {
      this._olderNonces = [this._nonce, ...this._olderNonces].slice(0, MAX_OLDER_NONCES);
    }
    this._nonce = init.nonce;
    // Every step the session waits on has a deadline, the first one too: a
    // host that never answers the opening must not leave the room
    // "connecting" for ever, and what the UI queued for it waiting with it.
    this._arm(options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS, ['handshake']);
    if (!this._client.sendFrame(this._connection, this.room, utf8(JSON.stringify(init.message)))) {
      this._broken('the opening could not be sent');
    }
  }

  /**
   * Arm the deadline of the step the session now waits on.
   *
   * It fires only while the session is still in one of `phases` of the same
   * generation; the room is then failed, and greeted again after a wait.
   */
  private _arm(ms: number, phases: readonly RoomPhase[]): void {
    this._clearDeadline();
    const generation = this._generation;
    this._deadline = setTimeout(() => {
      this._deadline = undefined;
      if (generation !== this._generation || !phases.includes(this._phase)) return;
      this._fail(
        { code: 'no-answer', message: 'The window did not answer in time.' },
        { retry: true },
      );
    }, ms);
  }

  /**
   * Start the session over: the page has left the room, and the host is to
   * stop sending it. What the UI asked to send to it is not sent.
   */
  public restart(): void {
    if (this._phase === 'closed') return;
    for (const waiting of this._waiting.splice(0)) waiting.done(false);
    this.start();
    this._client.roomsChanged();
  }

  /** The page opened this room: ask for it, now or once it is ready. */
  public opened(): void {
    if (this._phase === 'ready') void this._send({ t: 'catchup' });
  }

  public close(): void {
    if (this._phase === 'closed') return;
    this._phase = 'closed';
    this._generation += 1;
    this._endTurn();
    if (this._retryTimer !== undefined) clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    this._key = undefined;
    for (const waiting of this._waiting.splice(0)) waiting.done(false);
  }

  public onFrame(ct: string): void {
    const generation = this._generation;
    this._receiveChain = this._receiveChain.then(() => this._onFrame(generation, ct));
  }

  /** Send now when the room is ready; after the greeting when it will be. */
  public sendWhenReady(message: RemoteInnerMessage): Promise<boolean> {
    if (this._phase === 'ready') return this._send(message);
    if (this._phase === 'failed' || this._phase === 'closed') return Promise.resolve(false);
    return new Promise<boolean>((done) => {
      this._waiting.push({ message, done });
    });
  }

  public visibilityChanged(visible: boolean): void {
    // `hello` carried the state at the time; every change after it is said.
    if (!this._helloSent || this._phase === 'failed' || this._phase === 'closed') return;
    void this._send({ t: 'visibility', visible });
  }

  // ─── Receiving ────────────────────────────────────────────────────────────

  private async _onFrame(generation: number, ct: string): Promise<void> {
    if (generation !== this._generation || this._phase === 'closed') return;
    let bytes: Uint8Array;
    try {
      bytes = base64Decode(ct);
    } catch {
      this._client.log(`${this.room}: a frame that is not base64`);
      return;
    }
    try {
      if (this._phase === 'handshake') {
        await this._onChallenge(generation, bytes);
        return;
      }
      if (this._phase === 'failed') return;
      if (isOpenHandshakeFrame(bytes)) {
        // The host never opens a session itself: an open frame now is a
        // late answer to an earlier opening of this room. It carries
        // nothing the session acts on, so it is let go — breaking the
        // session over it would only send another opening, and earn
        // another late answer.
        this._client.log(`${this.room}: a late answer to an earlier opening — ignored`);
        return;
      }
      await this._onSealed(generation, bytes);
    } catch (err) {
      if (generation !== this._generation) return;
      const reason = err instanceof RemoteCryptoError ? err.message : String(err);
      this._broken(reason);
    }
  }

  private async _onChallenge(generation: number, bytes: Uint8Array): Promise<void> {
    if (!isOpenHandshakeFrame(bytes)) throw new Error('a sealed frame before the handshake');
    let raw: unknown;
    try {
      raw = JSON.parse(fromUtf8(bytes));
    } catch {
      throw new Error('the handshake answer is not JSON');
    }
    const parsed = parseRemoteHandshakeMessage(raw);
    if (!parsed.ok || !('nH' in parsed.message)) {
      throw new Error('the handshake answer is not the host\'s');
    }
    const hostNonce = decodeNonce(parsed.message.nH);
    if (!hostNonce || !this._nonce) throw new Error('the handshake answer carries no nonce');
    let proof: Uint8Array;
    try {
      proof = base64Decode(parsed.message.proof);
    } catch {
      throw new Error('the proof is not base64');
    }
    const options = this._client.options;
    const key = await deriveHandshakeSessionKey(
      options.crypto,
      options.deviceKey,
      this._nonce,
      hostNonce,
      this.room,
    );
    const genuine = await openHandshakeProof(options.crypto, key, this.room, options.deviceId, proof);
    if (generation !== this._generation) return;
    if (!genuine) {
      // A proof made for an earlier opening of this room is a late answer,
      // not a stranger: it is let go, and the page waits for the answer to
      // its current opening.
      if (await this._answersEarlierOpening(hostNonce, proof)) {
        if (generation === this._generation) {
          this._client.log(`${this.room}: a late answer to an earlier opening — ignored`);
        }
        return;
      }
      if (generation !== this._generation) return;
      // Only the host that holds this phone's key could have sealed the
      // proof. Trying again would not change that.
      this._fail({
        code: 'not-the-host',
        message: 'This window could not prove it is the computer this phone was paired with.',
      });
      return;
    }
    this._key = key;
    this._phase = 'turn';
    // The host answered: the wait for the turn has no deadline of its own —
    // the greeting before this one has its deadline, and the turn comes when
    // that greeting ends.
    this._clearDeadline();
    await this._greet(generation);
  }

  /** Whether a proof was made for one of this room's earlier openings. */
  private async _answersEarlierOpening(hostNonce: Uint8Array, proof: Uint8Array): Promise<boolean> {
    const options = this._client.options;
    for (const older of this._olderNonces) {
      const key = await deriveHandshakeSessionKey(
        options.crypto,
        options.deviceKey,
        older,
        hostNonce,
        this.room,
      );
      if (await openHandshakeProof(options.crypto, key, this.room, options.deviceId, proof)) {
        return true;
      }
    }
    return false;
  }

  /** Greet the host — when it is this room's turn. */
  private async _greet(generation: number): Promise<void> {
    const release = await this._client.greetingTurn();
    if (generation !== this._generation || this._phase !== 'turn') {
      release();
      return;
    }
    this._releaseTurn = release;
    const options = this._client.options;
    // The deadline starts with the turn: the turn holds every other room
    // back, so nothing in it — not even reading what the page keeps — may
    // take longer than a greeting may.
    this._arm(options.greetingTimeoutMs ?? DEFAULT_GREETING_TIMEOUT_MS, [
      'turn',
      'greeting',
      'bundle',
    ]);
    let cachedUi: string | undefined;
    try {
      cachedUi = await options.cachedUi();
    } catch (err) {
      this._client.log(`${this.room}: the kept UI could not be read: ${String(err)}`);
    }
    if (generation !== this._generation || this._phase !== 'turn') return;
    this._cachedUi = cachedUi;
    this._phase = 'greeting';
    this._helloSent = true;
    const sent = await this._send({
      t: 'hello',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      loaderVersion: options.loaderVersion,
      ...(cachedUi !== undefined ? { cachedUi } : {}),
      visible: this._client.visible,
    });
    if (!sent && generation === this._generation) this._broken('the greeting could not be sent');
  }

  private async _onSealed(generation: number, bytes: Uint8Array): Promise<void> {
    const key = this._key;
    if (!key) return;
    const options = this._client.options;
    // The counter moves before the await: the frames are handled one after
    // another, and each expects the next number.
    const counter = this._receiveCounter;
    this._receiveCounter += 1;
    const plaintext = await openFrame(
      options.crypto,
      key,
      counter,
      DIRECTION_HOST_TO_DEVICE,
      frameAad(this.room, options.deviceId),
      bytes,
    );
    if (generation !== this._generation) return;
    let raw: unknown;
    try {
      raw = JSON.parse(fromUtf8(plaintext));
    } catch {
      throw new Error('a message that is not JSON');
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('a message that is not an object');
    }
    const record = raw as Record<string, unknown>;
    const t = record['t'];
    if (typeof t === 'string' && !KNOWN_INNER_TYPES.has(t) && !this._joiner.joining) {
      // A message a later extension added: the UI's business.
      if (this._phase === 'ready') options.events?.onOther?.(this.room, record);
      return;
    }
    const parsed = parseRemoteInnerMessage(raw);
    if (!parsed.ok) throw new Error(`a message that does not parse: ${parsed.reason}`);
    const joined = this._joiner.accept(parsed.message);
    if (joined.kind === 'pending') return;
    if (joined.kind === 'error') throw new Error(joined.reason);
    await this._onMessage(generation, joined.message);
  }

  private async _onMessage(generation: number, message: RemoteInnerMessage): Promise<void> {
    const events = this._client.options.events;
    switch (message.t) {
      case 'helloReply':
        this._onHelloReply(message);
        return;

      case 'bundle':
        await this._onBundle(generation, message);
        return;

      case 'versionNotice':
        // The host closes the session after it; nothing will change until
        // one of the two ends is updated.
        this._fail({ code: message.code, message: message.message });
        return;

      case 'deviceRevoked':
        this._client.revoked();
        return;

      case 'hostMessage':
        events?.onHostMessages?.(this.room, [message.message as Record<string, unknown>]);
        return;

      case 'hostBatch':
        events?.onHostMessages?.(this.room, message.messages as Record<string, unknown>[]);
        return;

      default:
        this._client.log(`${this.room}: a message only a phone sends: ${message.t}`);
    }
  }

  private _onHelloReply(reply: RemoteHelloReply): void {
    if (this._phase !== 'greeting') throw new Error('an answer to a greeting that was not made');
    if (reply.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
      this._fail({
        code: 'protocol-mismatch',
        message: 'This phone and this window speak different protocols.',
      });
      return;
    }
    if (reply.room !== this.room) throw new Error('the answer names another window');
    this._reply = reply;
    // The host sends its UI only when the greeting did not name it.
    if (this._cachedUi !== undefined && this._cachedUi === reply.uiHash) {
      this._ready();
      return;
    }
    this._phase = 'bundle';
    this._client.roomsChanged();
  }

  private async _onBundle(generation: number, bundle: RemoteBundle): Promise<void> {
    const reply = this._reply;
    if (this._phase !== 'bundle' || !reply) throw new Error('a UI that was not announced');
    let kept = false;
    try {
      kept = await this._client.options.keepBundle(bundle, {
        uiHash: reply.uiHash,
        uiBytes: reply.uiBytes,
      });
    } catch (err) {
      this._client.log(`${this.room}: the UI could not be kept: ${String(err)}`);
    }
    if (generation !== this._generation) return;
    if (!kept) {
      this._fail({
        code: 'broken',
        message: 'The window sent a page that did not check out.',
      });
      return;
    }
    this._ready();
  }

  private _ready(): void {
    this._phase = 'ready';
    this._clearDeadline();
    this._endTurn();
    // The open room is asked for on every new session: for the host, a new
    // handshake is a new connection, and it holds the room back until it is
    // asked (§6.3). The request goes before anything the UI queued — and
    // before the UI hears that the room is ready: a listener that sends the
    // moment it hears it must find the request already in the queue.
    if (this._client.openRoomId === this.room) void this._send({ t: 'catchup' });
    for (const waiting of this._waiting.splice(0)) {
      void this._send(waiting.message).then(waiting.done);
    }
    this._client.roomsChanged();
  }

  // ─── Sending ──────────────────────────────────────────────────────────────

  /**
   * Seal and send one message, after the ones before it.
   *
   * The counter is taken right before the seal, and the seals run one after
   * another: frames leave in the order of their counters, which is the order
   * the host expects (§5.3).
   */
  private _send(message: RemoteInnerMessage): Promise<boolean> {
    const generation = this._generation;
    const run = this._sendChain.then(() => this._sendNow(generation, message));
    this._sendChain = run.catch(() => false);
    return run.catch(() => false);
  }

  private async _sendNow(generation: number, message: RemoteInnerMessage): Promise<boolean> {
    if (generation !== this._generation) return false;
    const key = this._key;
    if (!key) return false;
    const options = this._client.options;
    let plaintexts: Uint8Array[];
    try {
      this._partCounter += 1;
      plaintexts = messageToPlaintexts(message, `p${this._partCounter}`);
    } catch (err) {
      this._client.log(`${this.room}: a message that cannot be sent: ${String(err)}`);
      return false;
    }
    for (const plaintext of plaintexts) {
      if (generation !== this._generation) return false;
      const counter = this._sendCounter;
      this._sendCounter += 1;
      let sealed: Uint8Array;
      try {
        sealed = await sealFrame(
          options.crypto,
          key,
          counter,
          DIRECTION_DEVICE_TO_HOST,
          frameAad(this.room, options.deviceId),
          plaintext,
        );
      } catch (err) {
        if (generation !== this._generation) return false;
        // The counter is spent and no frame carries it: the host would
        // refuse every frame after it. The session starts again (§5.3).
        this._broken(`a frame could not be sealed: ${String(err)}`);
        return false;
      }
      if (generation !== this._generation) return false;
      if (!this._client.sendFrame(this._connection, this.room, sealed)) {
        // The counter is spent and the host never sees the frame: the two
        // ends are out of step, and the session has to start again (§5.3).
        this._broken('a frame could not be sent');
        return false;
      }
    }
    return true;
  }

  // ─── Endings ──────────────────────────────────────────────────────────────

  /**
   * The session cannot go on as it is: start it again, after a wait — a new
   * handshake is a new session for the host as well (§5.3).
   */
  private _broken(reason: string): void {
    this._client.log(`${this.room}: ${reason} — the session starts again`);
    this._fail({ code: 'broken', message: 'The connection to this window broke.' }, { retry: true });
  }

  private _fail(problem: RoomProblem, options: { retry?: boolean } = {}): void {
    if (this._phase === 'closed') return;
    this._generation += 1;
    this._phase = 'failed';
    this._problem = problem;
    this._key = undefined;
    this._clearDeadline();
    this._endTurn();
    for (const waiting of this._waiting.splice(0)) waiting.done(false);
    // One wait at a time: a session is started again once, however many
    // ways it failed.
    if (this._retryTimer !== undefined) clearTimeout(this._retryTimer);
    this._retryTimer = undefined;
    this._client.roomsChanged();
    if (!options.retry) return;
    const wait = this._client.options.roomRetryMs ?? DEFAULT_ROOM_RETRY_MS;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = undefined;
      if (this._phase !== 'failed') return;
      this.start();
      this._client.roomsChanged();
    }, wait);
  }

  private _endTurn(): void {
    const release = this._releaseTurn;
    this._releaseTurn = undefined;
    release?.();
    this._clearDeadline();
  }

  private _clearDeadline(): void {
    if (this._deadline !== undefined) clearTimeout(this._deadline);
    this._deadline = undefined;
  }
}
