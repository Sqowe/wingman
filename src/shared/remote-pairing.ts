/**
 * The pairing channel — how a phone gets its device key.
 *
 * 1. The host makes a 32-byte secret `s` and shows a QR code for
 *    `https://<relay>/pair#m=<machine>&s=<s>`. The fragment never reaches a
 *    server.
 * 2. Both sides compute the pairing id — the first 16 bytes of `SHA-256(s)`,
 *    base64url — which is all the relay ever sees of `s`.
 * 3. The page opens the channel with `{v, nP}` in the clear, the host answers
 *    `{nH}`, and both derive `kPair = HKDF(s, salt = nP‖nH,
 *    "wingman-pair-v1")` (`derivePairKey` in `remote-crypto.ts`). Fresh nonces
 *    from both sides make the key unique to the connection, so a page that
 *    reconnects and sends its request again never reuses an IV.
 * 4. From then on the frames are sealed like a device's, with the pairing id
 *    as the additional data, the page sending in the device's direction and
 *    the host in the host's: `pairRequest`, then `pairAccepted` or
 *    `pairRejected`.
 * 5. After `pairAccepted` the page stores its key and answers
 *    `pairConfirmed`. Only then does the host keep the device: it cannot see
 *    whether the page is still there, and a key that never arrived must not
 *    leave a device in the list.
 *
 * Runs on both ends, like the rest of `src/shared/remote-*`: the platform's
 * WebCrypto is passed in.
 *
 * See `docs/design/remote-control.md` §5.2.
 */

import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  REMOTE_NONCE_BYTES,
  REMOTE_PAIR_SECRET_BYTES,
  RemoteCryptoError,
  base64Encode,
  base64UrlDecode,
  base64UrlEncode,
  randomBytes,
  sha256,
  type RemoteCrypto,
} from './remote-crypto';
import type { RemotePairChallenge, RemotePairInit } from './remote-messages';

/** How many bytes of the secret's SHA-256 make the pairing id. */
export const REMOTE_PAIR_ID_BYTES = 16;

/** How long a pairing code is valid, in milliseconds. */
export const REMOTE_PAIR_LIFETIME_MS = 5 * 60 * 1000;

/**
 * How long the host waits for the page's `pairConfirmed` after it has sent
 * the key, in milliseconds.
 *
 * The page only has to import the key and keep it — a moment's work — so
 * the window is generous for a slow phone and short enough that a page that
 * has gone does not leave a device behind for long.
 */
export const REMOTE_PAIR_CONFIRM_MS = 30 * 1000;

/** The direction the page seals its frames in — a device's. */
export const PAIR_DIRECTION_PAGE = DIRECTION_DEVICE_TO_HOST;

/** The direction the host seals its frames in on a pairing channel. */
export const PAIR_DIRECTION_HOST = DIRECTION_HOST_TO_DEVICE;

/** Make a fresh pairing secret. */
export function createPairSecret(crypto: RemoteCrypto): Uint8Array {
  return randomBytes(crypto, REMOTE_PAIR_SECRET_BYTES);
}

/**
 * The pairing id for a secret: the first {@link REMOTE_PAIR_ID_BYTES} of its
 * SHA-256, base64url — 22 characters.
 *
 * The relay routes the channel by it and cannot recover the secret from it.
 */
export async function pairIdFromSecret(crypto: RemoteCrypto, secret: Uint8Array): Promise<string> {
  if (secret.length !== REMOTE_PAIR_SECRET_BYTES) {
    throw new RemoteCryptoError(
      'bad-key-material',
      `a pairing secret is ${REMOTE_PAIR_SECRET_BYTES} bytes, got ${secret.length}`,
    );
  }
  const digest = await sha256(crypto, secret);
  return base64UrlEncode(digest.subarray(0, REMOTE_PAIR_ID_BYTES));
}

/**
 * The link the QR code carries.
 *
 * The machine and the secret travel in the fragment, which a browser never
 * sends to a server — the relay serves the page, but never learns the
 * secret.
 */
export function pairingLink(relayBase: string, machine: string, secret: Uint8Array): string {
  const base = relayBase.replace(/\/+$/, '');
  return `${base}/pair#m=${encodeURIComponent(machine)}&s=${base64UrlEncode(secret)}`;
}

/**
 * Read the machine and the secret out of a pairing link's fragment (with or
 * without its leading `#`).
 *
 * Returns null for anything that is not a well-formed pairing fragment — a
 * pasted link with a typo must not produce a secret of the wrong size.
 */
export function parsePairingFragment(
  fragment: string,
): { machine: string; secret: Uint8Array } | null {
  const params = new URLSearchParams(fragment.startsWith('#') ? fragment.slice(1) : fragment);
  const machine = params.get('m');
  const encoded = params.get('s');
  if (!machine || machine.length > 128 || !encoded) return null;
  let secret: Uint8Array;
  try {
    secret = base64UrlDecode(encoded);
  } catch {
    return null;
  }
  return secret.length === REMOTE_PAIR_SECRET_BYTES ? { machine, secret } : null;
}

/**
 * Build the page's opening message on a pairing channel.
 *
 * The nonce is generated here: it is the page's half of the salt, so it must
 * be fresh for every connection — including a reconnect with the same code.
 */
export function buildPairInit(
  crypto: RemoteCrypto,
  protocolVersion: number,
): { message: RemotePairInit; nonce: Uint8Array } {
  const nonce = randomBytes(crypto, REMOTE_NONCE_BYTES);
  return { message: { v: protocolVersion, nP: base64Encode(nonce) }, nonce };
}

/** Build the host's answer on a pairing channel: its fresh nonce. */
export function buildPairChallenge(crypto: RemoteCrypto): {
  message: RemotePairChallenge;
  nonce: Uint8Array;
} {
  const nonce = randomBytes(crypto, REMOTE_NONCE_BYTES);
  return { message: { nH: base64Encode(nonce) }, nonce };
}
