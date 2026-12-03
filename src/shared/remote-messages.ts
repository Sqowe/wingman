/**
 * The inner protocol — what travels *inside* the encrypted channel.
 *
 * The relay envelope (`src/shared/remote-envelope.ts`) is the outer layer: it
 * is what the relay routes. This module is the inner layer: the messages the
 * host and the phone exchange once a session key exists.
 *
 * ## Two layers, one handshake
 *
 * The handshake starts in the clear and finishes encrypted:
 *
 * 1. **device → host**, in the clear inside the envelope:
 *    `{v, device, nD}` — the protocol version, the device id, and the
 *    device's 16-byte nonce.
 * 2. **host → device**, still in the clear:
 *    `{nH, proof}` — the host's nonce, and a *proof*: a fixed string sealed
 *    under the session key. The device can only read it if it holds the
 *    device key, which is how it knows it reached the real host and not a
 *    stranger who guessed the relay address.
 * 3. Both sides derive the session key:
 *    `k = HKDF-SHA-256(deviceKey, salt = nD‖nH, info = "wingman-session-v1"‖room)`
 *    — a **fresh key per connection**.
 * 4. Everything after that is encrypted and counter-ordered. The device's
 *    first encrypted frame is `hello`.
 *
 * The device authenticates itself in step 4 by implication: only a device
 * that holds the device key can produce a `hello` the host can decrypt.
 *
 * ## The pairing channel has its own set
 *
 * A phone that is pairing has no device key yet. Its channel runs the same
 * shape of handshake — `{v, nP}`, then `{nH}`, then
 * `kPair = HKDF(s, salt = nP‖nH, "wingman-pair-v1")` — and then carries only
 * {@link RemotePairMessage}s, parsed by their own parser. See
 * `remote-pairing.ts` and `docs/design/remote-control.md` §5.2.
 *
 * ## Large messages travel in parts
 *
 * A message whose UTF-8 JSON is larger than {@link REMOTE_PART_BYTES} — the
 * transcript, the UI bundle — is cut into {@link RemotePart}s by
 * `remote-parts.ts` and joined again on the other side.
 *
 * ## What is not here
 *
 * The Wingman messages themselves are not redefined — the phone is a second
 * consumer of the *existing* host↔webview contract in
 * `src/shared/messages.ts`, and a `HostMessage` or `WebviewMessage` travels
 * inside {@link RemoteHostPayload} / {@link RemoteClientPayload} unchanged.
 * That is what makes the phone a second window onto the same session rather
 * than a parallel implementation of it.
 *
 * See `docs/design/remote-control.md` §5.2, §5.3, §6.2 and §8.1.
 */

import { decodedLengthOf } from './remote-envelope';

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * The largest inner message that travels whole, in bytes of its UTF-8 JSON —
 * and the size of the slice each part carries when it does not.
 *
 * A part carries its slice as base64, a third larger: 512 KiB becomes about
 * 683 KiB, which with the part's own fields and the frame's IV and tag stays
 * well inside the relay's 1 MiB ciphertext cap. See `remote-parts.ts` and
 * `docs/design/remote-control.md` §6.2.
 */
export const REMOTE_PART_BYTES = 512 * 1024;

/**
 * The largest message a receiver joins from parts, in bytes of its UTF-8
 * JSON. A transcript or the UI bundle fits easily; anything larger is a bug
 * or an attack, and is dropped rather than held in memory.
 */
export const REMOTE_MAX_JOINED_BYTES = 32 * 1024 * 1024;

/** The most parts one message may have: the joined bound, in whole parts. */
export const REMOTE_MAX_PARTS = REMOTE_MAX_JOINED_BYTES / REMOTE_PART_BYTES;

/** The longest id a run of parts may have, in characters. */
export const REMOTE_MAX_PART_ID_CHARS = 64;

/** The longest name a phone may give itself when it pairs, in characters. */
export const REMOTE_MAX_DEVICE_NAME_CHARS = 64;

/**
 * The most messages one batch may carry.
 *
 * The host never builds a batch with more: a batch that is too big is
 * **split**, never truncated (§6.2).
 */
