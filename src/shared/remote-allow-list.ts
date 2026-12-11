/**
 * What a phone may see, and what it may say.
 *
 * A paired phone is a **second window** onto the same session — but a
 * narrow one. It reads the conversation, sends prompts, stops the agent and
 * answers its questions; it does not open files on the computer, change the
 * model, start a new session or copy things to the computer's clipboard.
 *
 * The lists are the whole of that policy, and they live here — in
 * `src/shared/` — so that both ends use the same one: the host filters what
 * it fans out, and the phone filters what it accepts. One rule, two places
 * that cannot drift apart.
 *
 * **Everything that is not on a list is dropped, and logged.** A dropped
 * message is not an error: the phone is a narrow window by design, and the
 * lists are what make that narrowness enforceable rather than a matter of
 * trust.
 *
 * ## The phone's copy
 *
 * A message that may go to a phone does not go unchanged:
 *
 * - the **diff button** is never offered — the phone has no diff editor to
 *   open it in;
 * - a **tool's output** is cut to the cap, and the cut is said in the output
 *   itself. The full text stays in VS Code: the phone is a second window,
 *   not the only one.
 *
 * The cutting happens in **one** place — here — for the live stream, for
 * the catch-up's events and for the transcript alike, so that a phone cannot
 * get the megabytes of terminal output the live path keeps it from.
 *
 * See `docs/design/remote-control.md` §6.2 and §10.
 */

import type { HostMessage } from './messages';
import { MAX_EDITOR_ANSWER_CHARS, MAX_PROMPT_BYTES } from './limits';
import { sizeOfJson } from '@sqowe/remote-protocol';

/**
 * The host messages a phone may receive.
 *
 * `modelState` is display only — the phone shows the model name and nothing
 * else. `chatConfig` is sent with `showViewDiffButton: false`, because the
 * phone has no diff editor to open.
 */
export const REMOTE_HOST_TO_PHONE_TYPES: readonly string[] = [
  'piStatus',
  'agentStatus',
  'agentEvent',
  'promptAccepted',
  'promptRejected',
  'sessionReset',
  'sessionMessages',
  'uiDialog',
  'uiDialogCancel',
  'uiStatus',
  'uiWidget',
  'uiTitle',
  'modelState',
  'chatConfig',
];

/**
 * The messages the host accepts from a phone.
 *
 * `sendPrompt` is text only — the images of a prompt are rejected on the
 * phone's side (§14: images from the phone are out of scope for v1).
 */
export const REMOTE_PHONE_TO_HOST_TYPES: readonly string[] = [
  'ready',
  'sendPrompt',
  'abortTurn',
  'uiDialogAnswer',
];

/**
 * Whether the host may send this message type to a phone.
 *
 * The type is the message's own `type` field — the same discriminant the
 * webview's contract uses.
 */
export function isAllowedToPhone(type: string): boolean {
  return REMOTE_HOST_TO_PHONE_TYPES.includes(type);
}

/**
 * Whether the host accepts this message type from a phone.
 *
 * A message that is not on the list is dropped, whatever it says: an
 * unknown type is a message the host does not know, and a known type that is
 * not allowed is a message the phone has no business sending.
 */
export function isAllowedFromPhone(type: string): boolean {
  return REMOTE_PHONE_TO_HOST_TYPES.includes(type);
}

/**
 * The longest prompt a phone may send, in UTF-8 bytes.
 *
 * The same bound the panel's prompt is held to (`MAX_PROMPT_BYTES`): a phone
 * is a second window onto the session, not one with a larger allowance. A
 * prompt the host would refuse is refused here already — quietly, on the
 * phone's side of the link — rather than with a warning on the computer's
 * screen that nobody in front of the phone can see (§10).
 */
export const REMOTE_MAX_PROMPT_BYTES = MAX_PROMPT_BYTES;

/**
 * The longest answer to a question a phone may send, in characters — an
 * editor's text, the longest answer any card sends.
 *
 * The panel's answer is held to the same bound; every kind but `editor` is
 * held to a shorter one by the host, once it knows which question the answer
 * is for (`MAX_DIALOG_ANSWER_CHARS`, the DialogBroker).
 */
export const REMOTE_MAX_ANSWER_CHARS = MAX_EDITOR_ANSWER_CHARS;

