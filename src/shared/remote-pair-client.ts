/**
 * The page's half of the pairing — how a phone gets its device key.
 *
 * The host's half is `src/remote/pairing.ts`; the steps are the design's
 * (§5.2):
 *
 * 1. The page reads the machine and the secret out of the link's fragment
 *    (`parsePairingFragment`), works out the pairing id, and connects to the
 *    relay's pairing endpoint with it.
 * 2. It opens the channel in the clear — `{v, nP}` — and the host answers
 *    `{nH}`. Both derive `kPair = HKDF(s, nP‖nH, "wingman-pair-v1")`.
 * 3. The page sends its sealed `pairRequest {name}` and waits: VS Code asks
 *    the user to approve.
 * 4. The host answers `pairAccepted {machine, deviceId, deviceKey}` or
 *    `pairRejected {reason}`. On acceptance the page keeps the key — imported
 *    as a non-extractable key, stored — and **only then** answers
 *    `pairConfirmed {deviceId}`. The host keeps the device only once that
 *    arrives.
 *
 * **One request per code.** Until the request has gone out, a dropped
 * connection may be tried again with a fresh handshake; once it has, the
 * code is spent whatever happens, and a new attempt needs a new QR code.
 *
 * The page knows nothing about storage here: `keep` and `discard` are its
 * own (IndexedDB on the phone, a map in a test).
 */

import {
  RemoteCryptoError,
  base64Decode,
  base64Encode,
  derivePairKey,
  fromUtf8,
  openFrame,
  pairAad,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
  REMOTE_PROTOCOL_VERSION,
} from './remote-crypto';
import { decodeNonce, isOpenHandshakeFrame } from './remote-handshake';
import {
  isValidDeviceName,
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  type RemotePairMessage,
} from './remote-messages';
import {
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
  REMOTE_PAIR_LIFETIME_MS,
  buildPairInit,
  pairIdFromSecret,
} from './remote-pairing';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
} from './remote-envelope';
import { pairChannelUrl, type PhoneSocket, type PhoneSocketFactory } from './remote-phone-link';

/** Where the pairing is — for the page to say so. */
export type PairClientState =
  /** The channel is being opened. */
  | 'connecting'
  /** The request has gone out: VS Code is asking the user. */
  | 'waiting'
  /** The key has arrived and is being kept. */
  | 'keeping';

/** How the pairing ended. */
export type PairOutcome =
  /** The phone is paired: its key is kept, and the host has its confirmation. */
  | { kind: 'paired'; machine: string; deviceId: string }
  /** The user said no in VS Code. */
  | { kind: 'refused' }
  /** The code ran out before anyone answered. */
  | { kind: 'expired' }
  /** The relay knows no such code: it ran out, was used, or its window went away. */
  | { kind: 'unknown-code' }
  /** The computer has no window online to answer. */
  | { kind: 'offline' }
  /** The relay could not be reached. */
  | { kind: 'unreachable' }
  /** The connection dropped after the request: the code is spent. */
  | { kind: 'lost' }
  /** The page could not keep the key. */
  | { kind: 'not-kept'; reason: string }
  /** Something the protocol does not allow happened. */
  | { kind: 'failed'; reason: string }
  /** The page gave up — the user went back. */
  | { kind: 'cancelled' };

/** What the host gave the phone. */
export interface PairAcceptedKey {
  machine: string;
  deviceId: string;
  /** The 32-byte device key. Import it at once, and let the bytes go. */
  deviceKey: Uint8Array;
}

