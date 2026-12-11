/**
 * The catch-up buffer — what a phone that joins late is missing.
 *
 * `get_messages` returns the session's **completed** messages. The message
 * that is being streamed right now is in neither of them: pi stores a
 * message in its state when it is *finalised*, and the wire's
 * `message_update` records are delta-only, so a phone that connects in the
 * middle of an answer cannot rebuild that answer from the transcript.
 *
 * So the host keeps the raw events of the turn that is running, and hands
 * them to a phone that asks for them (design doc §6.3).
 *
 * ## What the buffer holds, and what it drops
 *
 * The rule is one sentence: **the buffer holds exactly the events that
 * `get_messages` does not have yet.**
 *
 * pi's order inside a turn is:
 *
 * ```
 * message_start   (assistant)
 * message_update  …
 * message_end     (assistant)      ← the assistant message is in the state now
 * tool_execution_start
 * tool_execution_update
 * tool_execution_end
 * message_start   (toolResult)
 * message_end     (toolResult)     ← the tool's result is in the state now
 * turn_end
 * ```
 *
 * So:
 *
 * - The **assistant message's** events — its `message_start` and its
 *   `message_update`s — are dropped at that message's `message_end`, because
 *   the message is in the transcript from then on. The `message_start` has
 *   to be kept while the message streams: without it the phone has no
 *   assistant item to attach the deltas to.
 * - A **tool's** events are dropped at the `message_end` of the tool result
 *   that carries them, and at the latest at `turn_end`. A tool's output is
 *   part of the tool result message, so it is in the transcript from then on.
 *
 * Everything else pi emits (`turn_start`, `queue_update`, …) is not kept:
 * the phone learns the state it needs from the transcript and from the
 * catch-up's own header. `agent_start` and `agent_end` are not kept either,
 * but they say whether a run is going (below).
 *
 * ## The buffer is bounded, and the bound does not break the answer
 *
 * A turn that streams a long answer produces a long run of `message_update`
 * events. Two things keep the buffer small without costing the phone the
 * answer:
 *
 * - **The deltas are coalesced.** Two `text_delta` events for the same
 *   content block become one, with the text joined — the phone's transcript
 *   is the same, and the buffer holds one event instead of two.
 * - **A tool's update replaces the one before it.** pi's
 *   `tool_execution_update` carries the tool's output *so far* — a running
 *   command sends its whole tail every 100 ms — and the phone's store
 *   replaces the partial output rather than adding to it. So the buffer
 *   keeps the **last** update of each tool run, and a long command is one
 *   event, not a growing pile of copies of the same output.
 * - **The anchors are never dropped.** The `message_start` of the message
 *   being streamed and the `tool_execution_start` of every running tool are
 *   what the phone's deltas and updates hang on; a buffer without them would
 *   leave the phone with orphans. When the bound is reached, the oldest
 *   *other* events go first — a degraded answer rather than a broken one.
 *
 * ## Whether a run is going
 *
 * The phone's store learns that the agent is working from `agent_start`,
 * and the Stop button follows it. A phone that joins in the middle of a run
 * has never seen it: so while a run is going, the snapshot **begins** with
 * one, and the phone shows the run as running.
 *
 * See `docs/design/remote-control.md` §6.3.
 */

import { sizeOfJson, sizeOfStringBody } from '@sqowe/remote-protocol';
import { isPhoneUpdate } from '../shared/remote-allow-list';

/** One buffered event. */
interface BufferedEvent {
  /** The raw pi event. */
  event: Record<string, unknown>;
  /** The size of the event's JSON, in bytes. */
  bytes: number;
  /**
   * The tool run this event belongs to, when it is a tool event.
   *
   * A tool's events are dropped together, when the tool's result message
   * reaches the transcript.
   */
  toolCallId?: string;
  /**
   * The timestamp of the assistant message this event belongs to.
   *
   * The identity of the message: the transcript's assistant message and
   * the events of that same message carry the same timestamp, and that is
   * how the two are told apart (§6.3).
   */
  assistantTimestamp?: number;
}