/** The UTF-8 length of a text, without a copy of it. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/**
 * The phone's message, checked and reduced to what it may carry.
 *
 * The allow-list says **which** messages a phone may send; this says what
 * such a message may **contain**. A message from a phone is not trusted:
 * it travels over the relay, and the phone is the one side of the link
 * that is not the computer. So the payload is checked field by field and
 * a **fresh** object is built from it — the extra fields a phone may have
 * added are not passed on.
 *
 * `undefined` when the message is malformed: it is dropped, and the
 * caller says so.
 */
export function phoneMessage(
  type: string,
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> | undefined {
  switch (type) {
    case 'ready':
      return { type: 'ready' };

    case 'abortTurn':
      return { type: 'abortTurn' };

    case 'sendPrompt': {
      // A prompt from a phone is text only: the images are out of scope
      // for v1 (§14), and they are dropped rather than passed on.
      const text = payload['text'];
      if (typeof text !== 'string') return undefined;
      if (text.trim().length === 0) return undefined;
      if (utf8Length(text) > REMOTE_MAX_PROMPT_BYTES) return undefined;
      return { type: 'sendPrompt', text };
    }

    case 'uiDialogAnswer': {
      const id = payload['id'];
      if (typeof id !== 'string' || id === '') return undefined;
      if (id.length > 256) return undefined;
      // A cancelled answer carries no value; an answer carries one — text,
      // or Yes / No for a `confirm`. Which of them answers the question is
      // the host's call: only it knows the question (§7.5).
      if (payload['cancelled'] === true) return { type: 'uiDialogAnswer', id, cancelled: true };
      const confirmed = payload['confirmed'];
      if (typeof confirmed === 'boolean') {
        if (payload['value'] !== undefined) return undefined;
        return { type: 'uiDialogAnswer', id, confirmed };
      }
      const value = payload['value'];
      if (typeof value !== 'string') return undefined;
      if (value.length > REMOTE_MAX_ANSWER_CHARS) return undefined;
      return { type: 'uiDialogAnswer', id, value };
    }

    default:
      return undefined;
  }
}

/**
 * The default cap on a tool's output in the phone's copy.
 *
 * The cap is the phone's, and this module is where the phone's copy of a
 * tool's output is made — so the default belongs here (§6.2).
 */
export const REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT = 16_384;

/**
 * The largest transcript a phone is given, in bytes of its JSON.
 *
 * Every message is cut on its own first; a long session can still outgrow
 * what one inner message may carry (32 MiB, §6.2) — and a transcript that
 * does not fit is a catch-up that never completes. So the **oldest**
 * messages are left out until the rest fits, and the phone is told how many
 * (`REMOTE_TRANSCRIPT_CUT_ROLE`). The full transcript stays in VS Code.
 */
export const REMOTE_MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/**
 * The role of the note that stands in for the messages that were left out.
 *
 * Not one of pi's roles: the store ignores a role it does not know, and the
 * phone page (stage 4) shows it as "earlier messages are in VS Code".
 */
export const REMOTE_TRANSCRIPT_CUT_ROLE = 'remoteTranscriptCut';

/**
 * The pi events a phone is given.
 *
 * The phone runs the webview's own store, and these are the events that
 * store folds into the transcript. Anything else pi emits — an extension's
 * custom entry, a direct `bash` command's output, an extension's error — is
 * not part of the conversation the phone shows, and does not leave the
 * computer.
 */
export const REMOTE_PHONE_EVENT_TYPES: readonly string[] = [
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'queue_update',
];

/**
 * The kinds of `message_update` a phone is given.
 *
 * The store builds the assistant's text and thinking from these. A tool
 * call's streamed arguments (`toolcall_*`) are not shown by it — the tool's
 * card is built from `tool_execution_start` — and they carry a `write`'s
 * whole file, delta by delta.
 */
export const REMOTE_PHONE_UPDATE_KINDS: readonly string[] = [
  'text_start',
  'text_delta',
  'text_end',
  'thinking_start',
  'thinking_delta',
  'thinking_end',
  'done',
  'error',
];

/**
 * Whether a `message_update` of this kind is given to the phone.
 *
 * The one rule for the live stream and for the catch-up buffer alike: an
 * update the phone is never given must not take the buffer's room either.
 */
export function isPhoneUpdate(kind: unknown): boolean {
  return typeof kind === 'string' && REMOTE_PHONE_UPDATE_KINDS.includes(kind);
}

/**
 * The phone's copy of a host message.
 *
 * `undefined` when the message may not leave the computer at all — the
 * caller drops it.
 */
export function forPhone(message: HostMessage, toolOutputLimit: number): HostMessage | undefined {
  if (!isAllowedToPhone(message.type)) return undefined;
  switch (message.type) {
    case 'chatConfig':
      // The phone has no diff editor to open, so the button is never offered.
      return { ...message, showViewDiffButton: false };
    case 'sessionMessages': {
      // The transcript carries the tool results — the megabytes of terminal
      // output the phone must not get (§6.2).
      const messages = message.messages;
      if (!Array.isArray(messages)) return { ...message, messages: [] };
      return { ...message, messages: transcriptForPhone(messages, toolOutputLimit) };
    }
    case 'agentEvent': {
      // An event that comes through the host's own path is cut like every
      // other one: the cutting is in **one** place, so that a path cannot
      // become a way around it (§6.2).
      const event = message.event;
      if (!event || typeof event !== 'object') return undefined;
      const copy = eventForPhone(event as Record<string, unknown>, toolOutputLimit);
      return copy ? { ...message, event: copy } : undefined;
    }
    default:
      return message;
  }
}

/**
 * The phone's copy of a pi event — or `undefined` when the phone is not
 * given it at all.
 *
 * Every field the phone's store does not read is left out, and every
 * message the event carries is the phone's copy of that message
 * ({@link messageForPhone}). That is the whole of the cap: a tool's output
 * reaches pi's event stream in **seven** places — the tool's own events,
 * the tool result message's start and end, `turn_end.toolResults` and
 * `agent_end.messages` among them — and the cap is only a cap when every
 * one of them is cut.
 */
export function eventForPhone(
  event: Record<string, unknown>,
  toolOutputLimit: number,
): Record<string, unknown> | undefined {
  const type = event['type'];
  if (typeof type !== 'string' || !REMOTE_PHONE_EVENT_TYPES.includes(type)) return undefined;
  const limit = Math.max(0, toolOutputLimit);
  switch (type) {
    case 'message_start':
    case 'message_end':
      return { type, message: messageForPhone(event['message'], limit) };

    case 'message_update': {
      // The usage and the cumulative snapshots are not shown; a tool
      // call's streamed arguments are not shown either.
      const nested = event['assistantMessageEvent'];
      if (!isRecord(nested)) return undefined;
      const kind = nested['type'];
      if (typeof kind !== 'string' || !isPhoneUpdate(kind)) return undefined;
      const copy: Record<string, unknown> = { type: kind };
      for (const key of ['contentIndex', 'delta', 'content', 'thinking', 'reason'] as const) {
        if (nested[key] !== undefined) copy[key] = nested[key];
      }
      return { type, assistantMessageEvent: copy };
    }

    case 'tool_execution_start':
      return {
        type,
        toolCallId: event['toolCallId'],
        toolName: event['toolName'],
        // The arguments are shown as a one-line summary; a `write`'s file
        // content is not what the phone needs to see.
        args: boundedJson(event['args'], limit),
      };

    case 'tool_execution_update':
      return {
        type,
        toolCallId: event['toolCallId'],
        toolName: event['toolName'],
        partialResult: resultForPhone(event['partialResult'], limit),
      };

    case 'tool_execution_end':
      return {
        type,
        toolCallId: event['toolCallId'],
        toolName: event['toolName'],
        result: resultForPhone(event['result'], limit),
        isError: event['isError'],
        ...(event['durationMs'] !== undefined ? { durationMs: event['durationMs'] } : {}),
      };

    case 'turn_end':
      // The turn's message and its tool results are in the transcript, and
      // the phone has had them as their own events.
      return { type };

    case 'agent_end':
      // `messages` is every message of the run — the whole run's tool
      // output once more.
      return { type, ...(event['willRetry'] !== undefined ? { willRetry: event['willRetry'] } : {}) };

    case 'compaction_end': {
      const result = event['result'];
      const summary = isRecord(result) ? result['summary'] : undefined;
      return {
        type,
        reason: event['reason'],
        aborted: event['aborted'],
        willRetry: event['willRetry'],
        ...(typeof summary === 'string' ? { result: { summary: cutText(summary, limit) } } : {}),
        ...(typeof event['errorMessage'] === 'string'
          ? { errorMessage: cutText(event['errorMessage'], limit) }
          : {}),
      };
    }

    default:
      // The small events — a start, a retry, the queue — are bounded as a
      // whole rather than field by field.
      const bounded = boundedJson(event, limit);
      return isRecord(bounded) ? { ...bounded, type } : { type };
  }
}

/**
 * The phone's copy of one of pi's messages.
 *
 * - a **tool's output** is cut to the cap, and the cut is said in the text;
 * - an **image** is given without its data — the phone shows a prompt's
 *   text, and the image stays on the computer;
 * - a tool's **details** — an edit's diff and patch, a command's
 *   truncation record — are left out: the phone has no diff editor;
 * - a tool call's **arguments** are cut to the cap — a `write` carries the
 *   whole file;
 * - the provider's opaque **signatures** are left out;
 * - the assistant's own **text and thinking** are kept whole: they are the
 *   conversation the phone is for.
 *
 * A message of a kind this does not know is bounded as a whole.
 */
export function messageForPhone(message: unknown, toolOutputLimit: number): unknown {
  if (!isRecord(message)) return message;
  const limit = Math.max(0, toolOutputLimit);
  switch (message['role']) {
    case 'user': {
      const content = message['content'];
      return {
        role: 'user',
        content: typeof content === 'string' ? cutText(content, limit) : contentForPhone(content, limit),
        ...(message['timestamp'] !== undefined ? { timestamp: message['timestamp'] } : {}),
      };
    }

    case 'assistant': {
      // Only the fields the phone's store reads, or shows: the provider's
      // own records — the usage, the diagnostics, a deferred handle, the
      // response ids — stay on the computer.
      const copy: Record<string, unknown> = { role: 'assistant' };
      for (const key of ASSISTANT_SCALAR_FIELDS) {
        const value = message[key];
        if (typeof value === 'number' && Number.isFinite(value)) copy[key] = value;
        else if (typeof value === 'boolean') copy[key] = value;
        else if (typeof value === 'string') copy[key] = cutText(value, Math.min(limit, 256));
      }
      if (typeof message['errorMessage'] === 'string') {
        copy['errorMessage'] = cutText(message['errorMessage'], limit);
      }
      copy['content'] = assistantContentForPhone(message['content'], limit);
      return copy;
    }

    case 'toolResult':
      return {
        role: 'toolResult',
        toolCallId: message['toolCallId'],
        toolName: message['toolName'],
        content: contentForPhone(message['content'], limit),
        isError: message['isError'],
        ...(message['timestamp'] !== undefined ? { timestamp: message['timestamp'] } : {}),
      };

    case 'bashExecution':
      return {
        role: 'bashExecution',
        command: typeof message['command'] === 'string' ? cutText(message['command'], limit) : '',
        output: typeof message['output'] === 'string' ? cutText(message['output'], limit) : '',
        exitCode: message['exitCode'],
        cancelled: message['cancelled'],
        truncated: message['truncated'],
        ...(message['timestamp'] !== undefined ? { timestamp: message['timestamp'] } : {}),
      };

    default:
      return boundedJson(message, limit);
  }
}

/**
 * The phone's copy of a transcript.
 *
 * Every message is the phone's copy of it, and the whole is bounded
 * ({@link REMOTE_MAX_TRANSCRIPT_BYTES}): the oldest messages are left out
 * until the rest fits, and a note in their place says how many.
 */
export function transcriptForPhone(
  messages: readonly unknown[],
  toolOutputLimit: number,
  maxBytes: number = REMOTE_MAX_TRANSCRIPT_BYTES,
): unknown[] {
  const copies = messages.map((message) => messageForPhone(message, toolOutputLimit));
  let total = 2;
  const sizes = copies.map((copy) => {
    const size = sizeOfJson(copy) + 1;
    total += size;
    return size;
  });
  if (total <= maxBytes) return copies;
  let start = 0;
  while (start < copies.length && total > maxBytes) {
    total -= sizes[start] ?? 0;
    start += 1;
  }
  const kept = copies.slice(start);
  const first = kept[0];
  const timestamp = isRecord(first) && typeof first['timestamp'] === 'number' ? first['timestamp'] : 0;
  return [{ role: REMOTE_TRANSCRIPT_CUT_ROLE, omitted: start, timestamp }, ...kept];
}

/** The phone's copy of a tool's result — the output cut, the details left out. */
function resultForPhone(result: unknown, limit: number): unknown {
  if (isRecord(result)) return { content: contentForPhone(result['content'], limit) };
  // A result of another shape is not one pi sends — but the cap must hold
  // whatever arrives: a text is cut, anything else is bounded.
  if (typeof result === 'string') return cutText(result, limit);
  if (result === undefined) return undefined;
  return boundedJson(result, limit);
}

/**
 * The most content blocks the phone's copy of one message keeps.
 *
 * The cap on the text is not a cap on the blocks: ten thousand empty blocks
 * carry no text and a megabyte of JSON. A message pi writes has a handful.
 */
export const REMOTE_MAX_PHONE_BLOCKS = 64;

/**
 * The phone's copy of a list of content blocks: the text cut to the cap,
 * the images without their data, and nothing else.
 *
 * The normalisation is **total**: a block the phone's store does not show —
 * a kind this module does not know — is left out rather than passed on as
 * it came, and the list itself is bounded.
 */
function contentForPhone(content: unknown, limit: number): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: cutText(content, limit) }];
  if (!Array.isArray(content)) return [];
  const blocks: unknown[] = [];
  let dropped = 0;
  for (const block of content) {
    const copy = blockForPhone(block);
    if (copy === undefined) continue;
    if (blocks.length >= REMOTE_MAX_PHONE_BLOCKS) {
      dropped += 1;
      continue;
    }
    blocks.push(copy);
  }
  const cut = cutContent(blocks, limit);
  if (dropped === 0) return cut;
  return [...cut, { type: 'text', text: `… ${dropped} more parts of this result are in VS Code.` }];
}