/** How a pairing is set up. */
export interface PairClientOptions {
  /** The platform's WebCrypto. */
  crypto: RemoteCrypto;
  /** Opens a connection to the relay. */
  connect: PhoneSocketFactory;
  /** The relay's WebSocket address — `relayWebSocketBase` of the page. */
  relayBase: string;
  /** The machine from the link. */
  machine: string;
  /** The secret from the link. */
  secret: Uint8Array;
  /** The name the user gave the phone. */
  name: string;
  /** Keep the key: import it as a non-extractable key and store it. */
  keep: (accepted: PairAcceptedKey) => Promise<void>;
  /** Forget a key that was kept but could not be confirmed. */
  discard: (accepted: { machine: string; deviceId: string }) => Promise<void>;
  /** Where the pairing is. */
  onState?: (state: PairClientState) => void;
  /** How many connections may be tried before the request has gone out. */
  maxAttempts?: number;
  /** The wait between two of them, in milliseconds. */
  retryDelayMs?: number;
  /**
   * How long to wait for the end at most, in milliseconds.
   *
   * The host answers within the code's lifetime — it tells the page that the
   * code ran out — so this only ends a pairing whose host went silent.
   */
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** The default number of connections before the request. */
const DEFAULT_MAX_ATTEMPTS = 3;

/** The default wait between them. */
const DEFAULT_RETRY_DELAY_MS = 1_000;

/** The default bound on the whole pairing. */
const DEFAULT_TIMEOUT_MS = REMOTE_PAIR_LIFETIME_MS + 30_000;

/**
 * One pairing, from the link to the outcome.
 *
 * `run()` once; `cancel()` at any time.
 */
export class PairClient {
  private readonly _options: PairClientOptions;
  private _socket: PhoneSocket | undefined;
  /** Each connection has a number; a handler of an older one does nothing. */
  private _connection = 0;
  private _attempts = 0;
  /** The request has gone out: the code is spent. */
  private _requested = false;
  /** The key of the current connection, once derived. */
  private _key: RemoteCryptoKey | undefined;
  private _nonce: Uint8Array | undefined;
  private _pairId = '';
  private _sendCounter = 0;
  private _receiveCounter = 0;
  /** The frames of one connection are handled one after another. */
  private _chain: Promise<void> = Promise.resolve();
  private _finish: ((outcome: PairOutcome) => void) | undefined;
  /** How it ended — kept, so that `run()` after `cancel()` can say so. */
  private _outcome: PairOutcome | undefined;
  private _done = false;
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _running = false;

  constructor(options: PairClientOptions) {
    this._options = options;
  }

  /** Pair the phone. Resolves once, with how it ended. */
  public run(): Promise<PairOutcome> {
    if (this._running) throw new Error('a pairing runs once');
    this._running = true;
    // Given up before it started: it ends as it was given up, without a
    // connection.
    if (this._outcome) return Promise.resolve(this._outcome);
    return new Promise<PairOutcome>((resolve) => {
      this._finish = resolve;
      void this._begin();
    });
  }

  /** Give up. The code is spent if the request had gone out. */
  public cancel(): void {
    this._end({ kind: 'cancelled' });
  }

