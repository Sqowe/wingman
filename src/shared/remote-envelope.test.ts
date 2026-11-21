/**
 * Tests for the relay envelope — the only contract the relay repository has.
 */

import { describe, it, expect } from 'vitest';
import {
  RELAY_MAX_CT_CHARS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_MAX_DEVICES,
  RELAY_MAX_ID_CHARS,
  RELAY_MAX_ROOMS,
  byteLengthOfText,
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_DEVICE_OPS,
  RELAY_HOST_OPS,
  RELAY_PAIR_OPS,
  RELAY_REVISION,
  RELAY_TO_DEVICE_OPS,
  RELAY_TO_HOST_OPS,
  RELAY_TO_PAIR_OPS,
  decodeRelayEnvelope,
  decodedLengthOf,
  encodeRelayEnvelope,
  isFrameWithinLimit,
  parseRelayEnvelope,
  type RelayEnvelope,
} from './remote-envelope';
import { base64Encode } from './remote-crypto';

describe('parseRelayEnvelope', () => {
  it('accepts every op the host sends', () => {
    const cases: RelayEnvelope[] = [
      { op: 'open', machine: 'm1', room: 'r1' },
      { op: 'close', room: 'r1' },
      { op: 'devices', machine: 'm1', devices: ['d1', 'd2'] },
      { op: 'frame', room: 'r1', device: 'd1', ct: 'AAAA' },
      { op: 'pairOpen', machine: 'm1', pairId: 'p1' },
      { op: 'pairClose', pairId: 'p1' },
    ];
    for (const envelope of cases) {
      const result = parseRelayEnvelope(envelope);
      expect(result.ok, `${envelope.op}: ${result.ok ? '' : result.reason}`).toBe(true);
    }
  });

  it('accepts every op the relay sends', () => {
    const cases: RelayEnvelope[] = [
      { op: 'frame', room: 'r1', device: 'd1', ct: 'AAAA' },
      { op: 'rooms', rooms: ['r1', 'r2'] },
      { op: 'deviceJoined', room: 'r1', device: 'd1' },
      { op: 'deviceLeft', room: 'r1', device: 'd1' },
      { op: 'pairFrame', pairId: 'p1', ct: 'AAAA' },
    ];
    for (const envelope of cases) {
      const result = parseRelayEnvelope(envelope);
      expect(result.ok, `${envelope.op}: ${result.ok ? '' : result.reason}`).toBe(true);
    }
  });

  it('accepts a device frame without a device id', () => {
    const result = parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'AAAA' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.envelope).toEqual({ op: 'frame', room: 'r1', ct: 'AAAA' });
      expect('device' in result.envelope).toBe(false);
    }
  });

  it('rejects a non-object', () => {
    for (const raw of [null, undefined, 42, 'frame', [], true]) {
      expect(parseRelayEnvelope(raw).ok).toBe(false);
    }
  });

  it('rejects an unknown op', () => {
    const result = parseRelayEnvelope({ op: 'steal', room: 'r1' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('unknown op');
  });

  it('rejects a missing op', () => {
    expect(parseRelayEnvelope({ room: 'r1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 42 }).ok).toBe(false);
  });

  it('rejects a missing or wrongly typed id', () => {
    expect(parseRelayEnvelope({ op: 'open', room: 'r1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'open', machine: 42, room: 'r1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'open', machine: '', room: 'r1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'close' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'close', room: 42 }).ok).toBe(false);
  });

  it('rejects an id longer than the cap', () => {
    const long = 'x'.repeat(RELAY_MAX_ID_CHARS + 1);
    expect(parseRelayEnvelope({ op: 'open', machine: long, room: 'r1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'open', machine: 'm1', room: long }).ok).toBe(false);
  });

  it('rejects a devices list that is not a list of ids', () => {
    expect(parseRelayEnvelope({ op: 'devices', machine: 'm1', devices: 'd1' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'devices', machine: 'm1', devices: [42] }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'devices', machine: 'm1' }).ok).toBe(false);
  });

  it('rejects more devices than the cap allows', () => {
    const devices = Array.from({ length: RELAY_MAX_DEVICES + 1 }, (_, i) => `d${i}`);
    expect(parseRelayEnvelope({ op: 'devices', machine: 'm1', devices }).ok).toBe(false);
  });

  it('accepts exactly the maximum number of devices and rooms', () => {
    const devices = Array.from({ length: RELAY_MAX_DEVICES }, (_, i) => `d${i}`);
    expect(parseRelayEnvelope({ op: 'devices', machine: 'm1', devices }).ok).toBe(true);
    const rooms = Array.from({ length: RELAY_MAX_ROOMS }, (_, i) => `r${i}`);
    expect(parseRelayEnvelope({ op: 'rooms', rooms }).ok).toBe(true);
  });

  it('rejects more rooms than the cap allows', () => {
    const rooms = Array.from({ length: RELAY_MAX_ROOMS + 1 }, (_, i) => `r${i}`);
    expect(parseRelayEnvelope({ op: 'rooms', rooms }).ok).toBe(false);
  });

  it('rejects a ciphertext that is not base64', () => {
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'not base64!' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'AAA' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 42 }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1' }).ok).toBe(false);
  });

  it('rejects a ciphertext longer than the frame cap allows', () => {
    const tooLong = 'A'.repeat(RELAY_MAX_CT_CHARS + 4);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: tooLong }).ok).toBe(false);
  });

  it('rejects a frame whose device id is invalid', () => {
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', device: '', ct: 'AAAA' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', device: 42, ct: 'AAAA' }).ok).toBe(false);
  });

  it('rejects a pairFrame without a pair id', () => {
    expect(parseRelayEnvelope({ op: 'pairFrame', ct: 'AAAA' }).ok).toBe(false);
    expect(parseRelayEnvelope({ op: 'pairFrame', pairId: 'p1' }).ok).toBe(false);
  });

  it('rejects a versionNotice-shaped payload as an envelope', () => {
    // The inner protocol has its own message types; they must not be
    // mistaken for an envelope.
    expect(parseRelayEnvelope({ t: 'hello', protocolVersion: 1 }).ok).toBe(false);
  });
});

describe('encode / decode', () => {
  it('round-trips an envelope through JSON', () => {
    const envelope: RelayEnvelope = { op: 'frame', room: 'r1', device: 'd1', ct: 'AAAA' };
    const decoded = decodeRelayEnvelope(encodeRelayEnvelope(envelope));
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.envelope).toEqual(envelope);
  });

  it('rejects text that is not JSON', () => {
    const result = decodeRelayEnvelope('{not json');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('not valid JSON');
  });

  it('rejects valid JSON that is not an envelope', () => {
    expect(decodeRelayEnvelope('{"hello":"world"}').ok).toBe(false);
    expect(decodeRelayEnvelope('[]').ok).toBe(false);
  });
});

