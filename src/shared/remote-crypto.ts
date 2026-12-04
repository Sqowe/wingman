/**
 * Frame encryption for Remote Control — the phone's end of the channel.
 *
 * This module is the only piece of cryptography Remote Control has. It turns a
 * plaintext message into a sealed frame and back, and it derives the per-
 * connection session key both ends use.
 *
 * ## Where it runs
 *
 * The **same file** serves both ends:
 *
 * - the extension host (Node) passes `require('node:crypto').webcrypto`;
 * - the phone (browser) passes `crypto` (WebCrypto is only available in a
 *   secure context — the relay page is HTTPS).
 *
 * Nothing here touches `vscode`, `Buffer`, `window` or `process`: the host's
 * Node is old enough (VS Code 1.82 ships Node 16) that `globalThis.crypto`,
 * `CompressionStream` and `structuredClone` are all missing, and the browser
 * has none of Node's. The platform's WebCrypto object is therefore *injected*
 * by the caller, and every binary value crosses the boundary as a
 * `Uint8Array`.
 *
 * ## Why the crypto is injected rather than imported
 *
 * It keeps the module testable without a `vscode` mock and without a browser:
 * the unit tests run it against Node's WebCrypto directly. It also means the
 * module never has to know which Node it is on, so raising
 * `engines.vscode` later would not touch this file at all.
 *
 * ## Two HKDF paths, and why both exist
 *
 * A session key is `HKDF-SHA-256(deviceKey, salt = nD‖nH, info)`. The device
 * key is 32 random bytes. But:
 *
 * - the **host** stores the device key as raw bytes in `SecretStorage`, so it
 *   can run HKDF itself;
 * - the **phone** imports the device key as a **non-extractable** `CryptoKey`
 *   (design doc §5.2), and a non-extractable key cannot be exported — so the
 *   phone cannot run a hand-rolled HKDF over it. Manual HKDF needs the raw
 *   input keying material to compute `PRK = HMAC(salt, ikm)`.
 *
 * The phone must therefore use the platform's HKDF with the key itself as the
 * base key (`deriveBits` with an `HKDF` algorithm). `deriveBits` with HKDF is
 * documented from Node v15.0.0, so it is available on the VS Code floor;
 * `deriveKey` with HKDF is the less certain one, which is why both sides use
 * `deriveBits` → `importKey('raw', …)` rather than `deriveKey` directly.
 *
 * Both paths implement the same RFC 5869 function, so they produce identical
 * bytes. The test suite asserts exactly that, and checks the hand-rolled one
 * against the RFC's published test vectors — which makes the hand-rolled path
 * an oracle for the platform path instead of a second, unaudited
 * implementation.
 *
 * ## The frame format
 *
 * A sealed frame is `iv ‖ ciphertext ‖ tag`:
 *
 * ```
 *   0        12                    12+n            12+n+16
 *   +--------+---------------------+---------------+---------------+
 *   |   IV   |     ciphertext      |     GCM tag   |               |
 *   +--------+---------------------+---------------+---------------+
 * ```
 *
 * - **IV** — 4 bytes of direction tag ‖ 8 bytes of counter, big-endian.
 *   The counter starts at 0 and must grow by *exactly one* per frame. The
 *   receiver checks the counter **before** decrypting. Not because the IV is
 *   unprotected — it is: GCM derives its tag mask from the IV, so a frame
 *   whose IV was changed fails authentication (NIST SP 800-38D) — but because
 *   authentication alone cannot see a frame that is *replayed unchanged*, or
 *   two genuine frames that arrive in the wrong order: each of those carries
 *   a valid tag. The expected counter is what rejects them, and checking it
 *   first means such a frame costs no decryption.
 * - **AAD** — `room ‖ device`, length-prefixed so the concatenation is
 *   unambiguous. It binds a frame to one room and one device: a frame stolen
 *   from another room will not authenticate.
 *
 * Every frame is sealed under a **fresh per-connection key**, so the counter
 * IVs cannot repeat across connections.
 *
 * See `docs/design/remote-control.md` §5.3.
 */

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Version of the inner (encrypted) protocol. Sent in the `hello` message and
 * checked by the host, which answers with a version notice rather than
 * failing — a phone running a newer loader than the relay understands must
 * say so plainly instead of breaking silently.
 */