  private async _begin(): Promise<void> {
    if (!isValidDeviceName(this._options.name)) {
      this._end({ kind: 'failed', reason: 'the name may not be used' });
      return;
    }
    try {
      this._pairId = await pairIdFromSecret(this._options.crypto, this._options.secret);
    } catch (err) {
      this._end({ kind: 'failed', reason: `the code is not a code: ${String(err)}` });
      return;
    }
    if (this._done) return;
    this._timer = setTimeout(
      () => this._end(this._requested ? { kind: 'lost' } : { kind: 'unreachable' }),
      this._options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    this._connect();
  }

  private _connect(): void {
    if (this._done) return;
    this._attempts += 1;
    const connection = ++this._connection;
    this._key = undefined;
    this._nonce = undefined;
    this._sendCounter = 0;
    this._receiveCounter = 0;
    this._chain = Promise.resolve();
    this._state('connecting');
    // A listener may have given the pairing up on hearing that: no socket
    // is opened that nothing would close.
    if (this._done || connection !== this._connection) return;
    const url = pairChannelUrl(this._options.relayBase, this._options.machine, this._pairId);
    try {
      this._socket = this._options.connect(url, {
        onOpen: () => {
          if (connection === this._connection) this._onOpen();
        },
        onMessage: (text) => {
          if (connection !== this._connection) return;
          this._chain = this._chain.then(() => this._onText(connection, text));
        },
        onClose: (code) => {
          // The close waits behind the frames that came before it: a host
          // that answers and then closes the channel — a refusal, say — must
          // be heard before the close is.
          this._chain = this._chain.then(() => {
            if (connection === this._connection) this._onClose(code);
          });
        },
      });
    } catch (err) {
      this._log(`the relay could not be reached: ${String(err)}`);
      this._onClose(1006);
    }
  }

  private _onOpen(): void {
    // The handshake, in the clear: a fresh nonce for every connection, so a
    // reconnect is a fresh key (§5.2).
    const init = buildPairInit(this._options.crypto, REMOTE_PROTOCOL_VERSION);
    this._nonce = init.nonce;
    if (!this._sendText(encodePairFrame(this._pairId, utf8(JSON.stringify(init.message))))) {
      this._log('the opening could not be sent');
      this._dropConnection();
    }
  }

  /**
   * Give up on the current connection, as if it had closed.
   *
   * The connection's own handlers are disowned first, so that its close —
   * when it comes — does not count as a second failure and schedule a
   * second attempt.
   */
  private _dropConnection(): void {
    const socket = this._socket;
    this._connection += 1;
    this._socket = undefined;
    try {
      socket?.close(1000, 'the opening could not be sent');
    } catch {
      // The connection is gone already.
    }
    this._onClose(1006);
  }

  private _onClose(code: number): void {
    if (this._done) return;
    if (code === RELAY_CLOSE_UNKNOWN_PAIRING) {
      this._end(this._requested ? { kind: 'lost' } : { kind: 'unknown-code' });
      return;
    }
    if (this._requested) {
      // One request per code: the code is spent (§5.2, step 6).
      this._end({ kind: 'lost' });
      return;
    }
    if (code === RELAY_CLOSE_MACHINE_OFFLINE) {
      this._end({ kind: 'offline' });
      return;
    }
    const max = this._options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (this._attempts >= max) {
      this._end({ kind: 'unreachable' });
      return;
    }
    this._retryTimer = setTimeout(() => {
      this._retryTimer = undefined;
      this._connect();
    }, this._options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  }

  private async _onText(connection: number, text: string): Promise<void> {
    if (this._done || connection !== this._connection) return;
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok) {
      this._log(`an envelope that does not parse: ${parsed.reason}`);
      return;
    }
    const envelope = parsed.envelope;
    if (envelope.op !== 'pairFrame' || envelope.pairId !== this._pairId) {
      this._log(`an envelope that does not belong here: ${envelope.op}`);
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64Decode(envelope.ct);
    } catch {
      this._log('a frame that is not base64');
      return;
    }
    try {
      if (!this._key) await this._onChallenge(connection, bytes);
      else await this._onSealed(connection, bytes);
    } catch (err) {
      const reason = err instanceof RemoteCryptoError ? err.message : String(err);
      this._end({ kind: 'failed', reason });
    }
  }

  /** The host's answer to the opening: its nonce. Then the request. */
  private async _onChallenge(connection: number, bytes: Uint8Array): Promise<void> {
    if (!isOpenHandshakeFrame(bytes)) {
      throw new Error('a sealed frame before the handshake was answered');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fromUtf8(bytes));
    } catch {
      throw new Error('the handshake answer is not JSON');
    }
    const parsed = parseRemotePairHandshakeMessage(raw);
    if (!parsed.ok || !('nH' in parsed.message) || 'nP' in parsed.message) {
      throw new Error('the handshake answer is not the host\'s');
    }
    const hostNonce = decodeNonce(parsed.message.nH);
    if (!hostNonce || !this._nonce) throw new Error('the handshake answer carries no nonce');
    const key = await derivePairKey(this._options.crypto, this._options.secret, this._nonce, hostNonce);
    if (this._done || connection !== this._connection) return;
    this._key = key;

    // The request: the code is spent the moment it has gone out (§5.2).
    this._requested = true;
    const sent = await this._seal({ t: 'pairRequest', name: this._options.name });
    if (this._done || connection !== this._connection) return;
    if (!sent) {
      this._end({ kind: 'lost' });
      return;
    }
    this._state('waiting');
  }

  /** The host's sealed answer. */
  private async _onSealed(connection: number, bytes: Uint8Array): Promise<void> {
    const key = this._key;
    if (!key) return;
    if (isOpenHandshakeFrame(bytes)) throw new Error('a second handshake answer');
    const counter = this._receiveCounter;
    this._receiveCounter += 1;
    const opened = await openFrame(
      this._options.crypto,
      key,
      counter,
      PAIR_DIRECTION_HOST,
      pairAad(this._pairId),
      bytes,
    );
    if (this._done || connection !== this._connection) return;
    let raw: unknown;
    try {
      raw = JSON.parse(fromUtf8(opened));
    } catch {
      throw new Error('the host\'s answer is not JSON');
    }
    const parsed = parseRemotePairMessage(raw);
    if (!parsed.ok) throw new Error(`the host's answer: ${parsed.reason}`);
    const message = parsed.message;

    switch (message.t) {
      case 'pairRejected':
        this._end({ kind: message.reason === 'expired' ? 'expired' : 'refused' });
        return;

      case 'pairAccepted':
        await this._onAccepted(connection, message);
        return;

      default:
        throw new Error(`the host sent what only a page sends: ${message.t}`);
    }
  }

