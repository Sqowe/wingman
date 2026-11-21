/**
 * Tests for the inner (encrypted) protocol messages.
 */

import { describe, it, expect } from 'vitest';
import { base64Encode } from './remote-crypto';
import {
  REMOTE_BUNDLE_CHUNK_BYTES,
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  type RemoteInnerMessage,
} from './remote-messages';

describe('parseRemoteInnerMessage', () => {
  it('accepts a hello', () => {
    const result = parseRemoteInnerMessage({
      t: 'hello',
      protocolVersion: 1,
      loaderVersion: '1.0.0',
      visible: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message).toEqual({
        t: 'hello',
        protocolVersion: 1,
        loaderVersion: '1.0.0',
        visible: true,
      });
    }
  });

  it('keeps the cached UI hash when the device has one', () => {
    const result = parseRemoteInnerMessage({
      t: 'hello',
      protocolVersion: 1,
      loaderVersion: '1.0.0',
      cachedUi: 'abc123',
      visible: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.message.t === 'hello') {
      expect(result.message.cachedUi).toBe('abc123');
      expect(result.message.visible).toBe(false);
    }
  });

  it('accepts a helloReply', () => {
    const result = parseRemoteInnerMessage({
      t: 'helloReply',
      protocolVersion: 1,
      room: 'room-1',
      roomName: 'my-project',
      uiVersion: '0.4.7',
      uiHash: 'deadbeef',
      uiBytes: 12345,
    });
    expect(result.ok).toBe(true);
  });

  it('accepts the bundle messages', () => {
    expect(
      parseRemoteInnerMessage({ t: 'bundleStart', uiHash: 'abc', chunks: 3 }).ok,
    ).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'bundleChunk', index: 0, data: 'AAAA' }).ok).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'bundleEnd', uiHash: 'abc' }).ok).toBe(true);
  });

  it('rejects a bundle chunk with a negative index', () => {
    expect(parseRemoteInnerMessage({ t: 'bundleChunk', index: -1, data: 'AAAA' }).ok).toBe(false);
  });

  it('accepts catchup, push and revocation messages', () => {
    expect(parseRemoteInnerMessage({ t: 'catchup' }).ok).toBe(true);
    expect(
      parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: { endpoint: 'https://x' } }).ok,
    ).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'pushUnsubscribe', endpoint: 'https://x' }).ok).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'deviceRevoked' }).ok).toBe(true);
  });

  it('rejects a push subscription with nothing in it', () => {
    expect(parseRemoteInnerMessage({ t: 'pushSubscribe' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: null }).ok).toBe(false);
  });

  it('accepts every version notice code', () => {
    for (const code of ['update-relay', 'update-extension', 'protocol-mismatch']) {
      expect(parseRemoteInnerMessage({ t: 'versionNotice', code, message: 'x' }).ok).toBe(true);
    }
  });

  it('rejects an unknown version notice code', () => {
    expect(parseRemoteInnerMessage({ t: 'versionNotice', code: 'nope', message: 'x' }).ok).toBe(false);
  });

  it('carries a Wingman host message unchanged', () => {
    const result = parseRemoteInnerMessage({
      t: 'hostMessage',
      message: { type: 'piStatus', status: { kind: 'found', version: '1.5.2', path: '/x' } },
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.message.t === 'hostMessage') {
      // The payload is opaque here; the consumer validates its fields.
      const carried = result.message.message as { type?: string };
      expect(carried.type).toBe('piStatus');
    }
  });

  it('carries a Wingman client message unchanged', () => {
    const result = parseRemoteInnerMessage({
      t: 'clientMessage',
      message: { type: 'sendPrompt', text: 'hello' },
    });
    expect(result.ok).toBe(true);
    if (result.ok && result.message.t === 'clientMessage') {
      const carried = result.message.message as { type?: string };
      expect(carried.type).toBe('sendPrompt');
    }
  });

  it('rejects a payload whose message has no type', () => {
    expect(parseRemoteInnerMessage({ t: 'hostMessage', message: {} }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'clientMessage', message: 'x' }).ok).toBe(false);
  });

  it('rejects an unknown message type', () => {
    const result = parseRemoteInnerMessage({ t: 'dropTables' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('unknown t');
  });

  it('rejects a non-object and a missing type', () => {
    expect(parseRemoteInnerMessage(null).ok).toBe(false);
    expect(parseRemoteInnerMessage([]).ok).toBe(false);
    expect(parseRemoteInnerMessage({}).ok).toBe(false);
  });

  it('rejects a hello with a missing field', () => {
    expect(parseRemoteInnerMessage({ t: 'hello', loaderVersion: '1', visible: true }).ok).toBe(false);
    expect(
      parseRemoteInnerMessage({ t: 'hello', protocolVersion: 1, visible: true }).ok,
    ).toBe(false);
    expect(
      parseRemoteInnerMessage({ t: 'hello', protocolVersion: 1, loaderVersion: '1' }).ok,
    ).toBe(false);
  });

  it('rejects a hello with a non-boolean visible flag', () => {
    expect(
      parseRemoteInnerMessage({
        t: 'hello',
        protocolVersion: 1,
        loaderVersion: '1',
        visible: 'yes',
      }).ok,
    ).toBe(false);
  });
});

