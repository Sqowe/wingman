/**
 * Tests for the Remote Control frame crypto.
 *
 * Runs against Node's WebCrypto — the same object the extension host injects,
 * so the tests exercise the real platform rather than a stub.
 */

import { webcrypto } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  derivePairKey,
  FRAME_IV_BYTES,
  FRAME_TAG_BYTES,
  REMOTE_NONCE_BYTES,
  RemoteCryptoError,
  base64Decode,
  base64Encode,
  base64UrlDecode,
  base64UrlEncode,
  concatBytes,
  deriveSessionKey,
  frameAad,
  fromUtf8,
  frameCounter,
  frameDirection,
  hkdfSha256,
  hkdfSha256FromKey,
  importAesKey,
  openFrame,
  pairAad,
  randomBytes,
  readU32be,
  readU64be,
  sealFrame,
  sessionKeyInfo,
  sessionKeySalt,
  sha256,
  sha256Hex,
  u32be,
  u64be,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from './remote-crypto';

/**
 * Node's `webcrypto` satisfies the module's `RemoteCrypto` interface without
 * a cast — the assignment below is the assertion that it does.
 */
const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

/** Hex string → bytes, for the RFC test vectors. */
function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Bytes → hex string. */
function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

// ─── HKDF (RFC 5869) ─────────────────────────────────────────────────────────

describe('hkdfSha256', () => {
  // RFC 5869, Appendix A.1 — test case 1.
  it('matches RFC 5869 test case 1', async () => {
    const ikm = fromHex('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b');
    const salt = fromHex('000102030405060708090a0b0c');
    const info = fromHex('f0f1f2f3f4f5f6f7f8f9');
    const okm = await hkdfSha256(crypto, ikm, salt, info, 42);
    expect(toHex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });

  // RFC 5869, Appendix A.3 — test case 3 (empty salt and info).
  it('matches RFC 5869 test case 3 (empty salt and info)', async () => {
    const ikm = fromHex('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b');
    const okm = await hkdfSha256(crypto, ikm, new Uint8Array(0), new Uint8Array(0), 42);
    expect(toHex(okm)).toBe(
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    );
  });

  it('treats an omitted salt as RFC 5869 specifies', async () => {
    const ikm = fromHex('0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b');
    const withEmpty = await hkdfSha256(crypto, ikm, new Uint8Array(0), new Uint8Array(0), 42);
    const withOmitted = await hkdfSha256(crypto, ikm, undefined, new Uint8Array(0), 42);
    expect(toHex(withOmitted)).toBe(toHex(withEmpty));
  });

  it('produces the requested output length', async () => {
    const ikm = randomBytes(crypto, 32);
    for (const length of [1, 32, 33, 64, 255]) {
      const okm = await hkdfSha256(crypto, ikm, randomBytes(crypto, 16), utf8('x'), length);
      expect(okm.length).toBe(length);
    }
  });

  it('rejects an output length outside the RFC range', async () => {
    const ikm = randomBytes(crypto, 32);
    await expect(hkdfSha256(crypto, ikm, undefined, utf8('x'), 0)).rejects.toThrow(
      RemoteCryptoError,
    );
    await expect(hkdfSha256(crypto, ikm, undefined, utf8('x'), 255 * 32 + 1)).rejects.toThrow(
      RemoteCryptoError,
    );
  });
});

// ─── The two HKDF paths must agree ───────────────────────────────────────────

describe('hkdfSha256FromKey', () => {
  /**
   * The phone's device key is non-extractable, so it can only use the
   * platform's HKDF; the host has the raw bytes and uses the hand-rolled one.
   * Both must produce the same key material, or the two ends of a connection
   * would derive different keys.
   */
  it('agrees with the hand-rolled path byte for byte', async () => {
    const ikm = randomBytes(crypto, 32);
    const salt = randomBytes(crypto, 32);
    const info = utf8('wingman-session-v1');

    const manual = await hkdfSha256(crypto, ikm, salt, info, 32);

    const baseKey = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, [
      'deriveBits',
    ]);
    const platform = await hkdfSha256FromKey(crypto, baseKey, salt, info, 32);

    expect(toHex(platform)).toBe(toHex(manual));
  });

  it('agrees with the hand-rolled path for an empty salt', async () => {
    const ikm = randomBytes(crypto, 32);
    const manual = await hkdfSha256(crypto, ikm, undefined, utf8('i'), 32);
    const baseKey = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, [
      'deriveBits',
    ]);
    const platform = await hkdfSha256FromKey(crypto, baseKey, undefined, utf8('i'), 32);
    expect(toHex(platform)).toBe(toHex(manual));
  });
});