  private async _onAccepted(
    connection: number,
    message: Extract<RemotePairMessage, { t: 'pairAccepted' }>,
  ): Promise<void> {
    // The key is for the computer the code came from, and for no other.
    if (message.machine !== this._options.machine) {
      throw new Error('the answer names another computer');
    }
    this._state('keeping');
    const accepted = { machine: message.machine, deviceId: message.deviceId };
    try {
      await this._options.keep({ ...accepted, deviceKey: base64Decode(message.deviceKey) });
    } catch (err) {
      // Without the key the phone cannot connect; the host withdraws the
      // device when the confirmation does not come.
      this._end({ kind: 'not-kept', reason: String(err) });
      return;
    }

    // The page may have given up while the key was being kept: the key is
    // not wanted, and the host withdraws the device on its own.
    if (this._done || connection !== this._connection) {
      await this._discard(accepted);
      return;
    }

    // The confirmation means "I can connect": it goes out only now that the
    // key is kept (§5.2, step 5).
    let confirmed = false;
    try {
      confirmed = await this._seal({ t: 'pairConfirmed', deviceId: message.deviceId });
    } catch (err) {
      // The key is kept and cannot be confirmed: it is let go like any
      // other key that was not confirmed, and the pairing ends here.
      this._log(`the confirmation could not be sealed: ${String(err)}`);
      await this._discard(accepted);
      this._end({ kind: 'failed', reason: 'the confirmation could not be sealed' });
      return;
    }
    if (!confirmed || this._done || connection !== this._connection) {
      // The host will withdraw a device whose confirmation did not come, and
      // the relay will refuse the key — so the key is not kept either.
      await this._discard(accepted);
      if (!this._done) this._end({ kind: 'lost' });
      return;
    }
    this._end({ kind: 'paired', machine: message.machine, deviceId: message.deviceId });
  }

  private async _discard(accepted: { machine: string; deviceId: string }): Promise<void> {
    try {
      await this._options.discard(accepted);
    } catch (err) {
      this._log(`a key that was not confirmed could not be forgotten: ${String(err)}`);
    }
  }

  /**
   * Seal a message and send it.
   *
   * The counter is taken before the seal, so two sends never share one.
   */
  private async _seal(message: RemotePairMessage): Promise<boolean> {
    const key = this._key;
    if (!key) return false;
    const counter = this._sendCounter;
    this._sendCounter += 1;
    const sealed = await sealFrame(
      this._options.crypto,
      key,
      counter,
      PAIR_DIRECTION_PAGE,
      pairAad(this._pairId),
      utf8(JSON.stringify(message)),
    );
    if (key !== this._key) return false;
    return this._sendText(encodePairFrame(this._pairId, sealed));
  }

  private _sendText(text: string): boolean {
    try {
      return this._socket?.send(text) ?? false;
    } catch (err) {
      this._log(`a frame could not be sent: ${String(err)}`);
      return false;
    }
  }

  private _state(state: PairClientState): void {
    if (this._done) return;
    this._options.onState?.(state);
  }

  private _end(outcome: PairOutcome): void {
    if (this._done) return;
    this._done = true;
    this._outcome = outcome;
    this._connection += 1;
    if (this._timer !== undefined) clearTimeout(this._timer);
    if (this._retryTimer !== undefined) clearTimeout(this._retryTimer);
    this._timer = undefined;
    this._retryTimer = undefined;
    try {
      this._socket?.close(1000, outcome.kind);
    } catch {
      // The connection is gone already.
    }
    this._socket = undefined;
    this._key = undefined;
    this._finish?.(outcome);
  }

  private _log(line: string): void {
    this._options.log?.(`[pair] ${line}`);
  }
}

/** A pairing frame for the relay. */
function encodePairFrame(pairId: string, bytes: Uint8Array): string {
  return encodeRelayEnvelope({ op: 'pairFrame', pairId, ct: base64Encode(bytes) });
}