export const REMOTE_MAX_BATCH_MESSAGES = 10_000;

/**
 * The characters a device name may not carry.
 *
 * The name is the phone's own word about itself, and VS Code shows it in the
 * approval dialog and in the device list. A control character (a line break
 * among them) or a mark that reverses the direction of the text lets a
 * name rearrange the dialog around it — add a line of its own, or make
 * itself read as something else. The line and paragraph separators break a
 * line just as `\n` does.
 *
 * C0 and C1 controls with DEL; the Arabic letter mark; the left-to-right and
 * right-to-left marks; the line and paragraph separators; the embeddings and
 * overrides; the isolates.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_NAME_CHARS =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/;

/**
 * Whether a device name may be shown and stored.
 *
 * One rule for both ends: the phone checks the name the user typed before it
 * sends it, and the host checks what arrives.
 */
export function isValidDeviceName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= REMOTE_MAX_DEVICE_NAME_CHARS &&
    name.trim().length > 0 &&
    !FORBIDDEN_NAME_CHARS.test(name)
  );
}

// ─── Cleartext handshake ─────────────────────────────────────────────────────

/**
 * The device's opening message: protocol version, device id and nonce.
 *
 * Sent in the clear inside the envelope — there is no key yet, and nothing
 * here is secret (the device id and a random nonce).
 */
export interface RemoteHandshakeInit {
  /** Protocol version the device speaks. */
  v: number;
  /** The device id, as known to the relay. */
  device: string;
  /** The device's nonce, base64. */
  nD: string;
}

/**
 * The host's answer: its nonce and a proof sealed under the session key.
 *
 * The proof is a sealed frame carrying {@link REMOTE_PROOF_PLAINTEXT}; it is
 * base64 here because it travels as a field of a JSON object.
 */
export interface RemoteHandshakeChallenge {
  /** The host's nonce, base64. */
  nH: string;
  /** The proof, base64. */
  proof: string;
}

/** Either handshake message. */
export type RemoteHandshakeMessage = RemoteHandshakeInit | RemoteHandshakeChallenge;

/**
 * The pairing page's opening message: protocol version and its nonce.
 *
 * In the clear, like a device's: there is no key yet, and a nonce is no
 * secret. It carries no device id — the phone has none until it is paired.
 */
export interface RemotePairInit {
  /** Protocol version the page speaks. */
  v: number;
  /** The page's nonce, base64. */
  nP: string;
}

/**
 * The host's answer on a pairing channel: its nonce.
 *
 * No proof here, unlike a device's handshake: the page proves it holds the
 * secret with its first sealed frame (`pairRequest`), and the host proves it
 * with its sealed answer — a party without the secret cannot produce either.
 */
export interface RemotePairChallenge {
  /** The host's nonce, base64. */
  nH: string;
}

/** Either pairing handshake message. */
export type RemotePairHandshakeMessage = RemotePairInit | RemotePairChallenge;

// ─── Inner (encrypted) messages ──────────────────────────────────────────────

/**
 * The device's first encrypted frame.
 *
 * `cachedUi` saves a round trip: the SHA-256 of the UI bundle the device
 * already has in IndexedDB. If it matches what the host has, the host sends
 * no bundle at all.
 */
export interface RemoteHello {
  t: 'hello';
  /** Inner protocol version the device speaks. */
  protocolVersion: number;
  /** Version of the loader the device is running. */
  loaderVersion: string;
  /** SHA-256 of the cached UI bundle, hex — absent when nothing is cached. */
  cachedUi?: string;
  /** Whether the page is currently on screen (used to suppress pushes). */
  visible: boolean;
}

/**
 * The host's answer to `hello`.
 *
 * It names the UI bundle of the *installed extension* — the phone always runs
 * the UI of the extension that is talking to it, so a self-hosted relay can
 * never serve a stale app.
 */
export interface RemoteHelloReply {
  t: 'helloReply';
  /** Inner protocol version the host speaks. */
  protocolVersion: number;
  /** The room this session is for. */
  room: string;
  /** Display name of the room (the workspace folder name). */
  roomName?: string;
  /** Version of the extension's UI bundle. */
  uiVersion: string;
  /** SHA-256 of the UI bundle, hex. */
  uiHash: string;
  /** Size of the UI bundle, uncompressed, in bytes. */
  uiBytes: number;
}

