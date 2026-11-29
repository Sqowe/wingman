/**
 * The phone page's UI, as one container — packed by the host, checked by the
 * phone.
 *
 * The remote build emits one JavaScript file and one CSS file. They travel as
 * one container: the UTF-8 JSON of `{js, css}`, gzip-compressed for the trip
 * and base64-encoded inside a `bundle` message. The **hash is over the
 * container's uncompressed bytes**, so it covers everything the phone is about
 * to run (design doc §8.1, §15.10).
 *
 * Both ends use this module: the host packs the container and hashes it
 * (`src/remote/ui-bundle.ts`), the phone unpacks it, checks the hash and its
 * size, and reads the two files back out. The decompression is the
 * platform's — `DecompressionStream` on the phone, zlib in Node — and is
 * handed in.
 */

import {
  RemoteCryptoError,
  base64Decode,
  sha256Hex,
  utf8,
  type RemoteCrypto,
} from './remote-crypto';

/**
 * The largest UI the phone runs, in bytes of the container.
 *
 * The remote build is a few hundred kilobytes; this bound is far above it and
 * far below what a phone can hold. It is also what stops a small gzip stream
 * that unpacks to gigabytes: the decompression is told to stop here.
 */
export const REMOTE_MAX_UI_BYTES = 16 * 1024 * 1024;

/** The two files of the phone's UI. */
export interface RemoteUiFiles {
  js: string;
  css: string;
}

/**
 * Decompress gzip, stopping at `maxBytes`.
 *
 * Rejects when the stream is not gzip, and when it unpacks to more than
 * `maxBytes` — the caller does not want a single byte beyond that.
 */
export type RemoteGunzip = (compressed: Uint8Array, maxBytes: number) => Promise<Uint8Array>;

/** Pack the two files into the container whose bytes are hashed. */
export function packUiContainer(files: RemoteUiFiles): Uint8Array {
  return utf8(JSON.stringify({ js: files.js, css: files.css }));
}

/** Decodes UTF-8 and throws on a malformed sequence, rather than replacing it. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Read the two files out of a container.
 *
 * `null` for anything that is not exactly a container: the phone runs what it
 * reads here, and a half-understood container is not something to run.
 */
export function readUiContainer(bytes: Uint8Array): RemoteUiFiles | null {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2) return null;
  const js = record['js'];
  const css = record['css'];
  if (typeof js !== 'string' || typeof css !== 'string') return null;
  if (js.length === 0) return null;
  return { js, css };
}

/** Whether the bytes are the container a hash names. */
export async function uiBytesMatch(
  crypto: RemoteCrypto,
  bytes: Uint8Array,
  uiHash: string,
): Promise<boolean> {
  return (await sha256Hex(crypto, bytes)) === uiHash.toLowerCase();
}

/** What the host said about the UI before it sent it — the `helloReply`. */
export interface RemoteUiExpectation {
  /** SHA-256 of the container, hex. */
  uiHash: string;
  /** The container's size, uncompressed, in bytes. */
  uiBytes: number;
}

/** The outcome of unpacking a `bundle`. */
export type RemoteUiUnpackResult =
  | { ok: true; bytes: Uint8Array; files: RemoteUiFiles }
  | { ok: false; reason: string };

/**
 * Unpack the `bundle` the host sent, and check it against what the
 * `helloReply` announced.
 *
 * Every check has to pass before a byte of it may run: the size the host
 * announced, the bound above, the hash over the uncompressed container, and
 * the container's own shape. The bundle came through the encrypted channel,
 * so it is the host's — the checks are against a host that has gone wrong,
 * and against a cache that holds something else.
 */
export async function unpackUiBundle(
  crypto: RemoteCrypto,
  bundle: { uiHash: string; data: string },
  expected: RemoteUiExpectation,
  gunzip: RemoteGunzip,
): Promise<RemoteUiUnpackResult> {
  if (bundle.uiHash.toLowerCase() !== expected.uiHash.toLowerCase()) {
    return { ok: false, reason: 'the bundle is not the one the greeting named' };
  }
  if (expected.uiBytes > REMOTE_MAX_UI_BYTES) {
    return { ok: false, reason: `the UI is larger than the ${REMOTE_MAX_UI_BYTES} bytes a phone runs` };
  }
  let compressed: Uint8Array;
  try {
    compressed = base64Decode(bundle.data);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof RemoteCryptoError ? err.message : 'the bundle is not base64',
    };
  }
  let bytes: Uint8Array;
  try {
    // One byte more than announced is enough to know the size is wrong.
    bytes = await gunzip(compressed, expected.uiBytes + 1);
  } catch (err) {
    return { ok: false, reason: `the bundle could not be unpacked: ${String(err)}` };
  }
  if (bytes.length !== expected.uiBytes) {
    return { ok: false, reason: 'the bundle is not the size the greeting named' };
  }
  if (!(await uiBytesMatch(crypto, bytes, expected.uiHash))) {
    return { ok: false, reason: 'the bundle does not match its hash' };
  }
  const files = readUiContainer(bytes);
  if (!files) return { ok: false, reason: 'the bundle is not a UI container' };
  return { ok: true, bytes, files };
}
