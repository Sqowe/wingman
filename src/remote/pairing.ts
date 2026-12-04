/**
 * The host's side of the pairing — how a phone gets its device key.
 *
 * The flow (design doc §5.2):
 *
 * 1. The host makes a 32-byte secret `s` and shows a QR code for
 *    `https://<relay>/pair#m=<machine>&s=<s>`. The fragment never reaches a
 *    server: the relay serves the page, but never learns the secret.
 * 2. Both sides compute the pairing id — the first 16 bytes of
 *    `SHA-256(s)`, base64url — and the host announces the channel to the
 *    relay. The relay routes by that id and cannot recover `s` from it.
 * 3. The page opens the channel with `{v, nP}` in the clear; the host
 *    answers `{nH}`, and both derive `kPair = HKDF(s, nP‖nH,
 *    "wingman-pair-v1")`. Fresh nonces from both sides make the key unique
 *    to the connection, so a page that reconnects and sends its request
 *    again never reuses an IV.
 * 4. From then on the frames are sealed like a device's, with the pairing
 *    id as the additional data.
 * 5. The page sends `pairRequest {name}` — a short device name the user may
 *    have edited. **VS Code asks for approval**: without it a leaked QR code
 *    would be enough, and the developer is at the computer when pairing.
 * 6. Approved: the device store makes a device id and a 32-byte key and
 *    stores them (`DeviceStore.add` — nobody else makes a key), the host
 *    announces the new device list, and sends `pairAccepted {machine,
 *    deviceId, deviceKey}`. The announcement comes first, so that the phone
 *    can connect as a device the moment it has its key.
 * 7. The page stores its key and answers `pairConfirmed {deviceId}`. Only
 *    then is the phone paired. The host cannot see the page's connection —
 *    the relay drops a frame for a page that has gone, and does not say so —
 *    so without the confirmation, within `REMOTE_PAIR_CONFIRM_MS`, the
 *    device is withdrawn again: a key that never arrived must not leave a
 *    phone in the list.
 *
 * **One request per code.** Until a request has arrived the page may
 * reconnect and run the handshake again — a phone's network drops. Once a
 * request has arrived the code is spent whatever happens next: approval,
 * refusal or a dropped connection all end in the channel being closed, and
 * another attempt needs a new QR code.
 *
 * **A code lives as long as the relay connection that announced it.** The
 * relay forgets a window's pairing channels when that window's connection
 * goes, and tells a page that comes looking for one that the code is gone.
 * So the host ends its attempts with the connection, rather than announcing
 * them again on the next one and showing a code the phone was told is dead.
 */

import {
  REMOTE_PROTOCOL_VERSION,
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
} from '../shared/remote-crypto';
import {
  buildPairChallenge,
  createPairSecret,
  pairIdFromSecret,
  pairingLink,
  REMOTE_PAIR_CONFIRM_MS,
  REMOTE_PAIR_LIFETIME_MS,
  PAIR_DIRECTION_HOST,
  PAIR_DIRECTION_PAGE,
} from '../shared/remote-pairing';
import { decodeNonce, isOpenHandshakeFrame } from '../shared/remote-handshake';
import {
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  type RemotePairMessage,
} from '../shared/remote-messages';
import type { PairingCodeMessage, PairingCodeStatus } from '../shared/messages';
import type { DeviceStore } from './device-store';
import { qrMatrix } from './qr';

/** A device that was handed its key and has not confirmed it yet. */
interface PendingConfirmation {
  deviceId: string;
  /**
   * When the confirmation stops being accepted, epoch milliseconds.
   *
   * Checked when a confirmation **arrives**, not only by the timer: a timer
   * can be late — a busy event loop, a computer that slept — and a
   * confirmation after the deadline must not keep the device.
   */
  deadline: number;
  /** The timer that withdraws the device when no confirmation comes. */
  timer: ReturnType<typeof setTimeout>;
}