/** One content block, as the phone is given it — or none. */
function blockForPhone(block: unknown): unknown {
  if (!isRecord(block)) return undefined;
  switch (block['type']) {
    case 'text':
      return { type: 'text', text: typeof block['text'] === 'string' ? block['text'] : '' };
    case 'image':
      // The image stays on the computer: the phone is told there was one.
      return { type: 'image', mimeType: shortString(block['mimeType']) };
    default:
      return undefined;
  }
}

/** A short string field — a MIME type, say — or none. */
function shortString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 ? value : undefined;
}

/**
 * The assistant's content blocks: the text and the thinking whole, without
 * the provider's signatures; a tool call's arguments cut to the cap.
 */
function assistantContentForPhone(content: unknown, limit: number): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  // The assistant's own text is the conversation and is kept whole; the
  // number of blocks is bounded all the same — a message pi writes has a
  // handful, and a list of empty ones is no conversation.
  const blocks: unknown[] = [];
  let dropped = 0;
  for (const block of content) {
    const copy = assistantBlockForPhone(block, limit);
    if (copy === undefined) continue;
    if (blocks.length >= REMOTE_MAX_PHONE_BLOCKS) {
      dropped += 1;
      continue;
    }
    blocks.push(copy);
  }
  if (dropped > 0) {
    blocks.push({ type: 'text', text: `… ${dropped} more parts of this message are in VS Code.` });
  }
  return blocks;
}

