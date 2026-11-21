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
 * ## What is not here
 *
 * The Wingman messages themselves are not redefined — the phone is a second
 * consumer of the *existing* host↔webview contract in
 * `src/shared/messages.ts`, and a `HostMessage` or `WebviewMessage` travels
 * inside {@link RemoteHostPayload} / {@link RemoteClientPayload} unchanged.
 * That is what makes the phone a second window onto the same session rather
 * than a parallel implementation of it.
 *
 * See `docs/design/remote-control.md` §5.3 and §8.1.
 */

import { decodedLengthOf } from './remote-envelope';

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Maximum size of one UI bundle chunk, in bytes of *compressed* data.
 *
 * The bundle travels through the encrypted channel as base64, so the chunk
 * size is what keeps a frame inside the relay's 1 MiB limit: 512 KiB of
 * compressed data becomes ~700 KiB of base64, which still fits.
 */
export const REMOTE_BUNDLE_CHUNK_BYTES = 512 * 1024;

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

/** The host is about to send the UI bundle. */
export interface RemoteBundleStart {
  t: 'bundleStart';
  /** SHA-256 of the bundle that follows, hex. */
  uiHash: string;
  /** Number of chunks to expect. */
  chunks: number;
}

/** One chunk of the gzip-compressed UI bundle, base64. */
export interface RemoteBundleChunk {
  t: 'bundleChunk';
  /** Zero-based index of this chunk. */
  index: number;
  /** The compressed chunk, base64. */
  data: string;
}

/** The last chunk of the UI bundle. */
export interface RemoteBundleEnd {
  t: 'bundleEnd';
  /** SHA-256 of the bundle that was sent, hex. */
  uiHash: string;
}

/** The device asks for a fresh transcript and status. */
export interface RemoteCatchupRequest {
  t: 'catchup';
}

/** The device subscribes to push notifications. */
export interface RemotePushSubscribe {
  t: 'pushSubscribe';
  /** The browser's push subscription, verbatim. */
  subscription: unknown;
}

/** The device unsubscribes from push notifications. */
export interface RemotePushUnsubscribe {
  t: 'pushUnsubscribe';
  /** The push endpoint being removed. */
  endpoint: string;
}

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

/** Every message that travels inside the encrypted channel. */
export type RemoteInnerMessage =
  | RemoteHello
  | RemoteHelloReply
  | RemoteBundleStart
  | RemoteBundleChunk
  | RemoteBundleEnd
  | RemoteCatchupRequest
  | RemotePushSubscribe
  | RemotePushUnsubscribe
  | RemoteVersionNotice
  | RemoteDeviceRevoked
  | RemoteHostPayload
  | RemoteClientPayload;

// ─── Parsing ─────────────────────────────────────────────────────────────────

/** The outcome of parsing an inner message. */
export type RemoteInnerParseResult =
  | { ok: true; message: RemoteInnerMessage }
  | { ok: false; reason: string };

/** True for a plain object (not an array, not null). */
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
 * A fractional or non-finite count is not a count: `bundleChunk` with an
 * index of 0.5 would leave the bundle half-assembled, and a protocol
 * version of Infinity would be nonsense. Every number on the wire is a
 * plain integer.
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

    case 'bundleStart':
      if (!isShortString(raw['uiHash'], 128)) {
        return { ok: false, reason: 'bundleStart: invalid uiHash' };
      }
      if (!isCount(raw['chunks'], 1, 4096)) {
        return { ok: false, reason: 'bundleStart: invalid chunks' };
      }
      return { ok: true, message: { t, uiHash: raw['uiHash'], chunks: raw['chunks'] } };

    case 'bundleChunk':
      if (!isCount(raw['index'], 0, 4095)) {
        return { ok: false, reason: 'bundleChunk: invalid index' };
      }
      // The chunk is base64 of the compressed bytes, and it may not be
      // larger than the chunk size the protocol allows.
      if (!isBase64(raw['data'], Math.ceil((REMOTE_BUNDLE_CHUNK_BYTES * 4) / 3) + 4)) {
        return { ok: false, reason: 'bundleChunk: invalid data' };
      }
      if (decodedLengthOf(raw['data']) > REMOTE_BUNDLE_CHUNK_BYTES) {
        return { ok: false, reason: 'bundleChunk: the chunk is too large' };
      }
      return { ok: true, message: { t, index: raw['index'], data: raw['data'] } };

    case 'bundleEnd':
      if (!isShortString(raw['uiHash'], 128)) {
        return { ok: false, reason: 'bundleEnd: invalid uiHash' };
      }
      return { ok: true, message: { t, uiHash: raw['uiHash'] } };

    case 'catchup':
      return { ok: true, message: { t } };

    case 'pushSubscribe':
      if (raw['subscription'] === undefined || raw['subscription'] === null) {
        return { ok: false, reason: 'pushSubscribe: missing subscription' };
      }
      return { ok: true, message: { t, subscription: raw['subscription'] } };

    case 'pushUnsubscribe':
      if (!isShortString(raw['endpoint'], 2048)) {
        return { ok: false, reason: 'pushUnsubscribe: invalid endpoint' };
      }
      return { ok: true, message: { t, endpoint: raw['endpoint'] } };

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