export const REMOTE_PROTOCOL_VERSION = 1;

/** HKDF `info` prefix for the per-connection session key. */
export const REMOTE_SESSION_INFO = 'wingman-session-v1';

/** HKDF `info` prefix for the pairing channel key. */
export const REMOTE_PAIR_INFO = 'wingman-pair-v1';

/** Size of the device key, in bytes. */
export const REMOTE_DEVICE_KEY_BYTES = 32;

/** Size of the derived AES-256 session key, in bytes. */
export const REMOTE_SESSION_KEY_BYTES = 32;

/** Size of the pairing secret, in bytes. */
export const REMOTE_PAIR_SECRET_BYTES = 32;

/** Size of the session key, in bits (AES-256). */
export const REMOTE_SESSION_KEY_BITS = 256;

/**
 * The plaintext the host's handshake proof carries.
 *
 * A fixed, versioned string rather than random bytes: its purpose is to show
 * the device that the key it derived is the right key for this protocol, and
 * a constant says so unambiguously.
 */
export const REMOTE_PROOF_PLAINTEXT = 'wingman-relay-proof-v1';

/** Bytes of the per-frame IV taken by the direction tag. */
export const FRAME_DIRECTION_BYTES = 4;

/** Bytes of the per-frame IV taken by the counter. */
export const FRAME_COUNTER_BYTES = 8;

/** Total IV length: direction tag ‖ counter. */
export const FRAME_IV_BYTES = FRAME_DIRECTION_BYTES + FRAME_COUNTER_BYTES;

/** Length of the AES-GCM authentication tag, in bytes. */
export const FRAME_TAG_BYTES = 16;

/** Length of the nonce exchanged during the handshake, in bytes. */
export const REMOTE_NONCE_BYTES = 16;

/** Direction tag for a frame sent by the host towards a device. */
export const DIRECTION_HOST_TO_DEVICE = 0x00000001;

/** Direction tag for a frame sent by a device towards the host. */
export const DIRECTION_DEVICE_TO_HOST = 0x00000002;

/**
 * Direction tag for the handshake proof.
 *
 * The proof is not a frame: it is a one-off artifact of the handshake, and it
 * deliberately does **not** consume a frame counter, so both directions start
 * their frame counters at zero.
 */
export const DIRECTION_HANDSHAKE_PROOF = 0x00000003;

// ─── Platform types ──────────────────────────────────────────────────────────

/**
 * The subset of WebCrypto's `CryptoKey` this module uses.
 *
 * Declared locally rather than taken from the DOM lib: the extension host
 * compiles with `lib: ES2022` and no DOM, so `CryptoKey` is not a global type
 * there, and the browser's `CryptoKey` must be assignable to this shape.
 */
export interface RemoteCryptoKey {
  readonly type: string;
  readonly algorithm: { name: string };
  readonly extractable: boolean;
  readonly usages: string[];
}

/**
 * An algorithm descriptor.
 *
 * Deliberately loose: WebCrypto's own algorithm types differ per operation
 * (and between the DOM lib and Node's), and every field beyond `name` is
 * optional here so a platform's `SubtleCrypto` satisfies this interface
 * without a cast at the call site.
 */
export interface RemoteAlgorithm {
  name: string;
  hash?: string | { name: string };
  length?: number;
  salt?: unknown;
  info?: unknown;
  iv?: unknown;
  additionalData?: unknown;
  tagLength?: number;
}

/**
 * The subset of WebCrypto's `SubtleCrypto` this module uses.
 *
 * Binary inputs are typed `unknown` on purpose. The DOM lib types them as
 * `BufferSource` (`ArrayBufferView | ArrayBuffer`), which is *not* assignable
 * to `Uint8Array`; typing them `unknown` keeps the platform's `SubtleCrypto`
 * assignable to this interface without a cast, and the values are normalised
 * once inside {@link toBytes}.
 */
