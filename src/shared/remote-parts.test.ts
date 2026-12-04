/**
 * Tests for large inner messages in parts.
 */

import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DIRECTION_HOST_TO_DEVICE,
  base64Encode,
  frameAad,
  importAesKey,
  randomBytes,
  sealFrame,
  utf8,
  type RemoteCrypto,
} from './remote-crypto';
import { RELAY_MAX_FRAME_BYTES, isFrameWithinLimit } from './remote-envelope';
import {
  REMOTE_MAX_JOINED_BYTES,
  REMOTE_MAX_PART_ID_CHARS,
  REMOTE_PART_BYTES,
  parseRemoteInnerMessage,
  type RemoteInnerMessage,
  type RemotePart,
} from './remote-messages';
import { PartJoiner, RemotePartsError, messageToPlaintexts } from './remote-parts';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

/** A host message carrying `text`, the way a transcript travels. */
function transcript(text: string): RemoteInnerMessage {
  return { t: 'hostMessage', message: { type: 'sessionMessages', messages: [{ text }] } };
}

/** Parse each plaintext as the receiver would, and feed the joiner. */
function receive(joiner: PartJoiner, plaintexts: Uint8Array[]) {
  const results = [];
  for (const plaintext of plaintexts) {
    const parsed = parseRemoteInnerMessage(JSON.parse(new TextDecoder().decode(plaintext)));
    if (!parsed.ok) throw new Error(parsed.reason);
    results.push(joiner.accept(parsed.message));
  }
  return results;
}

/** The size of a message's UTF-8 JSON. */
function sizeOf(message: RemoteInnerMessage): number {
  return utf8(JSON.stringify(message)).length;
}

/** A transcript whose UTF-8 JSON is exactly `bytes` long. */
function transcriptOfSize(bytes: number): RemoteInnerMessage {
  const overhead = sizeOf(transcript(''));
  return transcript('a'.repeat(bytes - overhead));
}

describe('messageToPlaintexts', () => {
  it('sends a message that fits whole, unchanged', () => {
    const message: RemoteInnerMessage = { t: 'catchup' };
    expect(messageToPlaintexts(message, 'm1')).toEqual([utf8(JSON.stringify(message))]);
  });

  it('sends a message of exactly one slice whole, and one byte more in two parts', () => {
    const atLimit = transcriptOfSize(REMOTE_PART_BYTES);
    expect(sizeOf(atLimit)).toBe(REMOTE_PART_BYTES);
    expect(messageToPlaintexts(atLimit, 'm1')).toHaveLength(1);

    const overLimit = transcriptOfSize(REMOTE_PART_BYTES + 1);
    const parts = messageToPlaintexts(overLimit, 'm2');
    expect(parts).toHaveLength(2);
    const second = JSON.parse(new TextDecoder().decode(parts[1])) as RemotePart;
    expect(second).toMatchObject({ t: 'part', id: 'm2', index: 1, count: 2 });
  });

  it('keeps every sealed part inside the relay frame cap — even for multi-byte text', async () => {
    // 512 Ki *characters* of CJK would be 1.5 MiB of UTF-8; the slices are of
    // bytes, so every part stays under the cap whatever the text.
    const key = await importAesKey(crypto, randomBytes(crypto, 32));
    const aad = frameAad('room-1', 'device-1');
    const message = transcript('漢字'.repeat(400_000) + '🙂'.repeat(100_000));
    const plaintexts = messageToPlaintexts(message, 'm1');
    expect(plaintexts.length).toBeGreaterThan(3);
    let counter = 0;
    for (const plaintext of plaintexts) {
      const sealed = await sealFrame(crypto, key, counter++, DIRECTION_HOST_TO_DEVICE, aad, plaintext);
      expect(sealed.length).toBeLessThan(RELAY_MAX_FRAME_BYTES);
      expect(isFrameWithinLimit(base64Encode(sealed))).toBe(true);
    }
  });

  it('refuses a message larger than a receiver joins', () => {
    const tooLarge = transcriptOfSize(REMOTE_MAX_JOINED_BYTES + 1);
    expect(() => messageToPlaintexts(tooLarge, 'm1')).toThrow(RemotePartsError);
  });

  it('refuses an id the receiver would refuse — even for a message that goes whole', () => {
    const small: RemoteInnerMessage = { t: 'catchup' };
    const large = transcriptOfSize(REMOTE_PART_BYTES + 1);
    for (const id of ['', 'x'.repeat(REMOTE_MAX_PART_ID_CHARS + 1)]) {
      expect(() => messageToPlaintexts(small, id)).toThrow(RemotePartsError);
      expect(() => messageToPlaintexts(large, id)).toThrow(RemotePartsError);
    }
    // The longest id the receiver takes is accepted, and its parts parse.
    const longest = 'x'.repeat(REMOTE_MAX_PART_ID_CHARS);
    const results = receive(new PartJoiner(), messageToPlaintexts(large, longest));
    expect(results.at(-1)).toEqual({ kind: 'message', message: large });
  });

  it('does not cut a part again', () => {
    expect(() =>
      messageToPlaintexts({ t: 'part', id: 'x', index: 0, count: 2, data: 'AAAA' }, 'm1'),
    ).toThrow(RemotePartsError);
  });
});