describe('parseRemoteHandshakeMessage', () => {
  it('accepts the device init', () => {
    const result = parseRemoteHandshakeMessage({ v: 1, device: 'd1', nD: 'AAAA' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toEqual({ v: 1, device: 'd1', nD: 'AAAA' });
  });

  it('accepts the host challenge', () => {
    const result = parseRemoteHandshakeMessage({ nH: 'AAAA', proof: 'BBBB' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.message).toEqual({ nH: 'AAAA', proof: 'BBBB' });
  });

  it('rejects a handshake message with a missing field', () => {
    expect(parseRemoteHandshakeMessage({ v: 1, device: 'd1' }).ok).toBe(false);
    expect(parseRemoteHandshakeMessage({ nH: 'AAAA' }).ok).toBe(false);
    expect(parseRemoteHandshakeMessage({}).ok).toBe(false);
    expect(parseRemoteHandshakeMessage(null).ok).toBe(false);
  });

  it('does not mistake an inner message for a handshake message', () => {
    // `hello` has no `v` and no `nH`, so it is neither init nor challenge.
    const result = parseRemoteHandshakeMessage({ t: 'hello', protocolVersion: 1 });
    expect(result.ok).toBe(false);
  });
});

describe('message unions', () => {
  it('covers every documented inner message', () => {
    // A compile-time check that the union still has the members the rest of
    // the protocol expects; the runtime list mirrors it.
    const samples: RemoteInnerMessage[] = [
      { t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: false },
      { t: 'helloReply', protocolVersion: 1, room: 'r', uiVersion: '1', uiHash: 'h', uiBytes: 0 },
      { t: 'bundleStart', uiHash: 'h', chunks: 1 },
      { t: 'bundleChunk', index: 0, data: 'AAAA' },
      { t: 'bundleEnd', uiHash: 'h' },
      { t: 'catchup' },
      { t: 'pushSubscribe', subscription: {} },
      { t: 'pushUnsubscribe', endpoint: 'https://x' },
      { t: 'versionNotice', code: 'update-relay', message: 'x' },
      { t: 'deviceRevoked' },
      { t: 'hostMessage', message: { type: 'ready' } as never },
      { t: 'clientMessage', message: { type: 'ready' } as never },
    ];
    for (const sample of samples) {
      expect(parseRemoteInnerMessage(sample).ok, sample.t).toBe(true);
    }
  });
});


describe('the numbers on the wire', () => {
  it('refuses a fractional or non-finite protocol version', () => {
    for (const version of [0, 1.5, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(
        parseRemoteInnerMessage({
          t: 'hello',
          protocolVersion: version,
          loaderVersion: '1',
          visible: true,
        }).ok,
      ).toBe(false);
    }
  });

  it('refuses a fractional chunk index or count', () => {
    expect(parseRemoteInnerMessage({ t: 'bundleChunk', index: 0.5, data: 'AAAA' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'bundleChunk', index: -1, data: 'AAAA' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'bundleStart', uiHash: 'abc', chunks: 1.5 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'bundleStart', uiHash: 'abc', chunks: 0 }).ok).toBe(false);
  });

  it('refuses a byte count that is not a whole number', () => {
    expect(
      parseRemoteInnerMessage({
        t: 'helloReply',
        protocolVersion: 1,
        room: 'room-1',
        uiVersion: '1',
        uiHash: 'abc',
        uiBytes: 1024.5,
      }).ok,
    ).toBe(false);
  });

  it('refuses a chunk that is not base64', () => {
    expect(parseRemoteInnerMessage({ t: 'bundleChunk', index: 0, data: 'not base64!' }).ok).toBe(false);
  });

  it('refuses a chunk whose encoded length is beyond the limit', () => {
    const tooLong = 'A'.repeat(Math.ceil((REMOTE_BUNDLE_CHUNK_BYTES + 1) * 4 / 3) + 4);
    const result = parseRemoteInnerMessage({ t: 'bundleChunk', index: 0, data: tooLong });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('invalid data');
  });

  it('refuses a chunk whose decoded size is beyond the limit', () => {
    // A *valid* base64 string that is short enough by its encoded length but
    // decodes to more than a chunk may hold.
    const tooBig = base64Encode(new Uint8Array(REMOTE_BUNDLE_CHUNK_BYTES + 1));
    const result = parseRemoteInnerMessage({ t: 'bundleChunk', index: 0, data: tooBig });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('too large');
  });

  it('refuses a handshake with a version that is not a whole number', () => {
    expect(parseRemoteHandshakeMessage({ v: 1.5, device: 'd1', nD: 'AAAA' }).ok).toBe(false);
    expect(parseRemoteHandshakeMessage({ v: 0, device: 'd1', nD: 'AAAA' }).ok).toBe(false);
  });
});