/**
 * One event of the snapshot, with the message it belongs to.
 *
 * The snapshot is what a phone that joins late is given. Each event says
 * which message it belongs to, so that the events of a message the
 * transcript already holds can be left out (§6.3).
 */
export interface CatchupEvent {
  /** The raw pi event. */
  readonly event: Record<string, unknown>;
  /** The timestamp of the assistant message the event belongs to. */
  readonly assistantTimestamp?: number;
  /** The tool run the event belongs to. */
  readonly toolCallId?: string;
}

/**
 * The messages a transcript holds, by their identity.
 *
 * The transcript and the catch-up buffer describe the same messages from
 * time to time: a message that is in the transcript is not in the buffer
 * any more — unless the transcript was read before the buffer heard the
 * message's end, and then the message is in **both**, and a phone that
 * got both would show it twice (§6.3).
 *
 * The identity of a message is what its own events carry: the assistant
 * message by its timestamp, the tool run by its tool call id.
 */
export interface TranscriptIdentities {
  /** The timestamps of the assistant messages the transcript holds. */
  readonly assistantTimestamps: ReadonlySet<number>;
  /** The tool call ids whose result the transcript holds. */
  readonly toolCallIds: ReadonlySet<string>;
}

/**
 * The identities of the messages a transcript holds.
 *
 * The transcript is pi's own list of messages: an assistant message is
 * told apart by its timestamp, a tool's result by the tool call it
 * answers.
 */
export function transcriptIdentities(messages: readonly unknown[]): TranscriptIdentities {
  const assistantTimestamps = new Set<number>();
  const toolCallIds = new Set<string>();
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const record = message as Record<string, unknown>;
    const role = record['role'];
    if (role === 'assistant') {
      const timestamp = record['timestamp'];
      if (typeof timestamp === 'number') assistantTimestamps.add(timestamp);
      continue;
    }
    if (role === 'toolResult') {
      const toolCallId = record['toolCallId'];
      if (typeof toolCallId === 'string' && toolCallId !== '') toolCallIds.add(toolCallId);
    }
  }
  return { assistantTimestamps, toolCallIds };
}

/**
 * Whether the transcript already holds the message an event belongs to.
 *
 * Such an event is **not** given to the phone: the transcript's version
 * of the message is the complete one, and the phone would show the
 * message twice.
 */
export function isInTranscript(entry: CatchupEvent, identities: TranscriptIdentities): boolean {
  if (entry.toolCallId !== undefined) return identities.toolCallIds.has(entry.toolCallId);
  if (entry.assistantTimestamp !== undefined) {
    return identities.assistantTimestamps.has(entry.assistantTimestamp);
  }
  return false;
}

/** How many events the buffer keeps at most. */
export const CATCHUP_MAX_EVENTS = 20_000;

/** How many bytes the buffer's events take at most. */
export const CATCHUP_MAX_BYTES = 4 * 1024 * 1024;

/** How the catch-up buffer is set up. */
export interface CatchupBufferOptions {
  /** The most events the buffer keeps. */
  maxEvents?: number;
  /** The most bytes the buffer's events take. */
  maxBytes?: number;
}

/**
 * The events of the turn that is running.
 *
 * One per window: the buffer belongs to the host, and every phone that asks
 * for the catch-up is given the same snapshot.
 */
export class CatchupBuffer {
  private readonly _options: CatchupBufferOptions;

  constructor(options: CatchupBufferOptions = {}) {
    this._options = options;
  }

  /** The most events the buffer keeps. */
  private get _maxEvents(): number {
    return this._options.maxEvents ?? CATCHUP_MAX_EVENTS;
  }