/** One pairing attempt. */
interface PairingChannel {
  /** The pairing id — how the relay routes the channel. */
  pairId: string;
  /** The secret the page proves it holds. */
  secret: Uint8Array;
  /** The session key, once the handshake has happened. */
  key?: RemoteCryptoKey;
  /** The counter of the frames the host sends. */
  sendCounter: number;
  /** The counter of the frames the host expects. */
  receiveCounter: number;
  /** Whether the page has asked to be paired — the code is spent then. */
  requested: boolean;
  /** The name the phone asked to be paired under, once it has asked. */
  deviceName?: string;
  /** When the code stops being valid. */
  expiresAt: number;
  /**
   * The timer that ends the code when it runs out.
   *
   * Cleared once the user has answered in time: from then on the pairing is
   * being committed, and the phone's confirmation has a window of its own.
   */
  timer?: ReturnType<typeof setTimeout>;
  /**
   * Whether the attempt's answer to the page has been decided — accepted,
   * refused, or the code ran out.
   *
   * Set **synchronously**, before the answer is sealed: the timer and the
   * user's answer must never both answer the page. Two answers would be two
   * sealed frames, and the outcome on the card would depend on which seal
   * finished first.
   */
  answered: boolean;
  /** The device waiting for the phone's confirmation. */
  confirmation?: PendingConfirmation;
  /** The code as it was shown — the later states repeat it. */
  rows: string[];
  /** The link the QR code carries. */
  link: string;
  /**
   * Whether the channel is still ours.
   *
   * The pairing is a transaction: it waits for the user, and the code may
   * run out — or the window may be closed — while it waits. A channel that
   * is no longer ours must not store a device, announce it, or claim to
   * have paired anything.
   */
  open: boolean;
  /**
   * The frames of this channel, one after another.
   *
   * Two copies of the same request must not both open an approval, so the
   * frames are handled one at a time.
   */
  queue: Promise<void>;
}

/** How the pairing talks to the rest of the extension. */
export interface PairingOptions {
  /** The platform's WebCrypto. */
  crypto: RemoteCrypto;
  /** The machine this window belongs to. */
  machine: string;
  /** The base URL of the user's own relay. */
  relayUrl: string;
  /** The paired devices. */
  store: DeviceStore;
  /**
   * Announce the device list to the relay, and say whether it went.
   *
   * The result matters, and it is **awaited**: the relay refuses a device it
   * has not been told about, so the pairing may not report a phone as paired
   * before the relay has the list — a pairing whose announcement failed
   * would leave the phone with a key it cannot use (§5.2).
   */
  announceDevices: () => boolean | Promise<boolean>;
  /** Open a pairing channel at the relay. */
  openChannel: (pairId: string) => boolean;
  /** Close a pairing channel at the relay. */
  closeChannel: (pairId: string) => boolean;
  /** Send a frame on a pairing channel. */
  sendFrame: (pairId: string, ct: string) => boolean;
  /** Show the code to the user — and its later state. */
  show: (card: PairingCodeMessage) => void;
  /** Ask the user whether the phone may be paired. */
  approve: (deviceName: string) => Promise<boolean>;
  /** The device list could not be read or changed. */
  onStoreFailure?: (err: unknown) => void;
  /** How long a code lives, in milliseconds. */
  lifetimeMs?: number;
  /** How long the phone has to confirm its key, in milliseconds. */
  confirmTimeoutMs?: number;
  /** Where the pairing's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/**
 * The pairing attempts of this window.
 *
 * One window owns its channels: a pairing channel belongs to the window that
 * announced it, and is never taken over.
 */
export class PairingManager {
  private readonly _options: PairingOptions;
  private readonly _channels = new Map<string, PairingChannel>();

  constructor(options: PairingOptions) {
    this._options = options;
  }

  /** The channels that are open. */
  public get openChannels(): string[] {
    return [...this._channels.keys()];
  }

  /**
   * Start a pairing attempt: a secret, a QR code, and a channel at the relay.
   *
   * Returns the code to show. Null when the relay refused the channel — the
   * attempt is then pointless, because the phone could never reach it.
   */
  public async begin(): Promise<PairingCodeMessage | null> {
    const secret = createPairSecret(this._options.crypto);
    const pairId = await pairIdFromSecret(this._options.crypto, secret);
    const link = pairingLink(this._options.relayUrl, this._options.machine, secret);
    const matrix = qrMatrix(link);

    const lifetime = this._options.lifetimeMs ?? REMOTE_PAIR_LIFETIME_MS;
    const expiresAt = Date.now() + lifetime;

    const channel: PairingChannel = {
      pairId,
      secret,
      sendCounter: 0,
      receiveCounter: 0,
      requested: false,
      expiresAt,
      answered: false,
      rows: matrix.rows,
      link,
      open: true,
      queue: Promise.resolve(),
    };
    channel.timer = setTimeout(() => {
      void this._expire(channel);
    }, lifetime);
    channel.timer.unref?.();
    this._channels.set(pairId, channel);

    try {
      if (!this._options.openChannel(pairId)) {
        this._channels.delete(pairId);
        clearTimeout(channel.timer);
        this._log('the relay refused the pairing channel');
        return null;
      }
    } catch (err) {
      // The channel could not be opened: the attempt must leave nothing
      // behind — not a timer that fires in five minutes, and not a channel
      // the relay still knows.
      this._closeChannel(channel);
      throw err;
    }

    const card: PairingCodeMessage = {
      type: 'pairingCode',
      id: pairId,
      rows: matrix.rows,
      link,
      expiresAt,
      status: 'waiting',
    };
    // The first card is the one the user scans: if it cannot be shown, the
    // pairing cannot go on, and the failure is the caller's to report. The
    // attempt leaves nothing behind either way.
    try {
      this._options.show(card);
    } catch (err) {
      this._closeChannel(channel);
      throw err;
    }
    return card;
  }