/**
 * The UI bundle of the installed extension, gzip-compressed.
 *
 * One message, however large: like any message over {@link REMOTE_PART_BYTES}
 * it travels in parts, so it needs no chunking of its own. The bundle holds
 * no secrets, so compressing it before encrypting is safe — which is not true
 * of transcript data, and nothing else is compressed. The phone checks
 * `uiHash` against the uncompressed bytes before it runs them.
 */
export interface RemoteBundle {
  t: 'bundle';
  /** SHA-256 of the uncompressed bundle, hex. */
  uiHash: string;
  /** The gzip-compressed bundle, base64. */
  data: string;
}

/**
 * One slice of an inner message too large to travel whole.
 *
 * The sender serialises the message to JSON, takes its UTF-8 bytes, and cuts
 * them into slices of at most {@link REMOTE_PART_BYTES}; each slice travels,
 * in base64, as one part, sealed as an ordinary frame. The parts of one
 * message are sent one after another, with nothing between them, so the
 * receiver joins one message at a time. See `remote-parts.ts`.
 */
export interface RemotePart {
  t: 'part';
  /** Which message the part belongs to — the same on all its parts. */
  id: string;
  /** Zero-based index of this part. */
  index: number;
  /** How many parts the message has — at least two. */
  count: number;
  /** The slice of the message's UTF-8 JSON, base64. */
  data: string;
}

/**
 * The device asks for a room's transcript and status — when it opens the
 * room, not when it merely lists it.
 */
export interface RemoteCatchupRequest {
  t: 'catchup';
}

/**
 * The page went on or off screen.
 *
 * `hello` carries the state at connection time; this carries every change
 * after it, so the host can skip a push while the page is being looked at.
 */
export interface RemoteVisibility {
  t: 'visibility';
  visible: boolean;
}

/** The device subscribes to push notifications. */
export interface RemotePushSubscribe {
  t: 'pushSubscribe';
  /** The phone's own number for the request — echoed in the `pushStatus` that answers it. */
  ref?: number;
  /** The browser's push subscription, verbatim (`PushSubscription.toJSON()`). */
  subscription: unknown;
  /**
   * The VAPID public key the browser subscribed with — the one the host's
   * `pushStatus` named. A subscription made for another key pair cannot be
   * sent to, and the host refuses it.
   */
  vapidPublicKey: string;
}

/**
 * The device unsubscribes from push notifications.
 *
 * Without an endpoint, whatever subscription the host holds for this device
 * goes — what the phone's **Turn off notifications** sends: the computer is
 * the one record of whether a phone is notified, and turning off must not
 * depend on which subscription the browser happens to hold. With one, only
 * a subscription to that endpoint goes.
 */
export interface RemotePushUnsubscribe {
  t: 'pushUnsubscribe';
  /** The phone's own number for the request — echoed in the answer. */
  ref?: number;
  /** The push endpoint being removed — absent for "this phone's, whichever". */
  endpoint?: string;
}

/**
 * The device asks how push stands: the key to subscribe with, and whether
 * the host has a subscription of this device.
 *
 * The UI asks, rather than being told at the greeting: the loader passes a
 * message it does not know to the UI only while the UI is listening, and the
 * greeting is answered before the UI runs (design doc §8.1, §9).
 */
export interface RemotePushQuery {
  t: 'pushQuery';
  /** The phone's own number for the request — echoed in the answer. */
  ref?: number;
}

/**
 * How push stands for this device — the host's answer to `pushQuery`,
 * `pushSubscribe` and `pushUnsubscribe`.
 *
 * The loader does not know this type, and hands it to the UI as it is.
 */