  /** The most bytes the buffer's events take. */
  private get _maxBytes(): number {
    return this._options.maxBytes ?? CATCHUP_MAX_BYTES;
  }
  private readonly _events: BufferedEvent[] = [];
  private _bytes = 0;
  /** The assistant message being streamed — its events are the 'message' ones. */
  private _streaming = false;
  /**
   * The timestamp of the assistant message being streamed.
   *
   * The identity of the message: the transcript's assistant message and
   * the events of that same message carry the same timestamp, and that is
   * how the two are told apart (§6.3).
   */
  private _assistantTimestamp?: number;
  /**
   * Whether a run is going — between pi's `agent_start` and `agent_end`.
   *
   * Not an event the buffer keeps: the snapshot begins with an
   * `agent_start` while it is true.
   */
  private _running = false;

  /**
   * Feed one raw pi event.
   *
   * The buffer decides what to keep; it does not decide what a phone may
   * see — that is the allow-list's job.
   */
  public accept(event: Record<string, unknown>): void {
    const type = event['type'];
    switch (type) {
      case 'agent_start':
        this._running = true;
        return;

      case 'agent_end':
        // The run is over. Its messages are in the transcript; a tool that
        // never sent its result is over too.
        this._running = false;
        this._dropTools();
        this._dropMessages();
        this._streaming = false;
        return;

      case 'message_start': {
        // A new message begins: the previous one is over, one way or another.
        this._dropMessages();
        // Only the assistant's message is streamed into the transcript's
        // live part; a user or tool-result message carries no deltas.
        this._streaming = this._roleOf(event) === 'assistant';
        if (this._streaming) {
          this._assistantTimestamp = this._timestampOf(event);
          this._push(event);
        }
        return;
      }

      case 'message_update': {
        // A delta belongs to the message being streamed. One that arrives
        // without a message being streamed is a protocol fault, and is
        // dropped rather than attached to nothing.
        if (!this._streaming) return;
        // An update the phone is never given — a tool call's streamed
        // arguments, a whole file delta by delta — takes no room here: the
        // room is for the answer the phone will show (§6.3).
        const nested = event['assistantMessageEvent'];
        const kind = nested && typeof nested === 'object' ? (nested as Record<string, unknown>)['type'] : undefined;
        if (!isPhoneUpdate(kind)) return;
        this._pushDelta(event);
        return;
      }

      case 'message_end': {
        // The message that just ended is in the transcript now: its events
        // are not needed any more.
        this._dropMessages();
        this._streaming = false;
        // A tool's result is carried by the message that ends here, so the
        // tool's own events go with it.
        const toolCallId = this._toolCallIdOf(event);
        if (toolCallId !== undefined) this._dropTool(toolCallId);
        return;
      }

      case 'tool_execution_update': {
        const toolCallId = this._toolCallIdOf(event);
        if (toolCallId === undefined) return;
        // The update is the tool's output so far: it **replaces** the one
        // before it, as it does in the phone's store.
        this._dropWhere(
          (entry) => entry.toolCallId === toolCallId && entry.event['type'] === 'tool_execution_update',
        );
        this._push(event, toolCallId);
        return;
      }

      case 'tool_execution_start':
      case 'tool_execution_end': {
        const toolCallId = this._toolCallIdOf(event);
        if (toolCallId === undefined) return;
        if (type === 'tool_execution_end') {
          // The end carries the whole result: the last update is not needed.
          this._dropWhere(
            (entry) => entry.toolCallId === toolCallId && entry.event['type'] === 'tool_execution_update',
          );
        }
        this._push(event, toolCallId);
        return;
      }

      case 'turn_end': {
        // The turn is over: its messages and its tool results are all in the
        // transcript. Nothing of it is needed any more — not a tool's events,
        // and not a message whose end never came (an abort, an error).
        this._dropTools();
        this._dropMessages();
        this._streaming = false;
        return;
      }

      default:
        return;
    }
  }

  /**
   * The events a phone that joins now needs, in the order they arrived.
   *
   * The raw events — the phone's store knows them, and the truncation of
   * the tool output happens on the way out, not here. Each event says
   * which message it belongs to, so that the events of a message the
   * transcript already holds can be left out (§6.3).
   */
  public snapshot(): CatchupEvent[] {
    const events: CatchupEvent[] = this._events.map((entry) => ({
      event: entry.event,
      ...(entry.assistantTimestamp !== undefined
        ? { assistantTimestamp: entry.assistantTimestamp }
        : {}),
      ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
    }));
    // A run that is going begins the snapshot: the phone's store learns from
    // it that the agent is working, and shows the Stop button.
    if (this._running) events.unshift({ event: { type: 'agent_start' } });
    return events;
  }