  /**
   * A frame arrived on a pairing channel.
   *
   * The first message of a channel is the page's `{v, nP}` in the clear;
   * everything after it is sealed under the key the two of them derived.
   */
  public async onFrame(pairId: string, ct: string): Promise<void> {
    const channel = this._channels.get(pairId);
    if (!channel) {
      // A channel we do not own, or one that has been closed.
      this._log(`a frame arrived on an unknown pairing channel: ${pairId}`);
      return;
    }

    // The frames of one channel are handled **one after another**: two copies
    // of the same request must not both open an approval, and the counter
    // of the frames the host expects must move in step with them.
    //
    // A request's handler gives the queue back once the key has been sent —
    // it does not wait for the confirmation, which is a frame of its own and
    // comes through this same queue.
    channel.queue = channel.queue
      .then(() => this._handleFrame(channel, ct))
      .catch((err) => {
        this._log(`a pairing frame could not be handled: ${String(err)}`);
      });
    await channel.queue;
  }

  /**
   * The relay connection dropped.
   *
   * The relay forgets a window's pairing channels with the connection that
   * announced them, and tells a page that comes looking for one that the code
   * is gone. The codes on screen are dead, and the cards say so — a card
   * that went on counting down would show a code the phone was told to give
   * up on. A device that was handed its key and has not confirmed it is
   * withdrawn: whether the key arrived cannot be known any more.
   */
  public onConnectionLost(): void {
    this._endAll('disconnected', true);
  }

  /**
   * Close every open channel.
   *
   * The cards are told that the attempt was cancelled: a card that still
   * says "waiting for the phone" shows a channel that is already gone.
   */
  public dispose(): void {
    this._endAll('cancelled', false);
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /** One frame of a pairing channel. */
  private async _handleFrame(channel: PairingChannel, ct: string): Promise<void> {
    if (!this._isOpen(channel)) return;
    let bytes: Uint8Array;
    try {
      bytes = base64Decode(ct);
    } catch {
      this._log('the pairing channel sent something unreadable');
      return;
    }

    if (isOpenHandshakeFrame(bytes)) {
      if (channel.requested) {
        // The code is spent. A page that reconnects after its request is not
        // given a new key: the attempt ends with the request it made.
        this._log('the pairing code was already spent — a new handshake is ignored');
        return;
      }
      if (this._hasExpired(channel)) {
        // The timer is late, but the code has run out: no new key is made
        // for it. The key of an earlier handshake belongs to a connection
        // the page has replaced, so nothing is sent under it either.
        this._log('a pairing handshake arrived after the code had run out');
        channel.key = undefined;
        await this._endExpired(channel);
        return;
      }
      await this._onOpenHandshake(channel, bytes);
      return;
    }
    await this._onSealedFrame(channel, bytes);
  }

  /**
   * The page's opening message, in the clear.
   *
   * A page that reconnects runs the handshake again — with fresh nonces, so
   * with a fresh key. The old key is dropped, because its frames can no
   * longer arrive: the counters would not line up.
   */
  private async _onOpenHandshake(channel: PairingChannel, bytes: Uint8Array): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fromUtf8(bytes));
    } catch {
      this._log('the pairing handshake was not JSON');
      return;
    }
    const handshake = parseRemotePairHandshakeMessage(parsed);
    if (!handshake.ok) {
      this._log(`the pairing handshake was refused: ${handshake.reason}`);
      return;
    }
    if (!('nP' in handshake.message)) {
      // The host's own answer, echoed back. Nothing to do.
      return;
    }
    if (handshake.message.v !== REMOTE_PROTOCOL_VERSION) {
      this._log(
        `the page speaks protocol ${handshake.message.v}, this host speaks ${REMOTE_PROTOCOL_VERSION}`,
      );
      return;
    }
    const pageNonce = decodeNonce(handshake.message.nP);
    if (!pageNonce) {
      this._log('the pairing handshake carried no usable nonce');
      return;
    }