export interface RemoteSubtle {
  importKey(
    format: 'raw',
    keyData: unknown,
    algorithm: RemoteAlgorithm,
    extractable: boolean,
    keyUsages: string[],
  ): Promise<RemoteCryptoKey>;
  deriveBits(
    algorithm: RemoteAlgorithm,
    baseKey: RemoteCryptoKey,
    length: number,
  ): Promise<ArrayBuffer>;
  sign(
    algorithm: RemoteAlgorithm,
    key: RemoteCryptoKey,
    data: unknown,
  ): Promise<ArrayBuffer>;
  encrypt(
    algorithm: RemoteAlgorithm,
    key: RemoteCryptoKey,
    data: unknown,
  ): Promise<ArrayBuffer>;
  decrypt(
    algorithm: RemoteAlgorithm,
    key: RemoteCryptoKey,
    data: unknown,
  ): Promise<ArrayBuffer>;
  digest(algorithm: RemoteAlgorithm, data: unknown): Promise<ArrayBuffer>;
}

/**
 * The platform's WebCrypto entry point.
 *
 * The browser's `crypto` and Node's `webcrypto` both satisfy this shape.
 */
export interface RemoteCrypto {
  readonly subtle: RemoteSubtle;
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

// ─── Errors ───────────────────────────────────────────────────────────────────

/** Why a crypto operation failed. */
export type RemoteCryptoErrorCode =
  /** The frame's counter was not the expected one (replay, reorder, gap). */
  | 'counter-mismatch'
  /** The frame did not authenticate (tampered, wrong key, wrong AAD). */
  | 'auth-failed'
  /** The frame was structurally wrong (too short, bad base64, bad length). */
  | 'malformed-frame'
  /** The key material was unusable (wrong size, not a key, not raw bytes). */
  | 'bad-key-material';

/** A crypto failure with a machine-readable cause. */
export class RemoteCryptoError extends Error {
  constructor(
    public readonly code: RemoteCryptoErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteCryptoError';
  }
}

// ─── Byte helpers ────────────────────────────────────────────────────────────

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** UTF-8 encode a string. */
export function utf8(text: string): Uint8Array {
  return textEncoder.encode(text);
}

/**
 * Normalise any binary value into a `Uint8Array` view.
 *
 * Accepts a `Uint8Array`, any other `ArrayBufferView` (its bytes are copied
 * out of the possibly-larger backing buffer) and a bare `ArrayBuffer`.
 * Anything else is a programming error and throws.
 */
export function toBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
  }
  throw new RemoteCryptoError('malformed-frame', 'expected binary data');
}

/** Concatenate byte arrays into one new buffer. */
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Encode a number as 4 big-endian bytes. */
export function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

/** Encode a number as 8 big-endian bytes (the frame counter). */
export function u64be(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setUint32(0, Math.floor(value / 0x100000000), false);
  new DataView(out.buffer).setUint32(4, value >>> 0, false);
  return out;
}

/** Decode 4 big-endian bytes into a number. */
export function readU32be(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
}

/** Decode 8 big-endian bytes into a number. */
export function readU64be(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0, false) * 0x100000000 + view.getUint32(4, false);
}

/** Constant-time-ish comparison of two byte arrays (length + content). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ─── Base64 ──────────────────────────────────────────────────────────────────

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Base64-encode bytes (standard alphabet, `=` padded).
 *
 * Hand-rolled rather than `btoa`: `btoa` is Latin-1 only, so binary has to be
 * funneled through a string first, and `Buffer` does not exist in the browser.
 * The wire format needs base64 in both places, and one implementation that
 * behaves identically in both is worth the twenty lines.
 */
export function base64Encode(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_ALPHABET[(n >> 18) & 63];
    out += B64_ALPHABET[(n >> 12) & 63];
    out += B64_ALPHABET[(n >> 6) & 63];
    out += B64_ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >> 18) & 63];
    out += B64_ALPHABET[(n >> 12) & 63];
    out += '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_ALPHABET[(n >> 18) & 63];
    out += B64_ALPHABET[(n >> 12) & 63];
    out += B64_ALPHABET[(n >> 6) & 63];
    out += '=';
  }
  return out;
}