/**
 * One of the assistant's blocks, as the phone is given it — or none.
 *
 * A block of a kind the phone's store does not show is left out, and a
 * block whose text is not a text is not passed on as it came.
 */
function assistantBlockForPhone(block: unknown, limit: number): unknown {
  if (!isRecord(block)) return undefined;
  switch (block['type']) {
    case 'text':
      return typeof block['text'] === 'string' ? { type: 'text', text: block['text'] } : undefined;
    case 'thinking':
      return typeof block['thinking'] === 'string'
        ? {
            type: 'thinking',
            thinking: block['thinking'],
            ...(block['redacted'] === true ? { redacted: true } : {}),
          }
        : undefined;
    case 'toolCall':
      return {
        type: 'toolCall',
        id: shortString(block['id']),
        name: shortString(block['name']),
        arguments: boundedJson(block['arguments'], limit),
      };
    case 'image':
      return { type: 'image', mimeType: shortString(block['mimeType']) };
    default:
      return undefined;
  }
}

/**
 * The fields of an assistant message the phone is given, besides its role,
 * its content and its error.
 *
 * Numbers, booleans and short strings only: the store reads the timestamp,
 * and the phone page may show the model and why the answer stopped.
 */
const ASSISTANT_SCALAR_FIELDS: readonly string[] = [
  'timestamp',
  'stopReason',
  'model',
  'provider',
  'durationMs',
];

