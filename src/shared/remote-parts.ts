/**
 * Large inner messages, in parts.
 *
 * The relay carries at most 1 MiB of ciphertext in one frame, and one inner
 * message can be larger than that however it is batched: `sessionMessages`
 * carries the whole transcript, and a long session with tool output passes
 * 1 MiB easily; the UI bundle is larger still. So a message whose UTF-8 JSON
 * is larger than {@link REMOTE_PART_BYTES} is cut into slices of its bytes,
 * and each slice travels, in base64, as a `part` sealed as an ordinary frame.
 *
 * ## Why the slices are of bytes, not of characters
 *
 * The frame cap is in bytes. A slice of 512 Ki *characters* could be three
 * times that in UTF-8 — a transcript in Chinese, say — and burst the cap.
 * Cutting the UTF-8 bytes bounds every part exactly; a cut in the middle of a
 * character is harmless, because the receiver joins the bytes before it
 * decodes them.
 *
 * ## One message at a time
 *
 * The sender sends the parts of a message one after another, with nothing
 * between them, and frames arrive in order — the frame counter makes a gap or
 * a reorder impossible. So the receiver joins one message at a time: a part
 * out of place, or another message in the middle of a run of parts, is a
 * broken sender, and the message being joined is dropped.
 *
 * Runs on both ends — the extension host and the phone — so, like the rest of
 * `src/shared/remote-*`, it touches no platform API beyond `TextDecoder`.
 *
 * See `docs/design/remote-control.md` §6.2.
 */

import { base64Decode, base64Encode, concatBytes, utf8 } from './remote-crypto';
import {
  REMOTE_MAX_JOINED_BYTES,
  REMOTE_MAX_PART_ID_CHARS,
  REMOTE_PART_BYTES,
  parseRemoteInnerMessage,
  type RemoteInnerMessage,
  type RemotePart,
} from './remote-messages';

/** A message the sender cannot send: the receiver would refuse to join it. */
export class RemotePartsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemotePartsError';
  }
}

/**
 * Turn one inner message into the plaintexts to seal, in the order to send
 * them.
 *
 * A message whose UTF-8 JSON fits in {@link REMOTE_PART_BYTES} is one
 * plaintext, unchanged. A larger one is a run of parts, each carrying at most
 * {@link REMOTE_PART_BYTES} of the message's bytes.
 *
 * `id` names the run. The receiver joins one message at a time, so the id is
 * a consistency check rather than an address; a counter per connection is
 * enough.
 *
 * Throws {@link RemotePartsError} for a message larger than
 * {@link REMOTE_MAX_JOINED_BYTES} — the receiver would drop it, so sending it
 * would only spend the link — for a `part` itself, which is never cut again,
 * and for an id the receiver would refuse (empty, or longer than
 * {@link REMOTE_MAX_PART_ID_CHARS}). The id is checked even when the message
 * goes whole, so a bad id fails at once rather than the first time a message
 * grows large enough to be cut.
 */
export function messageToPlaintexts(message: RemoteInnerMessage, id: string): Uint8Array[] {
  if (id.length === 0 || id.length > REMOTE_MAX_PART_ID_CHARS) {
    throw new RemotePartsError(
      `a part id is 1 to ${REMOTE_MAX_PART_ID_CHARS} characters, got ${id.length}`,
    );
  }
  if (message.t === 'part') {
    throw new RemotePartsError('a part is not cut into parts again');
  }
  const bytes = utf8(JSON.stringify(message));
  if (bytes.length <= REMOTE_PART_BYTES) return [bytes];
  if (bytes.length > REMOTE_MAX_JOINED_BYTES) {
    throw new RemotePartsError(
      `a message of ${bytes.length} bytes is larger than the ${REMOTE_MAX_JOINED_BYTES} a receiver joins`,
    );
  }
  const count = Math.ceil(bytes.length / REMOTE_PART_BYTES);
  const plaintexts: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const slice = bytes.subarray(index * REMOTE_PART_BYTES, (index + 1) * REMOTE_PART_BYTES);
    const part: RemotePart = { t: 'part', id, index, count, data: base64Encode(slice) };
    plaintexts.push(utf8(JSON.stringify(part)));
  }
  return plaintexts;
}

/** What the joiner made of one message. */
export type PartJoinResult =
  /** A whole message: one that came whole, or the last part of a run. */
  | { kind: 'message'; message: RemoteInnerMessage }
  /** A part of a run that is not complete yet. */
  | { kind: 'pending' }
  /** A broken run: the message being joined is dropped. */
  | { kind: 'error'; reason: string };

/** Decodes UTF-8 and throws on a malformed sequence, rather than replacing it. */
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Joins the parts of one message at a time.
 *
 * One per direction of a session. Feed it every inner message of that
 * direction, parsed, in the order it arrived; it hands back whole messages.
 */
export class PartJoiner {
  private _id: string | undefined;
  private _count = 0;
  private _slices: Uint8Array[] = [];
  private _bytes = 0;

  /** Whether a run of parts is being joined. */
  public get joining(): boolean {
    return this._id !== undefined;
  }

  /** Feed one parsed inner message. */
  public accept(message: RemoteInnerMessage): PartJoinResult {
    if (message.t !== 'part') {
      if (this._id !== undefined) {
        this._reset();
        return { kind: 'error', reason: 'a message arrived in the middle of the parts of another' };
      }
      return { kind: 'message', message };
    }

    if (this._id === undefined) {
      if (message.index !== 0) {
        return { kind: 'error', reason: `a run of parts began with part ${message.index}` };
      }
      this._id = message.id;
      this._count = message.count;
    } else if (
      message.id !== this._id ||
      message.count !== this._count ||
      message.index !== this._slices.length
    ) {
      this._reset();
      return { kind: 'error', reason: 'a part out of place' };
    }

    const slice = base64Decode(message.data);
    this._bytes += slice.length;
    if (this._bytes > REMOTE_MAX_JOINED_BYTES) {
      this._reset();
      return { kind: 'error', reason: 'the parts add up to more than a receiver joins' };
    }
    this._slices.push(slice);
    if (this._slices.length < this._count) return { kind: 'pending' };

    const joined = concatBytes(...this._slices);
    this._reset();
    let text: string;
    try {
      text = strictUtf8.decode(joined);
    } catch {
      return { kind: 'error', reason: 'the joined parts are not UTF-8' };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: 'error', reason: 'the joined parts are not JSON' };
    }
    const parsed = parseRemoteInnerMessage(raw);
    if (!parsed.ok) return { kind: 'error', reason: `the joined message: ${parsed.reason}` };
    if (parsed.message.t === 'part') {
      return { kind: 'error', reason: 'a part inside the parts of a message' };
    }
    return { kind: 'message', message: parsed.message };
  }

  private _reset(): void {
    this._id = undefined;
    this._count = 0;
    this._slices = [];
    this._bytes = 0;
  }
}