describe('isFrameWithinLimit', () => {
  it('accepts a ciphertext within the cap', () => {
    expect(isFrameWithinLimit('AAAA')).toBe(true);
  });

  it('rejects a ciphertext beyond the cap', () => {
    expect(isFrameWithinLimit('A'.repeat(RELAY_MAX_CT_CHARS + 4))).toBe(false);
  });

  it('rejects a non-base64 ciphertext', () => {
    expect(isFrameWithinLimit('****')).toBe(false);
  });
});


describe('the frame cap', () => {
  it('accepts a ciphertext whose decoded size is exactly the cap', () => {
    // The base64 of exactly 1 MiB.
    const ct = base64Encode(new Uint8Array(RELAY_MAX_FRAME_BYTES));
    expect(ct.length).toBe(RELAY_MAX_CT_CHARS);
    expect(decodedLengthOf(ct)).toBe(RELAY_MAX_FRAME_BYTES);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct }).ok).toBe(true);
  });

  it('refuses a ciphertext whose decoded size is one byte over the cap', () => {
    const ct = base64Encode(new Uint8Array(RELAY_MAX_FRAME_BYTES + 1));
    expect(decodedLengthOf(ct)).toBe(RELAY_MAX_FRAME_BYTES + 1);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct }).ok).toBe(false);
  });

  it('refuses a string at the encoded limit that decodes to too much', () => {
    // Base64 without padding decodes to more than the cap, even though the
    // string itself is not longer than the encoded limit.
    const unpadded = 'A'.repeat(RELAY_MAX_CT_CHARS);
    expect(decodedLengthOf(unpadded)).toBeGreaterThan(RELAY_MAX_FRAME_BYTES);
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: unpadded }).ok).toBe(false);
  });

  it('measures the decoded size from the encoded length and the padding', () => {
    expect(decodedLengthOf('AAAA')).toBe(3);
    expect(decodedLengthOf('AAA=')).toBe(2);
    expect(decodedLengthOf('AA==')).toBe(1);
    expect(decodedLengthOf('')).toBe(0);
  });

  it('leaves room in the message limit for the envelope around the ciphertext', () => {
    // The ciphertext travels as base64 inside a JSON envelope, so the message
    // limit has to be larger than the ciphertext's.
    expect(RELAY_MAX_MESSAGE_BYTES).toBeGreaterThan(RELAY_MAX_CT_CHARS);
  });
});