/** The note a cut leaves in the text. */
function cutNote(omitted: number): string {
  return `… cut here — ${omitted} more characters in this result. The full output is in VS Code.`;
}

/** One text, cut to the cap, the cut said in it. */
function cutText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const kept = text.slice(0, wholeCharacters(text, limit));
  return `${kept}\n\n${cutNote(text.length - kept.length)}`;
}

/**
 * Any JSON value, bounded as a whole.
 *
 * For what has no shape of its own here — a tool call's arguments, a small
 * event, a message of a kind this module does not know. The bound is on
 * what the value **costs in its JSON**: every string, every key, every
 * number and every bracket and comma is charged to one budget, and nothing
 * more is emitted once it is spent. A string that does not fit is cut, and
 * the first cut says so; a key that does not fit ends its object. Depth and
 * the number of values are bounded too: a bound that a deep enough value, or
 * a long enough list of empty ones, could get around would be no bound.
 *
 * The result's JSON is at most `limit` plus the cost of one note
 * ({@link BOUNDED_JSON_SLACK}).
 */
export function boundedJson(value: unknown, limit: number): unknown {
  const state: BoundState = { budget: Math.max(0, limit), nodes: 0, noted: false };
  const result = bound(value, state, 0);
  return result === OMIT ? null : result;
}