/**
 * Decode a base64 string into bytes.
 *
 * Strict: whitespace, stray characters and a wrong length are all rejected
 * rather than silently ignored — the input is a ciphertext from the wire, and
 * a decoder that "fixes" malformed input hides the tampering it is meant to
 * expose.
 */
export function base64Decode(text: string): Uint8Array {
  if (text.length % 4 !== 0) {
    throw new RemoteCryptoError('malformed-frame', 'base64 length is not a multiple of 4');
  }
  if (text.length === 0) return new Uint8Array(0);

  let padding = 0;
  if (text.endsWith('==')) padding = 2;
  else if (text.endsWith('=')) padding = 1;

  const body = text.slice(0, text.length - padding);
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let outIndex = 0;
  let accumulator = 0;
  let bits = 0;

  for (const char of body) {
    const value = B64_ALPHABET.indexOf(char);
    if (value < 0) {
      throw new RemoteCryptoError('malformed-frame', `invalid base64 character ${JSON.stringify(char)}`);
    }
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[outIndex++] = (accumulator >> bits) & 0xff;
    }
  }
  return out;
}

/**
 * Base64url-encode bytes, without padding (RFC 4648 §5).
 *
 * For values that travel in a URL — the pairing secret in the link's
 * fragment, the pairing id in a query — where `+`, `/` and `=` would need
 * escaping.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode an unpadded base64url string.
 *
 * As strict as {@link base64Decode}: a character outside the URL alphabet,
 * padding, or a length no byte count produces is rejected.
 */
export function base64UrlDecode(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new RemoteCryptoError('malformed-frame', 'not an unpadded base64url string');
  }
  const standard = text.replace(/-/g, '+').replace(/_/g, '/');
  return base64Decode(standard + '='.repeat((4 - (standard.length % 4)) % 4));
}

// ─── Randomness ──────────────────────────────────────────────────────────────

/**
 * Fill a buffer with cryptographically strong random bytes.
 *
 * The caller owns randomness generation on purpose: the host needs the device
 * key and the pairing secret, the phone needs its nonce, and both already
 * hold a `Crypto` object — so the module stays a pure transformation.
 */
export function randomBytes(crypto: RemoteCrypto, length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0) {
    throw new RemoteCryptoError('bad-key-material', `invalid random length ${length}`);
  }
  if (length === 0) return new Uint8Array(0);
  return crypto.getRandomValues(new Uint8Array(length));
}

// ─── HKDF (RFC 5869) ─────────────────────────────────────────────────────────

/**
 * HKDF-SHA-256 over raw keying material — the hand-rolled path.
 *
 * `HKDF-Extract` is `PRK = HMAC-SHA-256(salt, ikm)`; `HKDF-Expand` is
 * `T(i) = HMAC-SHA-256(PRK, T(i-1) ‖ info ‖ i)`. HMAC is reached through
 * `subtle.sign({name:'HMAC'}, key, data)`, which is exactly HMAC with an
 * arbitrary key.
 *
 * An all-zero salt of hash length is used when none is given, which is what
 * RFC 5869 specifies for the omitted case.
 */
