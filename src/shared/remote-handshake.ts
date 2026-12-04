/**
 * The Remote Control handshake — the first three messages of a connection.
 *
 * The handshake is what turns "two sockets on a relay" into "two ends of an
 * encrypted session". It runs in three steps, and the first two are in the
 * clear inside the envelope:
 *
 * 1. **device → host** — `{v, device, nD}`: the protocol version, the device
 *    id, and the device's 16-byte nonce.
 * 2. **host → device** — `{nH, proof}`: the host's nonce, and a proof sealed
 *    under the session key. The device can only read the proof if it holds
 *    the device key, which is how it knows it reached the real host rather
 *    than a stranger who guessed the relay address.
 * 3. Both sides derive the session key:
 *    `k = HKDF-SHA-256(deviceKey, salt = nD‖nH, info = "wingman-session-v1"‖room)`
 *    — a fresh key per connection, so counter IVs never repeat.
 *
 * From step 4 on, everything is encrypted and counter-ordered.
 *
 * ## Why this lives in `src/shared/`
 *
 * Both ends run it: the extension host (Node) and the phone's loader
 * (browser). It therefore takes the platform's WebCrypto as an argument and
 * imports nothing — the same discipline as `src/shared/remote-crypto.ts`.
 *
 * ## The device authenticates itself by implication
 *
 * The host never sends a "prove you are the device" challenge. It does not
 * have to: the device's first *encrypted* frame is `hello`, and the host can
 * only decrypt it if it derived the same session key — which requires the
 * device key. A device without the key produces a frame that fails to open,
 * and the host simply never answers.
 *
 * See `docs/design/remote-control.md` §5.2 and §5.3.
 */

import {
  DIRECTION_HANDSHAKE_PROOF,
  FRAME_IV_BYTES,
  REMOTE_NONCE_BYTES,
  REMOTE_PROOF_PLAINTEXT,
  base64Decode,
  base64Encode,
  concatBytes,
  deriveSessionKey,
  frameAad,
  frameCounter,
  frameDirection,
  fromUtf8,
  randomBytes,
  sessionKeyInfo,
  sessionKeySalt,
  u32be,
  u64be,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';
import type { RemoteHandshakeInit, RemoteHandshakeMessage } from './remote-messages';

// ─── Telling the open start from a sealed frame ──────────────────────────────

/** The first byte of an open handshake message: `{`, as its JSON begins. */
const OPEN_HANDSHAKE_FIRST_BYTE = 0x7b;

/**
 * Whether the bytes carried in a frame's `ct` are an open handshake message
 * rather than a sealed frame.
 *
 * The first two messages of a connection travel in the clear, as UTF-8 JSON;
 * everything after is a sealed frame, which starts with its 4-byte direction
 * tag — and every direction tag is small, so its first byte is 0x00. So the
 * first byte tells them apart: `{` is an open message, 0x00 a sealed frame.
 *
 * That is what lets a host take an open `{v, device, nD}` from a device it
 * already has a session with — a phone starting again after the room went
 * offline and came back, or after its page reloaded — and start a new
 * session rather than fail to decrypt it. The same holds on a pairing
 * channel. See `docs/design/remote-control.md` §5.3.
 */
export function isOpenHandshakeFrame(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes[0] === OPEN_HANDSHAKE_FIRST_BYTE;
}

// ─── Nonce encoding ──────────────────────────────────────────────────────────

/** Encode a handshake nonce for the wire. */
export function encodeNonce(nonce: Uint8Array): string {
  return base64Encode(nonce);
}

/**
 * Decode a handshake nonce from the wire.
 *
 * Returns null for anything that is not a nonce of the right size — a
 * malformed handshake must not be able to produce a session key.
 */
export function decodeNonce(text: string): Uint8Array | null {
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(text);
  } catch {
    return null;
  }
  return bytes.length === REMOTE_NONCE_BYTES ? bytes : null;
}

// ─── Session key ─────────────────────────────────────────────────────────────

/**
 * Derive the session key for a connection.
 *
 * `deviceKey` is the raw keying material on the host and a (possibly
 * non-extractable) `CryptoKey` on the phone — the two paths produce the same
 * key, which `remote-crypto.ts` guarantees and its tests assert.
 */