/** What a bounded value's JSON may exceed its limit by — the cut's note. */
export const BOUNDED_JSON_SLACK = 160;

/** The deepest a bounded value may be. */
const MAX_BOUNDED_DEPTH = 32;

/** The most values a bounded value may hold. */
const MAX_BOUNDED_NODES = 4_096;

/** A value that did not fit, and is left out. */
const OMIT = Symbol('omit');

interface BoundState {
  /** What is left of the budget, in characters of JSON. */
  budget: number;
  /** How many values have been emitted. */
  nodes: number;
  /** Whether the cut has been said. */
  noted: boolean;
}

/**
 * What one UTF-16 code unit costs in the JSON, in characters.
 *
 * A quote or a backslash is escaped with a backslash; a control character
 * and a surrogate on its own are written as `\\uXXXX`. Every other unit is
 * itself. (`\\n` and its kind take two, not six: six is the generous count.)
 */
function unitCost(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) return 6;
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = text.charCodeAt(index + 1);
    return next >= 0xdc00 && next <= 0xdfff ? 1 : 6;
  }
  if (code >= 0xdc00 && code <= 0xdfff) {
    const previous = index > 0 ? text.charCodeAt(index - 1) : 0;
    return previous >= 0xd800 && previous <= 0xdbff ? 1 : 6;
  }
  return 1;
}

/** What a text costs in the JSON, without its quotes, in characters. */
function jsonCost(text: string): number {
  let cost = 0;
  for (let i = 0; i < text.length; i++) cost += unitCost(text, i);
  return cost;
}

/**
 * How many code units of a text fit into `room` characters of JSON.
 *
 * The cut does not split a character: a pair of surrogates is kept whole or
 * not at all.
 */
function fittingPrefix(text: string, room: number): number {
  let cost = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const pair =
      code >= 0xd800 && code <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
    let step = 0;
    for (let k = 0; k < pair; k++) step += unitCost(text, i + k);
    if (cost + step > room) break;
    cost += step;
    i += pair;
  }
  return i;
}

/** Charge a cost to the budget; false when it does not fit. */
function charge(state: BoundState, cost: number): boolean {
  if (cost > state.budget) return false;
  state.budget -= cost;
  return true;
}