export interface RemotePushStatus {
  t: 'pushStatus';
  /**
   * The number of the request this answers, when the request had one: the
   * phone matches an answer to its own request by it, never by when it came.
   */
  ref?: number;
  /** The machine's VAPID public key, base64url — absent when push is unavailable. */
  publicKey?: string;
  /** Whether the host holds a subscription of this device, for that key. */
  subscribed: boolean;
  /**
   * Why not, when it matters to the user:
   *
   *  - `unavailable` — the computer cannot send notifications now;
   *  - `unsupported-service` — the browser's push service is not one the
   *    computer sends to;
   *  - `refused` — the subscription was not kept (another key, say).
   */
  problem?: RemotePushProblem;
}

/** Why push does not work for a device. */
export type RemotePushProblem = 'unavailable' | 'unsupported-service' | 'refused';

const PUSH_PROBLEMS: ReadonlySet<string> = new Set<RemotePushProblem>([
  'unavailable',
  'unsupported-service',
  'refused',
]);

/**
 * The host cannot serve this device as it is.
 *
 * `update-relay` means the relay is older than the extension needs — the
 * extension says so plainly instead of failing obscurely. `protocol-mismatch`
 * means the two ends speak different inner protocol versions.
 */
export interface RemoteVersionNotice {
  t: 'versionNotice';
  code: 'update-relay' | 'update-extension' | 'protocol-mismatch';
  /** A sentence the user can act on. */
  message: string;
}

/** The host has revoked this device. */
export interface RemoteDeviceRevoked {
  t: 'deviceRevoked';
}

/**
 * A Wingman host → webview message, carried to the phone unchanged.
 *
 * The payload is **opaque** here: this layer checks that it is a message of
 * some kind, and the consumer validates its fields. The host's own
 * `_validateMessage` is that boundary for the webview; the phone's store
 * is it for the remote side.
 */
export interface RemoteHostPayload {
  t: 'hostMessage';
  message: unknown;
}

/**
 * A Wingman webview → host message, carried from the phone unchanged.
 *
 * Opaque for the same reason as {@link RemoteHostPayload}.
 */
export interface RemoteClientPayload {
  t: 'clientMessage';
  message: unknown;
}

/**
 * Several host messages in one frame.
 *
 * The webview gets every event as it arrives; a phone gets them in one
 * frame about every 50 ms — a phone on a mobile connection cannot use a
 * frame per delta, and every frame is counted against the relay's request
 * allowance (design doc §6.2, §5.5).
 *
 * The messages are the host's own, unchanged: each one is a `HostMessage`
 * with its `type`, exactly as the webview would have received it.
 */
export interface RemoteHostBatch {
  t: 'hostBatch';
  /** The host messages, in order. */
  messages: unknown[];
}

/** Every message that travels inside a device's encrypted session. */
export type RemoteInnerMessage =
  | RemoteHello
  | RemoteHelloReply
  | RemoteBundle
  | RemotePart
  | RemoteCatchupRequest
  | RemoteVisibility
  | RemotePushSubscribe
  | RemotePushUnsubscribe
  | RemotePushQuery
  | RemotePushStatus
  | RemoteVersionNotice
  | RemoteDeviceRevoked
  | RemoteHostPayload
  | RemoteHostBatch
  | RemoteClientPayload;

// ─── Pairing messages ────────────────────────────────────────────────────────

/** The page asks to be paired, under a name the user may have edited. */
export interface RemotePairRequest {
  t: 'pairRequest';
  /** A short device name, shown in VS Code's approval and device list. */
  name: string;
}

/**
 * The host approved the pairing: the phone's identity and its key.
 *
 * The only message that ever carries a device key. The phone imports it as a
 * non-extractable key straight away.
 */
export interface RemotePairAccepted {
  t: 'pairAccepted';
  /** The machine the phone is now paired with. */
  machine: string;
  /** The phone's device id, as the relay will know it. */
  deviceId: string;
  /** The 32-byte device key, base64. */
  deviceKey: string;
}

/**
 * The host did not pair the phone.
 *
 * `refused` — the user said no; `expired` — the code ran out before anyone
 * answered. Either way the code is spent, and a new one is needed.
 */
export interface RemotePairRejected {
  t: 'pairRejected';
  reason: 'refused' | 'expired';
}

