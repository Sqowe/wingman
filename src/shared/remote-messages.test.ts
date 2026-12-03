/**
 * Tests for the inner (encrypted) protocol messages.
 */

import { describe, it, expect } from 'vitest';
import { base64Encode } from './remote-crypto';
import {
  REMOTE_MAX_BATCH_MESSAGES,
  REMOTE_MAX_DEVICE_NAME_CHARS,
  REMOTE_MAX_PARTS,
  REMOTE_PART_BYTES,
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  parseRemotePairHandshakeMessage,
  parseRemotePairMessage,
  isValidDeviceName,
  type RemoteInnerMessage,
  type RemotePairMessage,
} from './remote-messages';

describe('the batch of host messages', () => {
  it('accepts a batch', () => {
    const result = parseRemoteInnerMessage({
      t: 'hostBatch',
      messages: [{ type: 'agentStatus' }, { type: 'agentEvent' }],
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a batch of the most messages the protocol allows', () => {
    const messages = Array.from({ length: REMOTE_MAX_BATCH_MESSAGES }, () => ({
      type: 'agentEvent',
    }));
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages }).ok).toBe(true);
  });

  it('refuses a batch of one message too many', () => {
    const messages = Array.from({ length: REMOTE_MAX_BATCH_MESSAGES + 1 }, () => ({
      type: 'agentEvent',
    }));
    const result = parseRemoteInnerMessage({ t: 'hostBatch', messages });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('too many');
  });

  it('refuses a batch that is not a list', () => {
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages: 'nope' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'hostBatch' }).ok).toBe(false);
  });

  it('refuses a batch with a message that is not an object', () => {
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages: ['nope'] }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages: [null] }).ok).toBe(false);
  });

  it('refuses a batch with a message that has no type', () => {
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages: [{ nope: 1 }] }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'hostBatch', messages: [{ type: 42 }] }).ok).toBe(false);
  });
});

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

  it('accepts the bundle as one message, and a part of a larger one', () => {
    expect(parseRemoteInnerMessage({ t: 'bundle', uiHash: 'abc', data: 'AAAA' }).ok).toBe(true);
    expect(
      parseRemoteInnerMessage({ t: 'part', id: 'm1', index: 1, count: 2, data: 'AAAA' }).ok,
    ).toBe(true);
  });

  it('no longer knows the bundle chunk messages the parts replaced', () => {
    for (const t of ['bundleStart', 'bundleChunk', 'bundleEnd']) {
      expect(parseRemoteInnerMessage({ t, uiHash: 'abc', index: 0, chunks: 1, data: 'AAAA' }).ok).toBe(
        false,
      );
    }
  });

  it('rejects a part whose index is outside its count, or a count of one', () => {
    const part = { t: 'part', id: 'm1', data: 'AAAA' };
    expect(parseRemoteInnerMessage({ ...part, index: -1, count: 2 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ ...part, index: 2, count: 2 }).ok).toBe(false);
    // A message that fits in one part travels whole.
    expect(parseRemoteInnerMessage({ ...part, index: 0, count: 1 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ ...part, index: 0, count: REMOTE_MAX_PARTS + 1 }).ok).toBe(
      false,
    );
    expect(parseRemoteInnerMessage({ ...part, id: '', index: 0, count: 2 }).ok).toBe(false);
  });

  it('accepts a visibility change, and only a boolean one', () => {
    expect(parseRemoteInnerMessage({ t: 'visibility', visible: false }).ok).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'visibility', visible: 'no' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'visibility' }).ok).toBe(false);
  });

  it('accepts catchup, push and revocation messages', () => {
    expect(parseRemoteInnerMessage({ t: 'catchup' }).ok).toBe(true);
    expect(
      parseRemoteInnerMessage({
        t: 'pushSubscribe',
        subscription: { endpoint: 'https://x' },
        vapidPublicKey: 'BKey',
      }).ok,
    ).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'pushUnsubscribe', endpoint: 'https://x' }).ok).toBe(true);
    // Without an endpoint: this phone's subscription, whichever it is.
    expect(parseRemoteInnerMessage({ t: 'pushUnsubscribe' })).toEqual({
      ok: true,
      message: { t: 'pushUnsubscribe' },
    });
    expect(parseRemoteInnerMessage({ t: 'pushUnsubscribe', endpoint: 7 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'deviceRevoked' }).ok).toBe(true);
  });

  it('rejects a push subscription with nothing in it, or without the key it was made for', () => {
    expect(parseRemoteInnerMessage({ t: 'pushSubscribe' }).ok).toBe(false);
    expect(
      parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: null, vapidPublicKey: 'B' }).ok,
    ).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: {} }).ok).toBe(false);
    expect(
      parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: {}, vapidPublicKey: 7 }).ok,
    ).toBe(false);
  });

  it("carries the phone's request numbers, and only whole ones", () => {
    expect(parseRemoteInnerMessage({ t: 'pushQuery', ref: 3 })).toEqual({
      ok: true,
      message: { t: 'pushQuery', ref: 3 },
    });
    expect(parseRemoteInnerMessage({ t: 'pushUnsubscribe', ref: 4 })).toEqual({
      ok: true,
      message: { t: 'pushUnsubscribe', ref: 4 },
    });
    expect(
      parseRemoteInnerMessage({ t: 'pushSubscribe', subscription: {}, vapidPublicKey: 'B', ref: 5 }),
    ).toMatchObject({ ok: true, message: { ref: 5 } });
    expect(parseRemoteInnerMessage({ t: 'pushStatus', subscribed: true, ref: 6 })).toEqual({
      ok: true,
      message: { t: 'pushStatus', ref: 6, subscribed: true },
    });
    for (const ref of [-1, 1.5, 'x', 2 ** 32]) {
      expect(parseRemoteInnerMessage({ t: 'pushQuery', ref }).ok).toBe(false);
      expect(parseRemoteInnerMessage({ t: 'pushStatus', subscribed: true, ref }).ok).toBe(false);
    }
  });

  it('reads how push stands, field by field', () => {
    expect(parseRemoteInnerMessage({ t: 'pushQuery' })).toEqual({ ok: true, message: { t: 'pushQuery' } });
    expect(
      parseRemoteInnerMessage({ t: 'pushStatus', publicKey: 'BKey', subscribed: true, extra: 1 }),
    ).toEqual({ ok: true, message: { t: 'pushStatus', publicKey: 'BKey', subscribed: true } });
    expect(
      parseRemoteInnerMessage({ t: 'pushStatus', subscribed: false, problem: 'unsupported-service' })
        .ok,
    ).toBe(true);
    expect(parseRemoteInnerMessage({ t: 'pushStatus' }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'pushStatus', subscribed: false, problem: 'other' }).ok).toBe(
      false,
    );
    expect(parseRemoteInnerMessage({ t: 'pushStatus', subscribed: true, publicKey: 3 }).ok).toBe(
      false,
    );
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
      { t: 'bundle', uiHash: 'h', data: 'AAAA' },
      { t: 'part', id: 'm1', index: 0, count: 2, data: 'AAAA' },
      { t: 'catchup' },
      { t: 'visibility', visible: true },
      { t: 'pushSubscribe', subscription: {}, vapidPublicKey: 'BKey' },
      { t: 'pushUnsubscribe', endpoint: 'https://x' },
      { t: 'pushQuery' },
      { t: 'pushStatus', subscribed: false },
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

  it('refuses a fractional part index or count', () => {
    const part = { t: 'part', id: 'm1', data: 'AAAA' };
    expect(parseRemoteInnerMessage({ ...part, index: 0.5, count: 2 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ ...part, index: 0, count: 2.5 }).ok).toBe(false);
    expect(parseRemoteInnerMessage({ ...part, index: 0, count: 0 }).ok).toBe(false);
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

  it('refuses a part or a bundle whose data is not base64', () => {
    expect(
      parseRemoteInnerMessage({ t: 'part', id: 'm1', index: 0, count: 2, data: 'not base64!' }).ok,
    ).toBe(false);
    expect(parseRemoteInnerMessage({ t: 'bundle', uiHash: 'h', data: 'not base64!' }).ok).toBe(false);
  });

  it('refuses a part whose encoded length is beyond the limit', () => {
    const tooLong = 'A'.repeat(Math.ceil(REMOTE_PART_BYTES / 3) * 4 + 4);
    const result = parseRemoteInnerMessage({ t: 'part', id: 'm1', index: 0, count: 2, data: tooLong });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('invalid data');
  });

  it('refuses a part whose decoded size is beyond the limit', () => {
    // A *valid* base64 string that is short enough by its encoded length but
    // decodes to more than a slice may hold.
    const tooBig = base64Encode(new Uint8Array(REMOTE_PART_BYTES + 1));
    const result = parseRemoteInnerMessage({ t: 'part', id: 'm1', index: 0, count: 2, data: tooBig });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('too large');
  });

  it('accepts a part that holds exactly a full slice', () => {
    const full = base64Encode(new Uint8Array(REMOTE_PART_BYTES));
    expect(parseRemoteInnerMessage({ t: 'part', id: 'm1', index: 0, count: 2, data: full }).ok).toBe(
      true,
    );
  });

  it('refuses a handshake with a version that is not a whole number', () => {
    expect(parseRemoteHandshakeMessage({ v: 1.5, device: 'd1', nD: 'AAAA' }).ok).toBe(false);
    expect(parseRemoteHandshakeMessage({ v: 0, device: 'd1', nD: 'AAAA' }).ok).toBe(false);
  });
});

describe('parseRemotePairHandshakeMessage', () => {
  it('accepts the page init and the host challenge', () => {
    expect(parseRemotePairHandshakeMessage({ v: 1, nP: 'AAAA' })).toEqual({
      ok: true,
      message: { v: 1, nP: 'AAAA' },
    });
    expect(parseRemotePairHandshakeMessage({ nH: 'AAAA' })).toEqual({
      ok: true,
      message: { nH: 'AAAA' },
    });
  });

  it("refuses a device's handshake message on a pairing channel", () => {
    expect(parseRemotePairHandshakeMessage({ v: 1, device: 'd1', nD: 'AAAA' }).ok).toBe(false);
    expect(parseRemotePairHandshakeMessage({ nH: 'AAAA', proof: 'BBBB' }).ok).toBe(false);
  });

  it('refuses a malformed one', () => {
    expect(parseRemotePairHandshakeMessage({ v: 1 }).ok).toBe(false);
    expect(parseRemotePairHandshakeMessage({ v: 0.5, nP: 'AAAA' }).ok).toBe(false);
    expect(parseRemotePairHandshakeMessage({}).ok).toBe(false);
    expect(parseRemotePairHandshakeMessage('x').ok).toBe(false);
  });
});

describe('parseRemotePairMessage', () => {
  const key = base64Encode(new Uint8Array(32).fill(7));

  it('accepts the four pairing messages', () => {
    const samples: RemotePairMessage[] = [
      { t: 'pairRequest', name: 'iPhone Safari' },
      { t: 'pairAccepted', machine: 'm1', deviceId: 'd1', deviceKey: key },
      { t: 'pairRejected', reason: 'refused' },
      { t: 'pairRejected', reason: 'expired' },
      { t: 'pairConfirmed', deviceId: 'd1' },
    ];
    for (const sample of samples) {
      expect(parseRemotePairMessage(sample)).toEqual({ ok: true, message: sample });
    }
  });

  it('refuses a name that is empty, blank or too long', () => {
    expect(parseRemotePairMessage({ t: 'pairRequest', name: '' }).ok).toBe(false);
    expect(parseRemotePairMessage({ t: 'pairRequest', name: '   ' }).ok).toBe(false);
    expect(
      parseRemotePairMessage({ t: 'pairRequest', name: 'x'.repeat(REMOTE_MAX_DEVICE_NAME_CHARS + 1) })
        .ok,
    ).toBe(false);
  });

  it('refuses a name that could rearrange the dialog it is shown in', () => {
    // A line break adds a line of the name's own to the approval; a mark
    // that reverses the text makes the name read as something else.
    const names = [
      'iPhone\nThis request is from your own phone',
      'iPhone\r',
      'iPhone\t',
      'iPhone\u0000',
      'iPhone\u007F',
      'iPhone\u0085',
      'iPhone\u2028',
      'iPhone\u2029',
      'enohP\u202E',
      '\u202Dphone',
      '\u2066phone\u2069',
      'phone\u200F',
      'phone\u061C',
    ];
    for (const name of names) {
      expect(isValidDeviceName(name)).toBe(false);
      expect(parseRemotePairMessage({ t: 'pairRequest', name }).ok).toBe(false);
    }
  });

  it('accepts a name in any script, emoji included', () => {
    for (const name of ['Пиксель Миши', 'iPhone de José', '小米手机', 'Phone 👨\u200D👩\u200D👧']) {
      expect(isValidDeviceName(name)).toBe(true);
    }
  });

  it('refuses a confirmation without a device', () => {
    expect(parseRemotePairMessage({ t: 'pairConfirmed' }).ok).toBe(false);
    expect(parseRemotePairMessage({ t: 'pairConfirmed', deviceId: '' }).ok).toBe(false);
    expect(parseRemotePairMessage({ t: 'pairConfirmed', deviceId: 'x'.repeat(129) }).ok).toBe(false);
  });

  it('refuses a device key that is not exactly 32 bytes', () => {
    for (const length of [0, 16, 31, 33]) {
      const deviceKey = base64Encode(new Uint8Array(length));
      expect(
        parseRemotePairMessage({ t: 'pairAccepted', machine: 'm1', deviceId: 'd1', deviceKey }).ok,
      ).toBe(false);
    }
  });

  it('refuses an unknown reason', () => {
    expect(parseRemotePairMessage({ t: 'pairRejected', reason: 'busy' }).ok).toBe(false);
  });

  it('keeps the two channels apart', () => {
    // A device session never accepts a pairing message, and a pairing
    // channel never accepts anything else.
    expect(parseRemoteInnerMessage({ t: 'pairRequest', name: 'x' }).ok).toBe(false);
    expect(parseRemotePairMessage({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true }).ok).toBe(false);
  });
});