export async function hkdfSha256(
  crypto: RemoteCrypto,
  ikm: Uint8Array,
  salt: Uint8Array | undefined,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(length) || length <= 0 || length > 255 * 32) {
    throw new RemoteCryptoError('bad-key-material', `invalid HKDF output length ${length}`);
  }

  const hashLen = 32;
  const saltBytes = salt && salt.length > 0 ? salt : new Uint8Array(hashLen);

  // Extract.
  const saltKey = await crypto.subtle.importKey(
    'raw',
    saltBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const prk = toBytes(await crypto.subtle.sign({ name: 'HMAC' }, saltKey, ikm));

  // Expand.
  const prkKey = await crypto.subtle.importKey(
    'raw',
    prk,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const blocks: Uint8Array[] = [];
  let previous = new Uint8Array(0);
  let produced = 0;
  for (let counter = 1; counter <= Math.ceil(length / hashLen); counter++) {
    const block = toBytes(
      await crypto.subtle.sign(
        { name: 'HMAC' },
        prkKey,
        concatBytes(previous, info, new Uint8Array([counter])),
      ),
    );
    blocks.push(block);
    previous = block;
    produced += block.length;
  }
  return concatBytes(...blocks).slice(0, length);
}

/**
 * HKDF-SHA-256 with a `CryptoKey` as the base key — the platform path.
 *
 * The only path available when the key material is non-extractable (the
 * phone's device key). Produces the same bytes as {@link hkdfSha256}; the
 * test suite asserts that.
 */
export async function hkdfSha256FromKey(
  crypto: RemoteCrypto,
  baseKey: RemoteCryptoKey,
  salt: Uint8Array | undefined,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  if (!Number.isInteger(length) || length <= 0) {
    throw new RemoteCryptoError('bad-key-material', `invalid HKDF output length ${length}`);
  }
  const saltBytes = salt && salt.length > 0 ? salt : new Uint8Array(32);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info },
    baseKey,
    // `deriveBits` counts the output in *bits*; every length in this module is
    // in bytes.
    length * 8,
  );
  return toBytes(bits);
}

// ─── Session key ─────────────────────────────────────────────────────────────

/**
 * HKDF `info` for a session key: the protocol tag, then the room id.
 *
 * The room id is length-prefixed so the concatenation cannot be ambiguous —
 * two different (tag, room) pairs must never produce the same `info`.
 */
export function sessionKeyInfo(room: string): Uint8Array {
  const roomBytes = utf8(room);
  return concatBytes(utf8(REMOTE_SESSION_INFO), u32be(roomBytes.length), roomBytes);
}

/** HKDF `info` for the pairing channel key. */
export function pairKeyInfo(): Uint8Array {
  return utf8(REMOTE_PAIR_INFO);
}

/** The handshake salt: the device's nonce followed by the host's nonce. */
export function sessionKeySalt(deviceNonce: Uint8Array, hostNonce: Uint8Array): Uint8Array {
  if (deviceNonce.length !== REMOTE_NONCE_BYTES || hostNonce.length !== REMOTE_NONCE_BYTES) {
    throw new RemoteCryptoError('bad-key-material', 'handshake nonces have the wrong length');
  }
  return concatBytes(deviceNonce, hostNonce);
}

/**
 * Import raw bytes as a non-extractable AES-GCM key.
 *
 * Non-extractable on both ends: the session key is derived per connection and
 * has no reason to leave the platform's key store.
 */