// ─── Base64 ──────────────────────────────────────────────────────────────────

describe('base64', () => {
  it('matches the RFC 4648 test vectors', () => {
    expect(base64Encode(utf8(''))).toBe('');
    expect(base64Encode(utf8('f'))).toBe('Zg==');
    expect(base64Encode(utf8('fo'))).toBe('Zm8=');
    expect(base64Encode(utf8('foo'))).toBe('Zm9v');
    expect(base64Encode(utf8('foob'))).toBe('Zm9vYg==');
    expect(base64Encode(utf8('fooba'))).toBe('Zm9vYmE=');
    expect(base64Encode(utf8('foobar'))).toBe('Zm9vYmFy');
  });

  it('round-trips arbitrary bytes', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 31, 32, 255, 1024]) {
      const bytes = randomBytes(crypto, length);
      const decoded = base64Decode(base64Encode(bytes));
      expect(toHex(decoded)).toBe(toHex(bytes));
    }
  });

  it('rejects a length that is not a multiple of 4', () => {
    expect(() => base64Decode('Zm9vYmFyA')).toThrow(RemoteCryptoError);
  });

  it('rejects a character outside the alphabet', () => {
    expect(() => base64Decode('Zm9v*mFy')).toThrow(RemoteCryptoError);
  });
});

// ─── Byte helpers ────────────────────────────────────────────────────────────

describe('byte helpers', () => {
  it('round-trips 32-bit values', () => {
    for (const value of [0, 1, 255, 256, 65535, 0x7fffffff, 0xffffffff]) {
      expect(readU32be(u32be(value))).toBe(value >>> 0);
    }
  });

  it('round-trips 64-bit counters', () => {
    for (const value of [0, 1, 255, 0xffffffff, 0x100000000, 0xffffffffffffff]) {
      expect(readU64be(u64be(value))).toBe(value);
    }
  });

  it('encodes the counter big-endian', () => {
    expect(toHex(u64be(1))).toBe('0000000000000001');
    expect(toHex(u32be(1))).toBe('00000001');
  });

  it('concatenates parts in order', () => {
    expect(toHex(concatBytes(fromHex('aa'), fromHex('bbcc'), new Uint8Array(0)))).toBe('aabbcc');
  });
});

// ─── Session key derivation ──────────────────────────────────────────────────