/**
 * The page has its key: it was imported and kept.
 *
 * The host cannot see the page's connection — the relay drops a frame for a
 * page that has gone, and does not say so — so a `pairAccepted` that was
 * sent is not a key that arrived. The host keeps the device only once this
 * comes back, within `REMOTE_PAIR_CONFIRM_MS` (`remote-pairing.ts`) of the
 * answer; without it the device is withdrawn, and the list holds no phone
 * that has no key.
 *
 * The page sends it **after** the key is stored, so that the confirmation
 * means "I can connect", not "I saw the answer".
 */
export interface RemotePairConfirmed {
  t: 'pairConfirmed';
  /** The device id from `pairAccepted` — the device this confirms. */
  deviceId: string;
}

/**
 * Every message that travels inside a pairing channel.
 *
 * A separate set from {@link RemoteInnerMessage}, with its own parser: a
 * device session never accepts a pairing message, and a pairing channel
 * never accepts anything else.
 */
export type RemotePairMessage =
  | RemotePairRequest
  | RemotePairAccepted
  | RemotePairRejected
  | RemotePairConfirmed;

// ─── Parsing ─────────────────────────────────────────────────────────────────

/** The outcome of parsing an inner message. */
export type RemoteInnerParseResult =
  | { ok: true; message: RemoteInnerMessage }
  | { ok: false; reason: string };