describe('PartJoiner', () => {
  it('passes a whole message straight through', () => {
    const joiner = new PartJoiner();
    expect(joiner.accept({ t: 'catchup' })).toEqual({ kind: 'message', message: { t: 'catchup' } });
    expect(joiner.joining).toBe(false);
  });

  it('joins a transcript over 1 MiB, cut through the middle of characters', () => {
    // Three-byte characters, so the 512 KiB boundaries fall inside them: the
    // bytes are joined before they are decoded, and nothing is lost.
    const message = transcript('漢'.repeat(700_000));
    const plaintexts = messageToPlaintexts(message, 'm1');
    const first = JSON.parse(new TextDecoder().decode(plaintexts[0])) as RemotePart;
    const firstSlice = Buffer.from(first.data, 'base64');
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(firstSlice)).toThrow();

    const joiner = new PartJoiner();
    const results = receive(joiner, plaintexts);
    expect(results.slice(0, -1).every((result) => result.kind === 'pending')).toBe(true);
    expect(results.at(-1)).toEqual({ kind: 'message', message });
    expect(joiner.joining).toBe(false);
  });

  it('joins the UI bundle like any other large message', () => {
    const bundle: RemoteInnerMessage = {
      t: 'bundle',
      uiHash: 'abc',
      // Bytes that do not compress or repeat in an obvious way; random bytes
      // would do, but getRandomValues stops at 64 KiB per call.
      data: base64Encode(new Uint8Array(900_000).map((_, i) => (i * 131 + (i >> 8)) & 0xff)),
    };
    const results = receive(new PartJoiner(), messageToPlaintexts(bundle, 'ui'));
    expect(results.at(-1)).toEqual({ kind: 'message', message: bundle });
  });

  const part = (overrides: Partial<RemotePart>): RemotePart => ({
    t: 'part',
    id: 'm1',
    index: 0,
    count: 3,
    data: base64Encode(utf8('{"t":')),
    ...overrides,
  });

  it('refuses a run that does not begin with part 0', () => {
    const joiner = new PartJoiner();
    expect(joiner.accept(part({ index: 1 })).kind).toBe('error');
    expect(joiner.joining).toBe(false);
  });

  it('refuses a part out of place, and drops the message being joined', () => {
    for (const wrong of [{ index: 2 }, { id: 'other', index: 1 }, { count: 4, index: 1 }]) {
      const joiner = new PartJoiner();
      expect(joiner.accept(part({})).kind).toBe('pending');
      expect(joiner.accept(part(wrong)).kind).toBe('error');
      expect(joiner.joining).toBe(false);
    }
  });

  it('refuses another message in the middle of a run of parts', () => {
    const joiner = new PartJoiner();
    joiner.accept(part({}));
    expect(joiner.accept({ t: 'catchup' }).kind).toBe('error');
    // And recovers: the next message is taken as it comes.
    expect(joiner.accept({ t: 'catchup' }).kind).toBe('message');
  });

  it('refuses parts that add up to more than a receiver joins', () => {
    // The parser bounds the count, so this cannot arrive from the wire; the
    // joiner holds the bound on its own all the same.
    const joiner = new PartJoiner();
    const slice = base64Encode(new Uint8Array(REMOTE_PART_BYTES));
    const count = REMOTE_MAX_JOINED_BYTES / REMOTE_PART_BYTES + 1;
    let last = joiner.accept(part({ index: 0, count, data: slice }));
    for (let index = 1; index < count && last.kind === 'pending'; index++) {
      last = joiner.accept(part({ index, count, data: slice }));
    }
    expect(last).toEqual({ kind: 'error', reason: 'the parts add up to more than a receiver joins' });
  });

  it('refuses joined bytes that are not UTF-8, not JSON, or a part', () => {
    const cases: Array<[Uint8Array, string]> = [
      [new Uint8Array([0xff, 0xfe, 0xfd]), 'not UTF-8'],
      [utf8('not json'), 'not JSON'],
      [utf8(JSON.stringify({ t: 'part', id: 'x', index: 0, count: 2, data: 'AAAA' })), 'a part inside'],
      [utf8(JSON.stringify({ t: 'nonsense' })), 'unknown t'],
    ];
    for (const [bytes, reason] of cases) {
      const joiner = new PartJoiner();
      const half = Math.ceil(bytes.length / 2);
      joiner.accept(part({ index: 0, count: 2, data: base64Encode(bytes.subarray(0, half)) }));
      const result = joiner.accept(part({ index: 1, count: 2, data: base64Encode(bytes.subarray(half)) }));
      expect(result.kind).toBe('error');
      if (result.kind === 'error') expect(result.reason).toContain(reason);
    }
  });
});