  /** Whether a run is going — between pi's `agent_start` and `agent_end`. */
  public get running(): boolean {
    return this._running;
  }

  /** Whether the buffer holds anything. */
  public get empty(): boolean {
    return this._events.length === 0 && !this._running;
  }

  /**
   * The size of the events the buffer holds, in bytes.
   *
   * The bound is on this number, and it is the size of the events' JSON —
   * the strings inside them included (§6.3).
   */
  public get bytes(): number {
    return this._bytes;
  }

  /** Forget everything — the session was replaced, or the agent went away. */
  public clear(): void {
    this._events.length = 0;
    this._bytes = 0;
    this._streaming = false;
    this._assistantTimestamp = undefined;
    this._running = false;
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * Add a delta.
   *
   * Two deltas of the same kind for the same content block become one: the
   * phone's transcript is the same, and the buffer holds one event instead
   * of two. A stream of a thousand deltas is one event.
   */
  private _pushDelta(event: Record<string, unknown>): void {
    const kind = this._deltaKind(event);
    const last = this._events[this._events.length - 1];
    if (kind && last && last.toolCallId === undefined && this._deltaKind(last.event) === kind) {
      // The two deltas are joined into the last one.
      const merged = mergeDeltas(last.event, event);
      if (merged) {
        this._bytes -= last.bytes;
        last.event = merged.event;
        // The size grows by the delta that was joined — the merged event is
        // **not** measured again: a long stream would be quadratic.
        last.bytes += merged.added;
        this._bytes += last.bytes;
        this._trim();
        return;
      }
    }
    this._push(event);
  }

  private _push(raw: Record<string, unknown>, toolCallId?: string): void {
    // An anchor stays for as long as its message or its tool run, so it is
    // kept **small**: only what the phone needs to hang the rest on. A
    // `write`'s arguments or a message that arrives whole would otherwise
    // be an anchor the bound could never remove.
    const event = isAnchor(raw, toolCallId) ? slimAnchor(raw) : raw;
    const bytes = sizeOf(event);
    this._events.push({
      event,
      bytes,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      // An event that is not a tool's belongs to the assistant message
      // being streamed — and carries its identity (§6.3).
      ...(toolCallId === undefined && this._assistantTimestamp !== undefined
        ? { assistantTimestamp: this._assistantTimestamp }
        : {}),
    });
    this._bytes += bytes;
    this._trim();
  }

  /**
   * Keep the buffer inside its bounds.
   *
   * The anchor — the `message_start` of the message being streamed — is
   * never dropped: without it the phone's deltas have nothing to hang on.
   * The oldest other events go first; the current message's deltas only
   * after that, and the answer the phone gets is then shorter, not broken.
   */
  private _trim(): void {
    while (this._over()) {
      const victim = this._oldestDroppable();
      if (victim === undefined) {
        // Nothing is left but anchors, and they do not fit: the bound is a
        // bound, so the oldest anchors go too — the tool runs first, the
        // message last. The phone is then shown less of the turn that is
        // running, never more than the bound.
        const anchor = this._oldestAnchor();
        if (anchor === undefined) return;
        this._removeAt(anchor);
        continue;
      }
      this._removeAt(victim);
    }
  }

  /** Remove one event, and keep the count of bytes in step. */
  private _removeAt(index: number): void {
    const entry = this._events[index];
    if (!entry) return;
    this._events.splice(index, 1);
    this._bytes -= entry.bytes;
  }

  /** The oldest anchor — a tool run's start before the message's. */
  private _oldestAnchor(): number | undefined {
    for (let i = 0; i < this._events.length; i++) {
      if (this._events[i]?.toolCallId !== undefined) return i;
    }
    return this._events.length > 0 ? 0 : undefined;
  }

  private _over(): boolean {
    return this._events.length > this._maxEvents || this._bytes > this._maxBytes;
  }

  /** The oldest event that may be dropped. */
  private _oldestDroppable(): number | undefined {
    for (let i = 0; i < this._events.length; i++) {
      const entry = this._events[i];
      if (!entry) continue;
      // The anchors stay: the phone's deltas and updates hang on them.
      if (entry.toolCallId === undefined && entry.event['type'] === 'message_start') continue;
      if (entry.toolCallId !== undefined && entry.event['type'] === 'tool_execution_start') continue;
      return i;
    }
    return undefined;
  }

  /** Drop the events of the message being streamed. */
  private _dropMessages(): void {
    this._drop((entry) => entry.toolCallId === undefined);
    // The message is gone: so is its identity.
    this._assistantTimestamp = undefined;
  }

  /** Drop the events of every tool run. */
  private _dropTools(): void {
    this._drop((entry) => entry.toolCallId !== undefined);
  }

  /** Drop the events of one tool run. */
  private _dropTool(toolCallId: string): void {
    this._drop((entry) => entry.toolCallId === toolCallId);
  }

  private _drop(predicate: (entry: BufferedEvent) => boolean): void {
    this._dropWhere(predicate);
  }

  /** Drop the events that match, and keep the count of bytes in step. */
  private _dropWhere(predicate: (entry: BufferedEvent) => boolean): void {
    let kept = 0;
    for (const entry of this._events) {
      if (predicate(entry)) {
        this._bytes -= entry.bytes;
        continue;
      }
      this._events[kept++] = entry;
    }
    this._events.length = kept;
  }

  /** The role of the message an event carries. */
  private _roleOf(event: Record<string, unknown>): string | undefined {
    const message = event['message'];
    if (!message || typeof message !== 'object') return undefined;
    const role = (message as Record<string, unknown>)['role'];
    return typeof role === 'string' ? role : undefined;
  }

  /**
   * The timestamp of the message an event carries.
   *
   * pi gives every message the moment it was created, and the message
   * keeps it: the `message_start`, the deltas and the message in the
   * transcript all carry the same timestamp — and that is how the
   * transcript's message and the buffer's events are told apart (§6.3).
   */
  private _timestampOf(event: Record<string, unknown>): number | undefined {
    const message = event['message'];
    if (!message || typeof message !== 'object') return undefined;
    const timestamp = (message as Record<string, unknown>)['timestamp'];
    return typeof timestamp === 'number' ? timestamp : undefined;
  }

  /**
   * The tool run an event belongs to.
   *
   * A tool's own events carry the id at the top level; the message that
   * carries the tool's **result** carries it inside the message — pi's
   * `toolResult` message names the call it answers (§6.3).
   */
  private _toolCallIdOf(event: Record<string, unknown>): string | undefined {
    const direct = event['toolCallId'];
    if (typeof direct === 'string' && direct !== '') return direct;
    const message = event['message'];
    if (message && typeof message === 'object') {
      const nested = (message as Record<string, unknown>)['toolCallId'];
      if (typeof nested === 'string' && nested !== '') return nested;
    }
    return undefined;
  }

  /**
   * The kind of a delta — the pair that may be joined.
   *
   * Two `text_delta`s of the same content block may be joined; two of
   * different blocks, or of different kinds, may not.
   */
  private _deltaKind(event: Record<string, unknown>): string | undefined {
    if (event['type'] !== 'message_update') return undefined;
    const nested = event['assistantMessageEvent'];
    if (!nested || typeof nested !== 'object') return undefined;
    const record = nested as Record<string, unknown>;
    const type = record['type'];
    if (type !== 'text_delta' && type !== 'thinking_delta') return undefined;
    const index = record['contentIndex'];
    return `${type}:${typeof index === 'number' ? index : ''}`;
  }
}

/**
 * Join two deltas of the same kind into one.
 *
 * The joined event is a **new** object: the events the host has already
 * sent are not touched, so the live stream and the catch-up show the same
 * text without one changing the other.
 *
 * `added` is how much the event grew — the size of the joined text — so
 * that the buffer's accounting stays **incremental**: measuring the merged
 * event again would make a long stream quadratic.
 *
 * The size is counted in **bytes**, like everywhere else in the buffer:
 * the text's length in UTF-16 code units is not its length in UTF-8, and
 * a stream of Chinese or emoji is three or four times longer in bytes
 * than in characters. Joining two texts adds no quotes — the merged
 * event has one string where it had two — so only the text itself grows.
 *
 * The text's growth is counted the way the JSON counts it: the escaping
 * is part of the size, and a text that grows by a newline grows by more
 * than one byte.
 */
function mergeDeltas(
  first: Record<string, unknown>,
  second: Record<string, unknown>,
): { event: Record<string, unknown>; added: number } | undefined {
  const a = first['assistantMessageEvent'];
  const b = second['assistantMessageEvent'];
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return undefined;
  const firstRecord = a as Record<string, unknown>;
  const secondRecord = b as Record<string, unknown>;
  const firstDelta = firstRecord['delta'];
  const secondDelta = secondRecord['delta'];
  if (typeof firstDelta !== 'string' || typeof secondDelta !== 'string') return undefined;
  return {
    event: {
      ...first,
      assistantMessageEvent: { ...firstRecord, delta: firstDelta + secondDelta },
    },
    added: sizeOfStringBody(secondDelta),
  };
}

/**
 * The size of an event, in bytes.
 *
 * The real size of the event's JSON — the strings inside it included — so
 * that the buffer's bound is a bound on what the catch-up will carry and
 * not on the number of fields the event happens to have.
 *
 * The count is the shared one (§6.3): the same bytes the relay's cap and
 * the phones' queues are counted in.
 */
export function sizeOf(event: Record<string, unknown>): number {
  return sizeOfJson(event);
}

/** Whether an event is an anchor — the start of the message or of a tool run. */
function isAnchor(event: Record<string, unknown>, toolCallId: string | undefined): boolean {
  const type = event['type'];
  if (toolCallId !== undefined) return type === 'tool_execution_start';
  return type === 'message_start';
}

/**
 * Where a text may be cut without splitting a character: one unit earlier
 * when the cut would leave a high surrogate on its own.
 */
function wholeAt(text: string, limit: number): number {
  if (limit <= 0) return 0;
  if (limit >= text.length) return text.length;
  const code = text.charCodeAt(limit - 1);
  return code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
}

/** The longest string an anchor keeps of a field it does not need whole. */
const ANCHOR_FIELD_CHARS = 1_024;

/**
 * The anchor, with only what the phone needs to hang the rest on.
 *
 * A tool run's start keeps its id, its name and arguments cut to a short
 * summary — the card's title. The message's start keeps its role and its
 * timestamp; its content, which is empty while it streams, is left out.
 */
function slimAnchor(event: Record<string, unknown>): Record<string, unknown> {
  if (event['type'] === 'tool_execution_start') {
    const args = event['args'];
    const slim: Record<string, unknown> = {};
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        if (Object.keys(slim).length >= 16) break;
        if (typeof value === 'string') {
          slim[key] = value.length > ANCHOR_FIELD_CHARS ? value.slice(0, wholeAt(value, ANCHOR_FIELD_CHARS)) : value;
        } else if (value === null || typeof value !== 'object') {
          slim[key] = value;
        }
      }
    }
    return {
      type: 'tool_execution_start',
      toolCallId: event['toolCallId'],
      toolName: event['toolName'],
      args: slim,
    };
  }
  const message = event['message'];
  if (!message || typeof message !== 'object') return { type: event['type'] };
  const record = message as Record<string, unknown>;
  return {
    type: event['type'],
    message: {
      role: record['role'],
      ...(record['timestamp'] !== undefined ? { timestamp: record['timestamp'] } : {}),
      content: [],
    },
  };
}