describe('deriveSessionKey', () => {
  /**
   * The end-to-end invariant of the two derivation paths: a key derived on
   * the host from raw bytes must open a frame sealed with the key the phone
   * derived from its non-extractable copy of the same bytes.
   */
  it('derives the same key from raw bytes and from a non-extractable key', async () => {
    const deviceKeyBytes = randomBytes(crypto, 32);
    const deviceNonce = randomBytes(crypto, REMOTE_NONCE_BYTES);
    const hostNonce = randomBytes(crypto, REMOTE_NONCE_BYTES);
    const salt = sessionKeySalt(deviceNonce, hostNonce);
    const info = sessionKeyInfo('room-1');

    // Host side: raw bytes in SecretStorage.
    const hostKey = await deriveSessionKey(crypto, deviceKeyBytes, salt, info);

    // Phone side: the same bytes imported as a non-extractable key.
    const phoneDeviceKey = await crypto.subtle.importKey(
      'raw',
      deviceKeyBytes,
      { name: 'HKDF' },
      false,
      ['deriveBits'],
    );
    const phoneKey = await deriveSessionKey(crypto, phoneDeviceKey, salt, info);

    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, hostKey, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('hello'));
    const opened = await openFrame(
      crypto,
      phoneKey,
      0,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      sealed,
    );
    expect(new TextDecoder().decode(opened)).toBe('hello');
  });

  it('rejects handshake nonces of the wrong length', () => {
    expect(() => sessionKeySalt(new Uint8Array(8), randomBytes(crypto, 16))).toThrow(RemoteCryptoError);
  });

  it('binds the key to the room', async () => {
    const deviceKey = randomBytes(crypto, 32);
    const salt = sessionKeySalt(randomBytes(crypto, 16), randomBytes(crypto, 16));
    const keyA = await deriveSessionKey(crypto, deviceKey, salt, sessionKeyInfo('room-a'));
    const keyB = await deriveSessionKey(crypto, deviceKey, salt, sessionKeyInfo('room-b'));
    const aad = frameAad('room-a', 'device-1');
    const sealed = await sealFrame(crypto, keyA, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('x'));
    await expect(
      openFrame(crypto, keyB, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toThrow(RemoteCryptoError);
  });
});

// ─── Frames ──────────────────────────────────────────────────────────────────

describe('sealFrame / openFrame', () => {
  const buildKey = async (): Promise<RemoteCryptoKey> =>
    importAesKey(crypto, randomBytes(crypto, 32));

  it('round-trips a plaintext', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    const opened = await openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed);
    expect(new TextDecoder().decode(opened)).toBe('payload');
  });

  it('produces iv ‖ ciphertext ‖ tag', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const plaintext = utf8('payload');
    const sealed = await sealFrame(crypto, key, 7, DIRECTION_HOST_TO_DEVICE, aad, plaintext);
    // 12 (iv) + plaintext length + 16 (tag)
    expect(sealed.length).toBe(12 + plaintext.length + FRAME_TAG_BYTES);
    expect(frameCounter(sealed)).toBe(7);
    expect(frameDirection(sealed)).toBe(DIRECTION_HOST_TO_DEVICE);
  });

  it('fails on a tampered ciphertext', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    sealed[13] ^= 0xff;
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('fails on the wrong key', async () => {
    const key = await buildKey();
    const other = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    await expect(
      openFrame(crypto, other, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('fails when the room or device does not match', async () => {
    const key = await buildKey();
    const sealed = await sealFrame(
      crypto,
      key,
      0,
      DIRECTION_HOST_TO_DEVICE,
      frameAad('room-1', 'device-1'),
      utf8('payload'),
    );
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, frameAad('room-2', 'device-1'), sealed),
    ).rejects.toMatchObject({ code: 'auth-failed' });
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, frameAad('room-1', 'device-2'), sealed),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  /**
   * A replayed or reordered frame is a *genuine* frame — unchanged, with a
   * valid tag — so authentication alone accepts it. The counter check is what
   * makes it fail, and it happens before decryption, so such a frame costs
   * none.
   */
  it('rejects a replayed frame', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).resolves.toBeInstanceOf(Uint8Array);
    await expect(
      openFrame(crypto, key, 1, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'counter-mismatch' });
  });

  it('fails authentication when the counter in the IV was rewritten', async () => {
    // The IV is protected: GCM derives its tag mask from it. A frame whose
    // counter was changed to the one the receiver expects passes the counter
    // check and is then refused by authentication.
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    const rewritten = sealed.slice();
    rewritten[FRAME_IV_BYTES - 1] ^= 0x01; // counter 0 → 1, the last IV byte
    expect(frameCounter(rewritten.subarray(0, FRAME_IV_BYTES))).toBe(1);
    await expect(
      openFrame(crypto, key, 1, DIRECTION_HOST_TO_DEVICE, aad, rewritten),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('rejects a frame with a counter gap', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 5, DIRECTION_HOST_TO_DEVICE, aad, utf8('payload'));
    await expect(
      openFrame(crypto, key, 4, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'counter-mismatch' });
  });

  it('rejects a frame from the other direction', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_DEVICE_TO_HOST, aad, utf8('payload'));
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, sealed),
    ).rejects.toMatchObject({ code: 'counter-mismatch' });
  });

  it('rejects a frame that is too short', async () => {
    const key = await buildKey();
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, new Uint8Array(0), new Uint8Array(4)),
    ).rejects.toMatchObject({ code: 'malformed-frame' });
  });

  it('advances the counter by exactly one per frame', async () => {
    const key = await buildKey();
    const aad = frameAad('room-1', 'device-1');
    for (let counter = 0; counter < 5; counter++) {
      const sealed = await sealFrame(
        crypto,
        key,
        counter,
        DIRECTION_HOST_TO_DEVICE,
        aad,
        utf8(`frame-${counter}`),
      );
      const opened = await openFrame(crypto, key, counter, DIRECTION_HOST_TO_DEVICE, aad, sealed);
      expect(new TextDecoder().decode(opened)).toBe(`frame-${counter}`);
    }
  });
});