export async function deriveHandshakeSessionKey(
  crypto: RemoteCrypto,
  deviceKey: Uint8Array | RemoteCryptoKey,
  deviceNonce: Uint8Array,
  hostNonce: Uint8Array,
  room: string,
): Promise<RemoteCryptoKey> {
  return deriveSessionKey(
    crypto,
    deviceKey,
    sessionKeySalt(deviceNonce, hostNonce),
    sessionKeyInfo(room),
  );
}

// ─── The proof ───────────────────────────────────────────────────────────────

/**
 * Seal the host's proof.
 *
 * The proof is the fixed string {@link REMOTE_PROOF_PLAINTEXT} encrypted
 * under the session key, with the room and device as additional data — so a
 * proof cannot be replayed into a different room.
 *
 * It uses its own direction tag rather than a frame, so it does not consume
 * a frame counter: both directions start their counters at zero.
 */
export async function sealHandshakeProof(
  crypto: RemoteCrypto,
  key: RemoteCryptoKey,
  room: string,
  device: string,
): Promise<Uint8Array> {
  const iv = concatBytes(u32be(DIRECTION_HANDSHAKE_PROOF), u64be(0));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: frameAad(room, device),
        tagLength: 128,
      },
      key,
      utf8(REMOTE_PROOF_PLAINTEXT),
    ),
  );
  return concatBytes(iv, sealed);
}

/**
 * Open the host's proof and check it.
 *
 * Returns false — rather than throwing — for a proof that does not decrypt
 * or does not carry the expected string. The caller treats that as "this is
 * not the host I expected" and drops the connection.
 */
export async function openHandshakeProof(
  crypto: RemoteCrypto,
  key: RemoteCryptoKey,
  room: string,
  device: string,
  sealed: Uint8Array,
): Promise<boolean> {
  if (sealed.length < FRAME_IV_BYTES + 16) return false;
  const iv = sealed.subarray(0, FRAME_IV_BYTES);
  // The proof has its own direction tag and its own counter, so an ordinary
  // frame that happens to carry the same plaintext under the same key is not
  // accepted as a proof — the two are domain-separated.
  if (frameDirection(iv) !== DIRECTION_HANDSHAKE_PROOF || frameCounter(iv) !== 0) return false;
  const ciphertextWithTag = sealed.subarray(12);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: frameAad(room, device),
          tagLength: 128,
        },
        key,
        ciphertextWithTag,
      ),
    );
  } catch {
    return false;
  }
  return fromUtf8(plaintext) === REMOTE_PROOF_PLAINTEXT;
}

// ─── Message builders ────────────────────────────────────────────────────────

/**
 * Generate the host's half of the handshake salt.
 *
 * Fresh for every connection: the salt, and with it the session key, must
 * never repeat.
 */
export function createHandshakeNonce(crypto: RemoteCrypto): Uint8Array {
  return randomBytes(crypto, REMOTE_NONCE_BYTES);
}

/**
 * Build the device's opening message.
 *
 * The device nonce is generated here: it is the device's half of the salt, so
 * it must be fresh for every connection.
 */
export function buildHandshakeInit(
  crypto: RemoteCrypto,
  device: string,
  protocolVersion: number,
): { message: RemoteHandshakeInit; nonce: Uint8Array } {
  const nonce = randomBytes(crypto, REMOTE_NONCE_BYTES);
  return {
    message: { v: protocolVersion, device, nD: encodeNonce(nonce) },
    nonce,
  };
}

/**
 * Seal the host's proof and build the host's answer.
 *
 * The caller derives the session key first — the proof needs the key, and the
 * key needs the host nonce.
 */
export async function buildHandshakeChallenge(
  crypto: RemoteCrypto,
  room: string,
  device: string,
  key: RemoteCryptoKey,
  hostNonce: Uint8Array,
): Promise<RemoteHandshakeMessage> {
  const proof = await sealHandshakeProof(crypto, key, room, device);
  return { nH: encodeNonce(hostNonce), proof: base64Encode(proof) };
}
