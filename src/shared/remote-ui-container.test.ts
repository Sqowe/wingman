/**
 * The phone page's UI container — packed by the host, checked by the phone.
 */

import { webcrypto } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { base64Encode, sha256Hex, utf8, type RemoteCrypto } from './remote-crypto';
import {
  REMOTE_MAX_UI_BYTES,
  packUiContainer,
  readUiContainer,
  unpackUiBundle,
  type RemoteGunzip,
} from './remote-ui-container';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

const gunzip: RemoteGunzip = async (bytes, max) =>
  new Uint8Array(gunzipSync(bytes, { maxOutputLength: max }));

const FILES = { js: 'console.log(1);', css: 'body{}' };

async function bundleOf(bytes: Uint8Array): Promise<{
  bundle: { uiHash: string; data: string };
  expected: { uiHash: string; uiBytes: number };
}> {
  const uiHash = await sha256Hex(crypto, bytes);
  return {
    bundle: { uiHash, data: base64Encode(new Uint8Array(gzipSync(bytes))) },
    expected: { uiHash, uiBytes: bytes.length },
  };
}

describe('the UI container', () => {
  it('reads back what was packed', () => {
    expect(readUiContainer(packUiContainer(FILES))).toEqual(FILES);
  });

  it('reads nothing that is not exactly a container', () => {
    expect(readUiContainer(utf8('{"js":"x"}'))).toBeNull();
    expect(readUiContainer(utf8('{"js":"x","css":"y","extra":1}'))).toBeNull();
    expect(readUiContainer(utf8('{"js":"","css":"y"}'))).toBeNull();
    expect(readUiContainer(utf8('{"js":1,"css":"y"}'))).toBeNull();
    expect(readUiContainer(utf8('["x","y"]'))).toBeNull();
    expect(readUiContainer(utf8('not json'))).toBeNull();
    // A broken UTF-8 sequence is not decoded into something else.
    expect(readUiContainer(new Uint8Array([0x7b, 0xff, 0x7d]))).toBeNull();
  });

  it('unpacks a bundle that checks out', async () => {
    const bytes = packUiContainer(FILES);
    const { bundle, expected } = await bundleOf(bytes);

    const result = await unpackUiBundle(crypto, bundle, expected, gunzip);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.files).toEqual(FILES);
    expect(result.bytes).toEqual(bytes);
  });

  it('refuses a bundle whose bytes are not the ones the hash names', async () => {
    const { bundle, expected } = await bundleOf(packUiContainer(FILES));
    const other = packUiContainer({ js: 'console.log(2);', css: 'body{}' });
    const forged = { ...bundle, data: base64Encode(new Uint8Array(gzipSync(other))) };

    const result = await unpackUiBundle(crypto, forged, expected, gunzip);

    expect(result).toEqual({ ok: false, reason: 'the bundle does not match its hash' });
  });

  it('refuses a bundle that is not the one the greeting named', async () => {
    const { bundle, expected } = await bundleOf(packUiContainer(FILES));

    const result = await unpackUiBundle(
      crypto,
      { ...bundle, uiHash: 'b'.repeat(64) },
      expected,
      gunzip,
    );

    expect(result.ok).toBe(false);
  });

  it('refuses a bundle that is not the size the greeting named', async () => {
    const { bundle, expected } = await bundleOf(packUiContainer(FILES));

    const result = await unpackUiBundle(
      crypto,
      bundle,
      { ...expected, uiBytes: expected.uiBytes - 1 },
      gunzip,
    );

    expect(result.ok).toBe(false);
  });

  it('does not unpack past what was announced', async () => {
    // A small stream that unpacks to far more than the greeting said.
    const bomb = new Uint8Array(4 * 1024 * 1024);
    const { bundle } = await bundleOf(bomb);
    let asked = 0;
    const counting: RemoteGunzip = async (bytes, max) => {
      asked = max;
      return gunzip(bytes, max);
    };

    const result = await unpackUiBundle(
      crypto,
      bundle,
      { uiHash: bundle.uiHash, uiBytes: 1000 },
      counting,
    );

    expect(result.ok).toBe(false);
    expect(asked).toBe(1001);
  });

  it('refuses a UI larger than a phone runs, before it unpacks a byte', async () => {
    let called = false;
    const result = await unpackUiBundle(
      crypto,
      { uiHash: 'a'.repeat(64), data: 'AAAA' },
      { uiHash: 'a'.repeat(64), uiBytes: REMOTE_MAX_UI_BYTES + 1 },
      async () => {
        called = true;
        return new Uint8Array(0);
      },
    );

    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });

  it('refuses a bundle that is not gzip', async () => {
    const result = await unpackUiBundle(
      crypto,
      { uiHash: 'a'.repeat(64), data: base64Encode(utf8('plain text')) },
      { uiHash: 'a'.repeat(64), uiBytes: 10 },
      gunzip,
    );

    expect(result.ok).toBe(false);
  });
});