/** True for a plain object (not an array, not null). */
/** A request number: absent, or a whole number from 0 to 2^31; null when it is neither. */
function readRef(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return isCount(value, 0, 0x7fffffff) ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True for a non-empty string within a sane length cap. */
function isShortString(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/**
 * True for a whole number within a range.
 *
 * A fractional or non-finite count is not a count: a `part` with an index of
 * 0.5 would leave a message half-joined, and a protocol version of Infinity
 * would be nonsense. Every number on the wire is a plain integer.
 */
function isCount(value: unknown, min: number, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

/** True for a base64 string. */
function isBase64(value: unknown, maxChars: number): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > maxChars) return false;
  if (value.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

/**
 * Parse a decrypted inner message.
 *
 * The peer is authenticated by the session key, but it is still a peer: a
 * bug, or a paired device that has been compromised, must not be able to
 * make the other end act on something it does not understand. Every field is
 * checked, and an unknown `t` is rejected rather than ignored.
 */
export function parseRemoteInnerMessage(raw: unknown): RemoteInnerParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };

  const t = raw['t'];
  if (typeof t !== 'string') return { ok: false, reason: 'missing t' };

  switch (t) {
    case 'hello':
      if (!isCount(raw['protocolVersion'], 1, 1000)) {
        return { ok: false, reason: 'hello: invalid protocolVersion' };
      }
      if (!isShortString(raw['loaderVersion'], 64)) {
        return { ok: false, reason: 'hello: invalid loaderVersion' };
      }
      if (typeof raw['visible'] !== 'boolean') {
        return { ok: false, reason: 'hello: invalid visible' };
      }
      const cachedUi = raw['cachedUi'];
      if (cachedUi !== undefined && !isShortString(cachedUi, 128)) {
        return { ok: false, reason: 'hello: invalid cachedUi' };
      }
      return {
        ok: true,
        message: {
          t,
          protocolVersion: raw['protocolVersion'],
          loaderVersion: raw['loaderVersion'],
          ...(cachedUi !== undefined ? { cachedUi } : {}),
          visible: raw['visible'],
        },
      };

    case 'helloReply':
      if (!isCount(raw['protocolVersion'], 1, 1000)) {
        return { ok: false, reason: 'helloReply: invalid protocolVersion' };
      }
      if (!isShortString(raw['room'], 128)) {
        return { ok: false, reason: 'helloReply: invalid room' };
      }
      if (!isShortString(raw['uiVersion'], 64)) {
        return { ok: false, reason: 'helloReply: invalid uiVersion' };
      }
      if (!isShortString(raw['uiHash'], 128)) {
        return { ok: false, reason: 'helloReply: invalid uiHash' };
      }
      if (!isCount(raw['uiBytes'], 0, 64 * 1024 * 1024)) {
        return { ok: false, reason: 'helloReply: invalid uiBytes' };
      }
      const roomName = raw['roomName'];
      if (roomName !== undefined && !isShortString(roomName, 512)) {
        return { ok: false, reason: 'helloReply: invalid roomName' };
      }
      return {
        ok: true,
        message: {
          t,
          protocolVersion: raw['protocolVersion'],
          room: raw['room'],
          ...(roomName !== undefined ? { roomName } : {}),
          uiVersion: raw['uiVersion'],
          uiHash: raw['uiHash'],
          uiBytes: raw['uiBytes'],
        },
      };

    case 'bundle':
      if (!isShortString(raw['uiHash'], 128)) {
        return { ok: false, reason: 'bundle: invalid uiHash' };
      }
      // Bounded by what a receiver joins at all: the bundle arrives in parts,
      // and the whole message may not be larger than that.
      if (!isBase64(raw['data'], REMOTE_MAX_JOINED_BYTES)) {
        return { ok: false, reason: 'bundle: invalid data' };
      }
      return { ok: true, message: { t, uiHash: raw['uiHash'], data: raw['data'] } };

    case 'part': {
      if (!isShortString(raw['id'], REMOTE_MAX_PART_ID_CHARS)) {
        return { ok: false, reason: 'part: invalid id' };
      }
      // A message that fits in one part travels whole, so a part always has
      // company; and the count is bounded by the largest message a receiver
      // joins.
      const count = raw['count'];
      if (!isCount(count, 2, REMOTE_MAX_PARTS)) {
        return { ok: false, reason: 'part: invalid count' };
      }
      if (!isCount(raw['index'], 0, count - 1)) {
        return { ok: false, reason: 'part: invalid index' };
      }
      if (!isBase64(raw['data'], Math.ceil(REMOTE_PART_BYTES / 3) * 4)) {
        return { ok: false, reason: 'part: invalid data' };
      }
      if (decodedLengthOf(raw['data']) > REMOTE_PART_BYTES) {
        return { ok: false, reason: 'part: the slice is too large' };
      }
      return {
        ok: true,
        message: { t, id: raw['id'], index: raw['index'], count, data: raw['data'] },
      };
    }

    case 'catchup':
      return { ok: true, message: { t } };

    case 'visibility':
      if (typeof raw['visible'] !== 'boolean') {
        return { ok: false, reason: 'visibility: invalid visible' };
      }
      return { ok: true, message: { t, visible: raw['visible'] } };

    case 'pushSubscribe':
      if (raw['subscription'] === undefined || raw['subscription'] === null) {
        return { ok: false, reason: 'pushSubscribe: missing subscription' };
      }
      if (!isShortString(raw['vapidPublicKey'], 128)) {
        return { ok: false, reason: 'pushSubscribe: invalid vapidPublicKey' };
      }
      const subscribeRef = readRef(raw['ref']);
      if (subscribeRef === null) return { ok: false, reason: 'pushSubscribe: invalid ref' };
      return {
        ok: true,
        message: {
          t,
          subscription: raw['subscription'],
          vapidPublicKey: raw['vapidPublicKey'],
          ...(subscribeRef !== undefined ? { ref: subscribeRef } : {}),
        },
      };

    case 'pushUnsubscribe': {
      const endpoint = raw['endpoint'];
      if (endpoint !== undefined && !isShortString(endpoint, 2048)) {
        return { ok: false, reason: 'pushUnsubscribe: invalid endpoint' };
      }
      const unsubscribeRef = readRef(raw['ref']);
      if (unsubscribeRef === null) return { ok: false, reason: 'pushUnsubscribe: invalid ref' };
      return {
        ok: true,
        message: {
          t,
          ...(endpoint !== undefined ? { endpoint } : {}),
          ...(unsubscribeRef !== undefined ? { ref: unsubscribeRef } : {}),
        },
      };
    }

    case 'pushQuery': {
      const queryRef = readRef(raw['ref']);
      if (queryRef === null) return { ok: false, reason: 'pushQuery: invalid ref' };
      return { ok: true, message: queryRef !== undefined ? { t, ref: queryRef } : { t } };
    }

    case 'pushStatus': {
      if (typeof raw['subscribed'] !== 'boolean') {
        return { ok: false, reason: 'pushStatus: invalid subscribed' };
      }
      const publicKey = raw['publicKey'];
      if (publicKey !== undefined && !isShortString(publicKey, 128)) {
        return { ok: false, reason: 'pushStatus: invalid publicKey' };
      }
      const problem = raw['problem'];
      if (problem !== undefined && (typeof problem !== 'string' || !PUSH_PROBLEMS.has(problem))) {
        return { ok: false, reason: 'pushStatus: invalid problem' };
      }
      const statusRef = readRef(raw['ref']);
      if (statusRef === null) return { ok: false, reason: 'pushStatus: invalid ref' };
      return {
        ok: true,
        message: {
          t,
          ...(statusRef !== undefined ? { ref: statusRef } : {}),
          subscribed: raw['subscribed'],
          ...(publicKey !== undefined ? { publicKey } : {}),
          ...(problem !== undefined ? { problem: problem as RemotePushProblem } : {}),
        },
      };
    }

    case 'versionNotice':
      if (
        raw['code'] !== 'update-relay' &&
        raw['code'] !== 'update-extension' &&
        raw['code'] !== 'protocol-mismatch'
      ) {
        return { ok: false, reason: 'versionNotice: invalid code' };
      }
      if (!isShortString(raw['message'], 1024)) {
        return { ok: false, reason: 'versionNotice: invalid message' };
      }
      return { ok: true, message: { t, code: raw['code'], message: raw['message'] } };

    case 'deviceRevoked':
      return { ok: true, message: { t } };

    case 'hostMessage':
      // The payload is opaque here — only that it is a message of some kind
      // is checked; the consumer validates its fields.
      if (!isPlainObject(raw['message'])) {
        return { ok: false, reason: 'hostMessage: invalid message' };
      }
      if (typeof raw['message']['type'] !== 'string') {
        return { ok: false, reason: 'hostMessage: message has no type' };
      }
      return { ok: true, message: { t, message: raw['message'] } };

    case 'hostBatch': {
      // The payload is opaque here, like the single message's: the consumer
      // validates the messages themselves.
      if (!Array.isArray(raw['messages'])) {
        return { ok: false, reason: 'hostBatch: invalid messages' };
      }
      if (raw['messages'].length > REMOTE_MAX_BATCH_MESSAGES) {
        return { ok: false, reason: 'hostBatch: too many messages' };
      }
      for (const message of raw['messages']) {
        if (!isPlainObject(message)) {
          return { ok: false, reason: 'hostBatch: a message is not an object' };
        }
        if (typeof message['type'] !== 'string') {
          return { ok: false, reason: 'hostBatch: a message has no type' };
        }
      }
      return { ok: true, message: { t, messages: raw['messages'] } };
    }

    case 'clientMessage':
      if (!isPlainObject(raw['message'])) {
        return { ok: false, reason: 'clientMessage: invalid message' };
      }
      if (typeof raw['message']['type'] !== 'string') {
        return { ok: false, reason: 'clientMessage: message has no type' };
      }
      return { ok: true, message: { t, message: raw['message'] } };

    default:
      return { ok: false, reason: `unknown t: ${t}` };
  }
}

/** The outcome of parsing a cleartext handshake message. */
export type RemoteHandshakeParseResult =
  | { ok: true; message: RemoteHandshakeMessage }
  | { ok: false; reason: string };

/**
 * Parse the cleartext handshake message.
 *
 * The first two messages of a connection travel unencrypted, so they get
 * their own strict parser rather than being folded into
 * {@link parseRemoteInnerMessage}.
 */
export function parseRemoteHandshakeMessage(raw: unknown): RemoteHandshakeParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };

  if (typeof raw['v'] === 'number') {
    if (!isCount(raw['v'], 1, 1000)) {
      return { ok: false, reason: 'handshake: invalid version' };
    }
    if (!isShortString(raw['device'], 128)) {
      return { ok: false, reason: 'handshake: invalid device' };
    }
    if (!isShortString(raw['nD'], 256)) {
      return { ok: false, reason: 'handshake: invalid nD' };
    }
    return { ok: true, message: { v: raw['v'], device: raw['device'], nD: raw['nD'] } };
  }

  if (typeof raw['nH'] === 'string') {
    if (!isShortString(raw['nH'], 256)) {
      return { ok: false, reason: 'handshake: invalid nH' };
    }
    if (!isShortString(raw['proof'], 4096)) {
      return { ok: false, reason: 'handshake: invalid proof' };
    }
    return { ok: true, message: { nH: raw['nH'], proof: raw['proof'] } };
  }

  return { ok: false, reason: 'handshake: neither init nor challenge' };
}