export async function importAesKey(crypto: RemoteCrypto, raw: Uint8Array): Promise<RemoteCryptoKey> {
  if (raw.length !== REMOTE_SESSION_KEY_BYTES) {
    throw new RemoteCryptoError(
      'bad-key-material',
      `an AES-256 key is ${REMOTE_SESSION_KEY_BYTES} bytes, got ${raw.length}`,
    );
  }
  return crypto.subtle.importKey(
    'raw',
    raw,
    { name: 'AES-GCM', length: REMOTE_SESSION_KEY_BITS },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Import a device key on the phone: **non-extractable**, and good for one
 * thing only — deriving the session keys of its connections.
 *
 * The device key is the one secret a phone holds. Imported this way, the
 * page's own code cannot read it back out of the key store — not the loader,
 * and not a UI that has gone wrong — and the key can be kept in IndexedDB as
 * a key object rather than as bytes (design doc §5.2). The session key is
 * then derived with the platform's HKDF, the only path a key that cannot be
 * exported allows ({@link hkdfSha256FromKey}).
 */
export async function importDeviceKey(
  crypto: RemoteCrypto,
  raw: Uint8Array,
): Promise<RemoteCryptoKey> {
  if (raw.length !== REMOTE_DEVICE_KEY_BYTES) {
    throw new RemoteCryptoError(
      'bad-key-material',
      `a device key is ${REMOTE_DEVICE_KEY_BYTES} bytes, got ${raw.length}`,
    );
  }
  return crypto.subtle.importKey('raw', raw, { name: 'HKDF' }, false, ['deriveBits']);
}

/**
 * Derive the per-connection session key.
 *
 * Accepts either raw keying material (the host's device key) or a
 * `CryptoKey` (the phone's non-extractable device key) and picks the
 * matching HKDF path. Both paths yield the same key.
 *
 * Raw keying material is checked against the protocol's size: a device key
 * is 32 bytes, and a shorter or longer one would derive a session that
 * both ends agree on and nobody else could guess — which is exactly the
 * kind of weakness that should fail closed instead.
 */
export async function deriveSessionKey(
  crypto: RemoteCrypto,
  deviceKey: Uint8Array | RemoteCryptoKey,
  salt: Uint8Array,
  info: Uint8Array,
): Promise<RemoteCryptoKey> {
  if (deviceKey instanceof Uint8Array && deviceKey.length !== REMOTE_DEVICE_KEY_BYTES) {
    throw new RemoteCryptoError(
      'bad-key-material',
      `a device key is ${REMOTE_DEVICE_KEY_BYTES} bytes, got ${deviceKey.length}`,
    );
  }
  const raw =
    deviceKey instanceof Uint8Array
      ? await hkdfSha256(crypto, deviceKey, salt, info, REMOTE_SESSION_KEY_BITS / 8)
      : await hkdfSha256FromKey(crypto, deviceKey, salt, info, REMOTE_SESSION_KEY_BITS / 8);
  return importAesKey(crypto, raw);
}

/**
 * Derive the pairing channel key: `HKDF(s, salt = nP‖nH, "wingman-pair-v1")`.
 *
 * The nonces from both sides are what make the key unique to one pairing
 * connection. A key derived from the secret alone would be the same on every
 * connection that uses the code — and the frame counter starts at 0 on each,
 * so a page that reconnected and sent its request again would seal under the
 * same key with the same IV. In AES-GCM that exposes both plaintexts and
 * allows forgery. With fresh nonces, a reconnect is a fresh key.
 *
 * Both ends hold the secret as raw bytes during pairing (the phone has it in
 * the URL fragment, the host in memory), so the hand-rolled path is used on
 * both sides here. See `docs/design/remote-control.md` §5.2.
 */
export async function derivePairKey(
  crypto: RemoteCrypto,
  secret: Uint8Array,
  pageNonce: Uint8Array,
  hostNonce: Uint8Array,
): Promise<RemoteCryptoKey> {
  if (secret.length !== REMOTE_PAIR_SECRET_BYTES) {
    throw new RemoteCryptoError(
      'bad-key-material',
      `a pairing secret is ${REMOTE_PAIR_SECRET_BYTES} bytes, got ${secret.length}`,
    );
  }
  // The same salt layout and length check as a session: the opener's nonce,
  // then the host's.
  const salt = sessionKeySalt(pageNonce, hostNonce);
  const raw = await hkdfSha256(crypto, secret, salt, pairKeyInfo(), REMOTE_SESSION_KEY_BITS / 8);
  return importAesKey(crypto, raw);
}

/**
 * The additional authenticated data for a pairing frame: the pairing id,
 * length-prefixed.
 *
 * There is no room or device yet while a phone pairs; the pairing id is what
 * binds a frame to its channel.
 */
export function pairAad(pairId: string): Uint8Array {
  const bytes = utf8(pairId);
  return concatBytes(u32be(bytes.length), bytes);
}

// ─── Frames ──────────────────────────────────────────────────────────────────

/**
 * The additional authenticated data for a frame: the room id and the device
 * id, length-prefixed.
 *
 * Binding both means a frame lifted out of one room (or one device) cannot
 * authenticate against another.
 */
export function frameAad(room: string, device: string): Uint8Array {
  const roomBytes = utf8(room);
  const deviceBytes = utf8(device);
  return concatBytes(
    u32be(roomBytes.length),
    roomBytes,
    u32be(deviceBytes.length),
    deviceBytes,
  );
}

/**
 * Build the IV: the direction tag followed by the counter.
 *
 * The counter must be a *safe* integer: above 2^53 incrementing a number
 * stops changing its value, and a counter that stops moving is a counter
 * that repeats — which is exactly what the IV's uniqueness depends on. The
 * range is bounded well below the 64 bits an IV could carry, because the
 * counter is a JavaScript number here.
 */
export function frameIv(direction: number, counter: number): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 0 || counter > Number.MAX_SAFE_INTEGER) {
    throw new RemoteCryptoError('malformed-frame', `frame counter out of range: ${counter}`);
  }
  return concatBytes(u32be(direction), u64be(counter));
}