describe('the message limit', () => {
  it('refuses a message that is beyond the limit, before it is parsed', () => {
    const huge = JSON.stringify({
      op: 'frame',
      room: 'r1',
      ct: 'A'.repeat(RELAY_MAX_MESSAGE_BYTES + 1000),
    });
    const result = decodeRelayEnvelope(huge);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('size limit');
  });

  it('accepts a message that is exactly at the limit', () => {
    // The envelope's own fields are small; the padding brings the message
    // to exactly the limit.
    // The padding is in a field the parser ignores. The overhead is measured
    // rather than guessed, so the message lands exactly on the limit.
    const overhead = byteLengthOfText(JSON.stringify({ op: 'close', room: 'r1', pad: '' }));
    const pad = 'r'.repeat(RELAY_MAX_MESSAGE_BYTES - overhead);
    const message = JSON.stringify({ op: 'close', room: 'r1', pad });
    expect(byteLengthOfText(message)).toBe(RELAY_MAX_MESSAGE_BYTES);
    expect(decodeRelayEnvelope(message).ok).toBe(true);

    // One byte more — inside the padding, so the message stays valid JSON —
    // is over the limit, and it is the size that refuses it.
    const over = JSON.stringify({ op: 'close', room: 'r1', pad: pad + 'r' });
    const result = decodeRelayEnvelope(over);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('size limit');
  });

  it('measures bytes, not characters', () => {
    // A multi-byte character is three bytes in UTF-8 and one character in the
    // string — the limit is in bytes.
    const text = 'é'.repeat(10);
    expect(text.length).toBe(10);
    expect(byteLengthOfText(text)).toBe(20);
  });

  it('refuses a message whose bytes exceed the limit even when its characters do not', () => {
    const text = 'é'.repeat(Math.ceil(RELAY_MAX_MESSAGE_BYTES / 2) + 10);
    expect(text.length).toBeLessThan(RELAY_MAX_MESSAGE_BYTES);
    expect(byteLengthOfText(text)).toBeGreaterThan(RELAY_MAX_MESSAGE_BYTES);
    expect(decodeRelayEnvelope(text).ok).toBe(false);
  });
});


describe('the operation tables', () => {
  it('lists every op each role sends', () => {
    // The tables are the contract a relay implementation is written against,
    // so they have to name every op the role actually sends — including the
    // host's pairing response, which the pairing flow needs.
    expect([...RELAY_HOST_OPS].sort()).toEqual(
      ['close', 'devices', 'frame', 'open', 'pairClose', 'pairFrame', 'pairOpen'].sort(),
    );
    // A device's connection carries room traffic only; pairing has its own
    // connection and its own list.
    expect([...RELAY_DEVICE_OPS].sort()).toEqual(['frame']);
    expect([...RELAY_PAIR_OPS].sort()).toEqual(['pairFrame']);
    expect([...RELAY_TO_HOST_OPS].sort()).toEqual(
      ['deviceJoined', 'deviceLeft', 'frame', 'pairFrame', 'welcome'].sort(),
    );
    expect([...RELAY_TO_DEVICE_OPS].sort()).toEqual(['frame', 'rooms']);
    expect([...RELAY_TO_PAIR_OPS].sort()).toEqual(['pairFrame']);
  });

  it('names no op that the parser does not know', () => {
    for (const op of [
      ...RELAY_HOST_OPS,
      ...RELAY_DEVICE_OPS,
      ...RELAY_PAIR_OPS,
      ...RELAY_TO_HOST_OPS,
      ...RELAY_TO_DEVICE_OPS,
      ...RELAY_TO_PAIR_OPS,
    ]) {
      // A bare op is missing its fields, so it is refused — but for its
      // fields, never as an op the parser has not heard of.
      const result = parseRelayEnvelope({ op });
      expect(result.ok ? '' : result.reason).not.toMatch(/^unknown op/);
    }
  });
});

describe('the relay revision and the close codes', () => {
  it('parses the welcome, and rejects one without a usable revision', () => {
    expect(parseRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION })).toEqual({
      ok: true,
      envelope: { op: 'welcome', rev: RELAY_REVISION },
    });
    for (const rev of [0, -1, 1.5, '1', null, undefined, 65_536]) {
      expect(parseRelayEnvelope({ op: 'welcome', rev }).ok).toBe(false);
    }
  });

  it('keeps the close codes a phone acts on distinct and in the application range', () => {
    // A phone retries on "offline", asks to pair again on "not paired", and
    // asks for a new code on "unknown pairing channel" — three different
    // actions, so three different codes, all in the range reserved for
    // applications (4000–4999).
    const codes = [
      RELAY_CLOSE_MACHINE_OFFLINE,
      RELAY_CLOSE_NOT_PAIRED,
      RELAY_CLOSE_UNKNOWN_PAIRING,
    ];
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
    }
  });
});