/** The outcome of parsing a pairing handshake message. */
export type RemotePairHandshakeParseResult =
  | { ok: true; message: RemotePairHandshakeMessage }
  | { ok: false; reason: string };

/**
 * Parse a cleartext message on a pairing channel — `{v, nP}` from the page,
 * `{nH}` from the host.
 *
 * Its own parser, so that a device's handshake message is not accepted on a
 * pairing channel nor the other way round: a message with a `device` or a
 * `proof` field is refused here.
 */
export function parseRemotePairHandshakeMessage(raw: unknown): RemotePairHandshakeParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };
  if ('device' in raw || 'proof' in raw) {
    return { ok: false, reason: 'pair handshake: a device handshake message' };
  }

  if (typeof raw['v'] === 'number') {
    if (!isCount(raw['v'], 1, 1000)) {
      return { ok: false, reason: 'pair handshake: invalid version' };
    }
    if (!isShortString(raw['nP'], 256)) {
      return { ok: false, reason: 'pair handshake: invalid nP' };
    }
    return { ok: true, message: { v: raw['v'], nP: raw['nP'] } };
  }

  if (typeof raw['nH'] === 'string') {
    if (!isShortString(raw['nH'], 256)) {
      return { ok: false, reason: 'pair handshake: invalid nH' };
    }
    return { ok: true, message: { nH: raw['nH'] } };
  }

  return { ok: false, reason: 'pair handshake: neither init nor challenge' };
}