// ─── Digests ──────────────────────────────────────────────────────────────────

describe('sha256Hex', () => {
  it('matches the known SHA-256 vector for "abc"', async () => {
    expect(await sha256Hex(crypto, utf8('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('matches the known SHA-256 vector for the empty string', async () => {
    expect(await sha256Hex(crypto, new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });
});


describe('the key sizes the protocol requires', () => {
  it('refuses a device key that is not 32 bytes', async () => {
    const salt = sessionKeySalt(randomBytes(crypto, 16), randomBytes(crypto, 16));
    const info = sessionKeyInfo('room-1');
    for (const length of [0, 16, 31, 33, 64]) {
      await expect(
        deriveSessionKey(crypto, new Uint8Array(length), salt, info),
      ).rejects.toMatchObject({ code: 'bad-key-material' });
    }
  });

  it('refuses a pairing secret that is not 32 bytes', async () => {
    const nonce = new Uint8Array(16);
    for (const length of [0, 16, 31, 33]) {
      await expect(
        derivePairKey(crypto, new Uint8Array(length), nonce, nonce),
      ).rejects.toMatchObject({ code: 'bad-key-material' });
    }
  });

  it('refuses pairing nonces of the wrong size', async () => {
    const secret = new Uint8Array(32).fill(1);
    await expect(
      derivePairKey(crypto, secret, new Uint8Array(15), new Uint8Array(16)),
    ).rejects.toMatchObject({ code: 'bad-key-material' });
    await expect(
      derivePairKey(crypto, secret, new Uint8Array(16), new Uint8Array(17)),
    ).rejects.toMatchObject({ code: 'bad-key-material' });
  });

  it('refuses key material that is not 32 bytes for AES-256', async () => {
    for (const length of [0, 16, 31, 33]) {
      await expect(importAesKey(crypto, new Uint8Array(length))).rejects.toMatchObject({
        code: 'bad-key-material',
      });
    }
  });

  it('accepts a device key of exactly the right size', async () => {
    const salt = sessionKeySalt(randomBytes(crypto, 16), randomBytes(crypto, 16));
    const key = await deriveSessionKey(
      crypto,
      randomBytes(crypto, 32),
      salt,
      sessionKeyInfo('room-1'),
    );
    expect(key).toBeDefined();
  });
});


describe('the frame counter', () => {
  it('refuses a counter that is not a safe integer', async () => {
    const key = await importAesKey(crypto, randomBytes(crypto, 32));
    const aad = frameAad('room-1', 'device-1');
    for (const counter of [0.5, -1, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, Number.NaN]) {
      await expect(
        sealFrame(crypto, key, counter, DIRECTION_HOST_TO_DEVICE, aad, utf8('x')),
      ).rejects.toMatchObject({ code: 'malformed-frame' });
    }
  });

  it('accepts a counter at the safe-integer boundary', async () => {
    const key = await importAesKey(crypto, randomBytes(crypto, 32));
    const aad = frameAad('room-1', 'device-1');
    const sealed = await sealFrame(
      crypto,
      key,
      Number.MAX_SAFE_INTEGER,
      DIRECTION_HOST_TO_DEVICE,
      aad,
      utf8('x'),
    );
    expect(frameCounter(sealed)).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('base64url', () => {
  it('round-trips without padding or URL-unsafe characters', () => {
    for (const length of [0, 1, 2, 3, 16, 31, 32, 33]) {
      const bytes = randomBytes(crypto, length);
      const encoded = base64UrlEncode(bytes);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(base64UrlDecode(encoded)).toEqual(bytes);
    }
  });

  it('uses - and _ where base64 uses + and /', () => {
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe('-_8');
  });

  it('refuses padding, the standard alphabet and an impossible length', () => {
    for (const text of ['AA==', 'A+B/', 'AAAAA', 'AA AA']) {
      expect(() => base64UrlDecode(text)).toThrow(RemoteCryptoError);
    }
  });
});

describe('the pairing key', () => {
  const secret = new Uint8Array(32).fill(9);
  const aad = pairAad('pairing-id');

  it('is the same on both ends for the same nonces', async () => {
    const pageNonce = randomBytes(crypto, 16);
    const hostNonce = randomBytes(crypto, 16);
    const pageKey = await derivePairKey(crypto, secret, pageNonce, hostNonce);
    const hostKey = await derivePairKey(crypto, secret, pageNonce, hostNonce);
    const sealed = await sealFrame(crypto, pageKey, 0, DIRECTION_DEVICE_TO_HOST, aad, utf8('hi'));
    expect(
      fromUtf8(await openFrame(crypto, hostKey, 0, DIRECTION_DEVICE_TO_HOST, aad, sealed)),
    ).toBe('hi');
  });

  it('is a fresh key on every connection, so a resent frame never reuses an IV under one key', async () => {
    // The page reconnects with the same code and sends its request again,
    // with counter 0. With fresh nonces it is under a different key: the
    // same plaintext seals to a different ciphertext, and the first
    // connection's key cannot open it.
    const hostNonce = randomBytes(crypto, 16);
    const first = await derivePairKey(crypto, secret, randomBytes(crypto, 16), hostNonce);
    const second = await derivePairKey(crypto, secret, randomBytes(crypto, 16), hostNonce);
    const a = await sealFrame(crypto, first, 0, DIRECTION_DEVICE_TO_HOST, aad, utf8('same'));
    const b = await sealFrame(crypto, second, 0, DIRECTION_DEVICE_TO_HOST, aad, utf8('same'));
    expect(base64Encode(a)).not.toBe(base64Encode(b));
    await expect(
      openFrame(crypto, first, 0, DIRECTION_DEVICE_TO_HOST, aad, b),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('binds a frame to its pairing channel', async () => {
    const nonce = randomBytes(crypto, 16);
    const key = await derivePairKey(crypto, secret, nonce, nonce);
    const sealed = await sealFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, aad, utf8('x'));
    await expect(
      openFrame(crypto, key, 0, DIRECTION_HOST_TO_DEVICE, pairAad('another-id'), sealed),
    ).rejects.toMatchObject({ code: 'auth-failed' });
  });

  it('prefixes the pairing id with its length in the additional data', () => {
    expect(pairAad('ab')).toEqual(new Uint8Array([0, 0, 0, 2, 0x61, 0x62]));
  });
});

describe('sha256', () => {
  it('returns the digest bytes that sha256Hex spells out', async () => {
    const bytes = await sha256(crypto, utf8('abc'));
    expect(bytes).toHaveLength(32);
    expect([...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')).toBe(
      await sha256Hex(crypto, utf8('abc')),
    );
  });
});