/** Read the direction tag out of an IV. */
export function frameDirection(iv: Uint8Array): number {
  return readU32be(iv.subarray(0, FRAME_DIRECTION_BYTES));
}

/** Read the counter out of an IV. */
export function frameCounter(iv: Uint8Array): number {
  return readU64be(iv.subarray(FRAME_DIRECTION_BYTES, FRAME_IV_BYTES));
}

/**
 * Seal a plaintext frame.
 *
 * The result is `iv ‖ ciphertext ‖ tag` — the exact bytes that go into the
 * `ct` field of a relay envelope.
 */
export async function sealFrame(
  crypto: RemoteCrypto,
  key: RemoteCryptoKey,
  counter: number,
  direction: number,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const iv = frameIv(direction, counter);
  const sealed = toBytes(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: FRAME_TAG_BYTES * 8 },
      key,
      plaintext,
    ),
  );
  return concatBytes(iv, sealed);
}

/**
 * Open a sealed frame.
 *
 * `expectedCounter` is the counter the frame must carry: the first frame of a
 * connection is 0, and every frame after it must be exactly one higher. A
 * gap, a repeat or a reordered frame fails here — **before** decryption. A
 * frame whose counter was *rewritten* would fail authentication anyway (GCM
 * derives its tag mask from the IV); the check is for genuine frames that
 * arrive again or out of order, which authenticate perfectly well.
 *
 * `expectedDirection` is checked the same way: a frame captured from the
 * other direction of the same connection must not be accepted.
 */
export async function openFrame(
  crypto: RemoteCrypto,
  key: RemoteCryptoKey,
  expectedCounter: number,
  expectedDirection: number,
  aad: Uint8Array,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  if (sealed.length < FRAME_IV_BYTES + FRAME_TAG_BYTES) {
    throw new RemoteCryptoError('malformed-frame', 'sealed frame is too short');
  }
  const iv = sealed.subarray(0, FRAME_IV_BYTES);
  const counter = frameCounter(iv);
  if (counter !== expectedCounter) {
    throw new RemoteCryptoError(
      'counter-mismatch',
      `frame counter ${counter} does not match the expected ${expectedCounter}`,
    );
  }
  const direction = frameDirection(iv);
  if (direction !== expectedDirection) {
    throw new RemoteCryptoError(
      'counter-mismatch',
      `frame direction ${direction} does not match the expected ${expectedDirection}`,
    );
  }
  // WebCrypto's AES-GCM input is `ciphertext ‖ tag` — the tag travels *with*
  // the ciphertext, and the platform strips and verifies it.
  const ciphertextWithTag = sealed.subarray(FRAME_IV_BYTES);
  try {
    return toBytes(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: FRAME_TAG_BYTES * 8 },
        key,
        ciphertextWithTag,
      ),
    );
  } catch {
    // The platform throws for a failed tag check; say so in our own terms so
    // callers can distinguish "tampered" from "malformed".
    throw new RemoteCryptoError('auth-failed', 'frame did not authenticate');
  }
}

// ─── Digests ──────────────────────────────────────────────────────────────────

/** SHA-256 digest of bytes. */
export async function sha256(crypto: RemoteCrypto, data: Uint8Array): Promise<Uint8Array> {
  return toBytes(await crypto.subtle.digest({ name: 'SHA-256' }, data));
}

/** SHA-256 digest of bytes, hex-encoded. */
export async function sha256Hex(crypto: RemoteCrypto, data: Uint8Array): Promise<string> {
  const digest = toBytes(await crypto.subtle.digest({ name: 'SHA-256' }, data));
  let out = '';
  for (const byte of digest) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Decode UTF-8 bytes into a string. */
export function fromUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}