/** The outcome of parsing a pairing message. */
export type RemotePairParseResult =
  | { ok: true; message: RemotePairMessage }
  | { ok: false; reason: string };

/**
 * Parse a decrypted message on a pairing channel.
 *
 * Strict for the same reason as {@link parseRemoteInnerMessage}, and the
 * device key is checked to be exactly 32 bytes: a phone must not import a
 * short key and believe itself paired.
 */
export function parseRemotePairMessage(raw: unknown): RemotePairParseResult {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not an object' };

  const t = raw['t'];
  if (typeof t !== 'string') return { ok: false, reason: 'missing t' };

  switch (t) {
    case 'pairRequest': {
      const name = raw['name'];
      if (!isValidDeviceName(name)) {
        return { ok: false, reason: 'pairRequest: invalid name' };
      }
      return { ok: true, message: { t, name } };
    }

    case 'pairConfirmed':
      if (!isShortString(raw['deviceId'], 128)) {
        return { ok: false, reason: 'pairConfirmed: invalid deviceId' };
      }
      return { ok: true, message: { t, deviceId: raw['deviceId'] } };

    case 'pairAccepted':
      if (!isShortString(raw['machine'], 128)) {
        return { ok: false, reason: 'pairAccepted: invalid machine' };
      }
      if (!isShortString(raw['deviceId'], 128)) {
        return { ok: false, reason: 'pairAccepted: invalid deviceId' };
      }
      // 32 bytes of base64 is 44 characters, one `=` of padding.
      if (!isBase64(raw['deviceKey'], 44) || decodedLengthOf(raw['deviceKey']) !== 32) {
        return { ok: false, reason: 'pairAccepted: invalid deviceKey' };
      }
      return {
        ok: true,
        message: {
          t,
          machine: raw['machine'],
          deviceId: raw['deviceId'],
          deviceKey: raw['deviceKey'],
        },
      };

    case 'pairRejected':
      if (raw['reason'] !== 'refused' && raw['reason'] !== 'expired') {
        return { ok: false, reason: 'pairRejected: invalid reason' };
      }
      return { ok: true, message: { t, reason: raw['reason'] } };

    default:
      return { ok: false, reason: `unknown t on a pairing channel: ${t}` };
  }
}