function bound(value: unknown, state: BoundState, depth: number): unknown {
  if (state.nodes >= MAX_BOUNDED_NODES) return OMIT;
  state.nodes += 1;

  if (typeof value === 'string') {
    // The text is charged what it costs **in the JSON** — a newline is two
    // characters there, a control character six — and the quotes with it.
    if (charge(state, jsonCost(value) + 2)) return value;
    const room = Math.max(0, state.budget - 2);
    state.budget = 0;
    const keep = fittingPrefix(value, room);
    if (state.noted) return keep > 0 ? value.slice(0, keep) : OMIT;
    // The note is the slack the bound allows for.
    state.noted = true;
    return `${value.slice(0, keep)}${keep > 0 ? '\n\n' : ''}${cutNote(value.length - keep)}`;
  }

  if (value === null || typeof value === 'boolean') {
    return charge(state, 5) ? value : OMIT;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return charge(state, 4) ? null : OMIT;
    return charge(state, String(value).length) ? value : OMIT;
  }
  if (typeof value !== 'object') return OMIT;

  // Too deep: the value is written as `null`, and charged as such.
  if (depth >= MAX_BOUNDED_DEPTH) return charge(state, 4) ? null : OMIT;
  // Brackets.
  if (!charge(state, 2)) return OMIT;

  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      // The comma.
      if (items.length > 0 && !charge(state, 1)) break;
      const bounded = bound(item, state, depth + 1);
      if (bounded === OMIT) break;
      items.push(bounded);
    }
    return items;
  }

  const copy: Record<string, unknown> = {};
  let first = true;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    // The comma, the key's quotes and the colon. A key that does not fit
    // ends the object: a key is not cut, it would name another field.
    if (!charge(state, (first ? 0 : 1) + jsonCost(key) + 3)) break;
    const bounded = bound(item, state, depth + 1);
    if (bounded === OMIT) break;
    copy[key] = bounded;
    first = false;
  }
  return copy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The phone's copy of a tool result's content blocks.
 *
 * The limit is the **result's**, not the block's: a tool's output is
 * split over several blocks, and a budget per block would let a result
 * of ten blocks carry ten times the limit to the phone. So one budget is
 * shared by the blocks of the result, in order.
 *
 * The cut is said **once**: the block that is cut carries the note, and
 * the blocks that the budget did not reach are dropped. A result of ten
 * thousand small blocks would otherwise carry ten thousand notes — more
 * than the output it stands for.
 *
 * The full text stays in VS Code, and the phone needs no rule of its own
 * to know that it is showing less than there is.
 */
export function cutContent(content: readonly unknown[], limit: number): unknown[] {
  // What each block may keep: the budget is spent in order, and a block
  // that does not fit takes what is left of it.
  const keeps: number[] = [];
  let budget = Math.max(0, limit);
  let omitted = 0;
  for (const block of content) {
    const text = textOf(block);
    if (text === undefined) {
      keeps.push(-1);
      continue;
    }
    const keep = Math.min(text.length, budget);
    keeps.push(keep);
    budget -= keep;
    omitted += text.length - keep;
  }
  if (omitted === 0) return content as unknown[];
  const note = cutNote(omitted);
  const blocks: unknown[] = [];
  let noted = false;
  content.forEach((block, index) => {
    const text = textOf(block);
    // A block without text — an image, say — is not the tool's output, and
    // it is not cut.
    if (text === undefined) {
      blocks.push(block);
      return;
    }
    const keep = keeps[index] ?? 0;
    if (keep === text.length) {
      // The block fits whole.
      blocks.push(block);
      return;
    }
    if (keep > 0) {
      // The block is cut: it carries the note. The cut does not fall
      // between the two halves of a character: a lone surrogate is not a
      // character, and the phone would show a broken one.
      const cut = text.slice(0, wholeCharacters(text, keep));
      blocks.push({
        ...(block as Record<string, unknown>),
        text: `${cut}\n\n${note}`,
      });
      noted = true;
      return;
    }
    // The budget is spent: the block is dropped. The note is said once —
    // on the block that was cut, or, when nothing was kept at all, in
    // place of the first block that was left out.
    if (!noted) {
      blocks.push({ ...(block as Record<string, unknown>), text: note });
      noted = true;
    }
  });
  return blocks;
}

/**
 * The number of characters that may be kept, without splitting one.
 *
 * A character outside the basic plane is two UTF-16 code units, and a cut
 * between the two would leave a surrogate on its own: the phone would
 * show a broken character at the edge of the cut.
 */
function wholeCharacters(text: string, limit: number): number {
  if (limit <= 0) return 0;
  if (limit >= text.length) return text.length;
  const code = text.charCodeAt(limit - 1);
  // A high surrogate at the edge: the character it belongs to is not
  // whole, so one character less is kept.
  if (code >= 0xd800 && code <= 0xdbff) return limit - 1;
  return limit;
}

/**
 * The text of a content block, when it has one.
 *
 * A block without text — an image, say — is not the tool's output and
 * is not cut.
 */
function textOf(block: unknown): string | undefined {
  if (!block || typeof block !== 'object') return undefined;
  const text = (block as Record<string, unknown>)['text'];
  return typeof text === 'string' ? text : undefined;
}