    const { message: challenge, nonce: hostNonce } = buildPairChallenge(this._options.crypto);
    const key = await derivePairKey(
      this._options.crypto,
      channel.secret,
      pageNonce,
      hostNonce,
    );
    // The derivation took time: the attempt may have ended meanwhile — the
    // window closed, the connection dropped, the code ran out. Nothing is
    // set and nothing is sent for an attempt that is over.
    if (!this._isOpen(channel) || channel.answered || channel.requested) return;
    if (this._hasExpired(channel)) {
      this._log('the pairing code ran out while the handshake was answered');
      channel.key = undefined;
      await this._endExpired(channel);
      return;
    }
    channel.key = key;
    // A fresh key means fresh counters.
    channel.sendCounter = 0;
    channel.receiveCounter = 0;

    // The answer travels in the clear, as the base64 of its JSON.
    const text = base64Encode(utf8(JSON.stringify(challenge)));
    this._options.sendFrame(channel.pairId, text);
  }

  /** A sealed frame: the page's `pairRequest`, or its `pairConfirmed`. */
  private async _onSealedFrame(channel: PairingChannel, bytes: Uint8Array): Promise<void> {
    if (!channel.key) {
      this._log('a sealed frame arrived before the pairing handshake');
      return;
    }
    let plaintext: Uint8Array;
    try {
      plaintext = await openFrame(
        this._options.crypto,
        channel.key,
        channel.receiveCounter,
        PAIR_DIRECTION_PAGE,
        pairAad(channel.pairId),
        bytes,
      );
    } catch (err) {
      this._log(`a pairing frame did not open: ${String(err)}`);
      return;
    }
    channel.receiveCounter += 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(fromUtf8(plaintext));
    } catch {
      this._log('a pairing frame was not JSON');
      return;
    }
    const message = parseRemotePairMessage(parsed);
    if (!message.ok) {
      this._log(`a pairing message was refused: ${message.reason}`);
      return;
    }
    switch (message.message.t) {
      case 'pairRequest':
        await this._onRequest(channel, message.message.name);
        return;
      case 'pairConfirmed':
        await this._onConfirmed(channel, message.message.deviceId);
        return;
      default:
        // The host's own messages, sent back. Nothing to do.
        this._log(`a pairing message the page does not send: ${message.message.t}`);
        return;
    }
  }

  /** The page has asked to be paired. */
  private async _onRequest(channel: PairingChannel, name: string): Promise<void> {
    // One request per code — and the check is **synchronous**, before any
    // await: two copies of the same request must not both open an approval.
    if (!this._isOpen(channel) || channel.requested || channel.answered) return;
    channel.requested = true;
    // The deadline is checked **here**, not only by the timer: a timer can
    // be late — a busy event loop, a computer that slept — and a code the
    // user was told had run out must not open an approval.
    if (this._hasExpired(channel)) {
      this._log('a pairing request arrived after the code had run out');
      await this._endExpired(channel);
      return;
    }
    channel.deviceName = name;
    // The code is spent: the card stops offering it, and says who asked.
    this._show(channel, 'requested');

    let deviceId: string | undefined;
    // A failure of the **device list** itself — the only failure that is
    // reported as one. It stops Remote Control in every window's interest,
    // so the approval, the announcement or the crypto must not pass for it:
    // those end this attempt and nothing else. It is reported once, when
    // the attempt is over, and it is the first such failure that is kept.
    let storeFailure: { err: unknown } | undefined;
    try {
      const approved = await this._options.approve(name);
      // The approval took time: the code may have run out, or the window may
      // have been closed, while the user was looking at the question.
      if (!this._isOpen(channel) || channel.answered) {
        this._log('the pairing ended while the approval was pending');
        return;
      }
      if (this._hasExpired(channel)) {
        // The timer has not fired yet, but the code has run out: nothing is
        // stored, whatever the answer was.
        this._log('the pairing code ran out while the approval was pending');
        await this._endExpired(channel);
        return;
      }
      // The user answered in time, and **this** is the answer the page gets.
      // The deadline stops here — synchronously, before anything is sealed —
      // so the timer cannot answer the page a second time while this answer
      // is on its way. From here on a confirmation has a window of its own.
      this._clearExpiry(channel);
      channel.answered = true;
      if (!approved) {
        await this._send(channel, { t: 'pairRejected', reason: 'refused' });
        // The channel may have been ended while the answer was being sealed;
        // whatever ended it has already said so on the card.
        if (!this._isOpen(channel)) return;
        this._show(channel, 'refused');
        this._closeChannel(channel);
        return;
      }
      // The store makes the device's id and key itself: no key is ever made
      // anywhere else, so none can be written back after a revocation.
      let deviceKey: string;
      try {
        const device = await this._options.store.add({ name, pairedAt: Date.now() });
        deviceId = device.id;
        deviceKey = device.key;
      } catch (err) {
        storeFailure = { err };
        throw err;
      }
      if (!this._isOpen(channel)) {
        // The channel went while the device was being stored — the window
        // closed, or the relay connection dropped. Whatever ended it has
        // already said so on the card. The phone never got the key, so the
        // device it would have used is of no use either.
        storeFailure = await this._withdraw(deviceId);
        this._log('the pairing channel was closed while the device was being stored');
        return;
      }
      // The list is announced **before** the answer: the phone can connect as
      // a device the moment it has its key, and the relay refuses a device it
      // has not been told about. An announcement that did not happen is a
      // failure: the phone would hold a key the relay would not admit it
      // with.
      const announced = await this._options.announceDevices();
      if (!announced) {
        storeFailure = await this._withdraw(deviceId);
        this._log('the device list could not be announced — the phone was not paired');
        this._fail(channel);
        return;
      }

      const sent = await this._send(channel, {
        t: 'pairAccepted',
        machine: this._options.machine,
        deviceId,
        deviceKey,
      });
      if (!sent) {
        // The phone did not get its key. The device is withdrawn again, so
        // that the list does not announce a phone that cannot connect.
        storeFailure = await this._withdraw(deviceId);
        this._log('the pairing answer could not be delivered — the phone was not paired');
        this._fail(channel);
        return;
      }
      if (!this._isOpen(channel)) {
        // Ended the moment the key left: nobody is waiting for the
        // confirmation any more, and the device goes with the attempt.
        storeFailure = await this._withdraw(deviceId);
        return;
      }
      // The key has left. Whether it **arrived** only the page can say: the
      // device is kept once it confirms, and withdrawn if it does not.
      this._awaitConfirmation(channel, deviceId);
    } catch (err) {
      // Anything that went wrong — the approval, the storage, the
      // announcement — leaves the phone without a key. The device, if one
      // was made, is withdrawn again, and the card says the pairing did not
      // happen.
      this._log(`the pairing failed: ${String(err)}`);
      if (deviceId) {
        const withdrawn = await this._withdraw(deviceId);
        storeFailure ??= withdrawn;
      }
      this._fail(channel);
    } finally {
      if (storeFailure) this._options.onStoreFailure?.(storeFailure.err);
    }
  }

  /** Wait for the page to confirm that it has its key. */
  private _awaitConfirmation(channel: PairingChannel, deviceId: string): void {
    const timeout = this._options.confirmTimeoutMs ?? REMOTE_PAIR_CONFIRM_MS;
    const timer = setTimeout(() => {
      void this._confirmationMissed(channel);
    }, timeout);
    timer.unref?.();
    channel.confirmation = { deviceId, deadline: Date.now() + timeout, timer };
  }

  /**
   * The page says it has its key: the phone is paired — if it still may be.
   *
   * Two things are checked before the card says "paired": the deadline,
   * because the timer that enforces it can be late; and the device list,
   * because the phone is listed from the moment its key is stored, and the
   * user — in this window or another — may have revoked it while it was
   * confirming.
   */
  private async _onConfirmed(channel: PairingChannel, deviceId: string): Promise<void> {
    const pending = channel.confirmation;
    if (!pending || !this._isOpen(channel)) {
      this._log('a pairing confirmation arrived that nothing was waiting for');
      return;
    }
    if (deviceId !== pending.deviceId) {
      // Not the device the key was given to. The wait goes on, and ends
      // with the timer if the right confirmation does not come.
      this._log('a pairing confirmation named another device — it is ignored');
      return;
    }
    if (Date.now() >= pending.deadline) {
      // Too late, though the timer has not fired: the same ending as the
      // timer's.
      this._log('the pairing confirmation arrived after its deadline');
      await this._confirmationMissed(channel);
      return;
    }

    // The list is read **afresh**: a revocation in another window reaches
    // this one's cache only when the secret storage says so.
    let stillPaired: boolean;
    try {
      stillPaired = (await this._options.store.reload()).some((d) => d.id === pending.deviceId);
    } catch (err) {
      // The list is not known: the phone is not called paired, and the
      // failure is reported as the store failure it is.
      this._log(`the device list could not be read to confirm the pairing: ${String(err)}`);
      if (channel.confirmation === pending && this._isOpen(channel)) {
        clearTimeout(pending.timer);
        channel.confirmation = undefined;
        this._fail(channel);
      }
      this._options.onStoreFailure?.(err);
      return;
    }
    // The attempt may have ended while the list was read — the timer, the
    // connection, the window.
    if (channel.confirmation !== pending || !this._isOpen(channel)) return;
    clearTimeout(pending.timer);
    channel.confirmation = undefined;
    if (!stillPaired) {
      // Revoked while it was confirming: the revocation stands, and the
      // card does not claim a pairing.
      this._log('the phone was revoked before it confirmed its key');
      this._show(channel, 'cancelled');
      this._closeChannel(channel);
      return;
    }
    this._show(channel, 'approved');
    this._closeChannel(channel);
  }

  /** The page did not confirm in time: the key may never have arrived. */
  private async _confirmationMissed(channel: PairingChannel): Promise<void> {
    const pending = channel.confirmation;
    if (!pending || !this._isOpen(channel)) return;
    channel.confirmation = undefined;
    this._log(
      'the phone did not confirm that it received its key — the device is withdrawn',
    );
    // The channel is closed **first**: a confirmation that arrives a moment
    // too late must not find a channel that still accepts it.
    this._fail(channel);
    const failure = await this._withdraw(pending.deviceId);
    if (failure) this._options.onStoreFailure?.(failure.err);
  }

  /**
   * End every open attempt.
   *
   * A device that is still waiting for its confirmation is withdrawn: the
   * attempt is over, and whether the key arrived cannot be known.
   *
   * @param report whether a device that cannot be withdrawn is reported as a
   *   store failure. Not when the window is closing or Remote Control is
   *   being stopped: the user has already said what they want, and a
   *   failure reported after it would bring back a status bar that was just
   *   put away.
   */
  private _endAll(status: PairingCodeStatus, report: boolean): void {
    for (const channel of [...this._channels.values()]) {
      const pending = channel.confirmation;
      channel.confirmation = undefined;
      this._show(channel, status);
      this._closeChannel(channel);
      if (pending) {
        clearTimeout(pending.timer);
        void this._withdraw(pending.deviceId).then((failure) => {
          if (failure && report) this._options.onStoreFailure?.(failure.err);
        });
      }
    }
    this._channels.clear();
  }

  /**
   * Withdraw a device that was stored but never handed over.
   *
   * Returns the failure when the device could not be **removed**: the list
   * may then hold a phone — and a key — that nobody has, and the caller
   * reports it as the store failure it is. An announcement that fails is
   * only logged: the list is announced again on the next connection.
   */
  private async _withdraw(deviceId: string): Promise<{ err: unknown } | undefined> {
    try {
      await this._options.store.remove(deviceId);
    } catch (err) {
      this._log(`the device could not be withdrawn: ${String(err)}`);
      return { err };
    }
    try {
      await this._options.announceDevices();
    } catch (err) {
      this._log(`the withdrawn device could not be announced: ${String(err)}`);
    }
    return undefined;
  }

  /** Whether the channel is still this window's. */
  private _isOpen(channel: PairingChannel): boolean {
    return channel.open && this._channels.get(channel.pairId) === channel;
  }

  /** Whether the code has run out, whether or not its timer has fired. */
  private _hasExpired(channel: PairingChannel): boolean {
    return Date.now() >= channel.expiresAt;
  }

  /** The code's deadline no longer applies. */
  private _clearExpiry(channel: PairingChannel): void {
    if (channel.timer) {
      clearTimeout(channel.timer);
      channel.timer = undefined;
    }
  }

  /**
   * Send a message on a pairing channel, sealed.
   *
   * Returns whether the message **left**: a frame that could not be sealed
   * or sent did not reach the phone, and the pairing must not claim that it
   * did.
   */
  private async _send(channel: PairingChannel, message: RemotePairMessage): Promise<boolean> {
    if (!channel.key) return false;
    if (!this._isOpen(channel)) return false;
    const plaintext = utf8(JSON.stringify(message));
    // The counter is **reserved before the seal**: two sends that overlap
    // must never seal under the same counter — under one key that is a
    // reused IV, which in AES-GCM gives away both plaintexts. A seal that
    // fails leaves a gap in the counters, and the attempt ends there anyway.
    const counter = channel.sendCounter;
    channel.sendCounter += 1;
    let sealed: Uint8Array;
    try {
      sealed = await sealFrame(
        this._options.crypto,
        channel.key,
        counter,
        PAIR_DIRECTION_HOST,
        pairAad(channel.pairId),
        plaintext,
      );
    } catch (err) {
      this._log(`a pairing message could not be sealed: ${String(err)}`);
      return false;
    }
    // The channel may have been closed while the frame was being sealed.
    if (!this._isOpen(channel)) return false;
    let sent: boolean;
    try {
      sent = this._options.sendFrame(channel.pairId, base64Encode(sealed));
    } catch (err) {
      this._log(`a pairing message could not be sent: ${String(err)}`);
      return false;
    }
    if (!sent) {
      this._log('a pairing message could not be sent — the relay connection is down');
      return false;
    }
    return true;
  }

  /**
   * The code's timer fired.
   *
   * It only runs until the user has answered: after that the timer is
   * cleared, and the pairing is committed or refused on its own terms.
   */
  private async _expire(channel: PairingChannel): Promise<void> {
    if (!this._isOpen(channel) || channel.answered || channel.confirmation) return;
    await this._endExpired(channel);
  }

  /**
   * End the attempt because the code ran out — and tell the page so.
   *
   * Runs from the timer, and from a request that arrives (or an approval
   * that comes back) after the deadline when the timer is late. The page
   * hears `pairRejected {expired}` in every case where it has a key to read
   * it with — including the case where it asked and the user had not
   * answered yet.
   */
  private async _endExpired(channel: PairingChannel): Promise<void> {
    if (channel.answered || !this._isOpen(channel)) return;
    channel.answered = true;
    this._show(channel, 'expired');
    try {
      if (channel.key) {
        await this._send(channel, { t: 'pairRejected', reason: 'expired' });
      }
    } finally {
      // The channel is closed whatever became of the answer: an attempt
      // that ran out must not stay open, here or at the relay.
      this._closeChannel(channel);
    }
  }

  /**
   * The attempt failed: the card says so, and the channel is closed.
   *
   * Only for a channel that is still ours — one that was ended by something
   * else (a stop, the connection dropping) already shows why.
   */
  private _fail(channel: PairingChannel): void {
    if (!this._isOpen(channel)) return;
    this._show(channel, 'failed');
    this._closeChannel(channel);
  }

  /**
   * Close a channel, at the relay and here.
   *
   * Once: an attempt can be ended from two sides at the same moment — the
   * code running out while the connection drops — and the relay is told
   * only the first time.
   */
  private _closeChannel(channel: PairingChannel): void {
    if (!channel.open) return;
    channel.open = false;
    this._clearExpiry(channel);
    if (channel.confirmation) {
      clearTimeout(channel.confirmation.timer);
    }
    this._channels.delete(channel.pairId);
    try {
      this._options.closeChannel(channel.pairId);
    } catch (err) {
      // The relay could not be told: the channel is closed here anyway, and
      // the details are in the output channel.
      this._log(`the pairing channel could not be closed: ${String(err)}`);
    }
  }

  /** Show the code's new state. */
  private _show(channel: PairingChannel, status: PairingCodeStatus): void {
    try {
      this._options.show({
        type: 'pairingCode',
        id: channel.pairId,
        rows: channel.rows,
        link: channel.link,
        expiresAt: channel.expiresAt,
        status,
        ...(channel.deviceName !== undefined ? { deviceName: channel.deviceName } : {}),
      });
    } catch (err) {
      // A card that cannot be shown must not break the pairing: the phone
      // is paired either way, and the details are in the output channel.
      this._log(`the pairing card could not be shown: ${String(err)}`);
    }
  }

  private _log(line: string): void {
    this._options.log?.(line);
  }
}
