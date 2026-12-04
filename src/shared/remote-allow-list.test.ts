/**
 * Tests for the allow-list — what a phone may see, and what it may say.
 *
 * The list is the whole of the phone's narrowness (§6.2, §10): everything
 * that is not on it is dropped, whatever it says.
 */

import { describe, expect, it } from 'vitest';
import {
  BOUNDED_JSON_SLACK,
  boundedJson,
  cutContent,
  eventForPhone,
  forPhone,
  isAllowedFromPhone,
  isAllowedToPhone,
  messageForPhone,
  phoneMessage,
  REMOTE_HOST_TO_PHONE_TYPES,
  REMOTE_MAX_ANSWER_CHARS,
  REMOTE_PHONE_TO_HOST_TYPES,
  REMOTE_TRANSCRIPT_CUT_ROLE,
  transcriptForPhone,
} from './remote-allow-list';
import { MAX_PROMPT_BYTES } from './limits';
import type { HostMessage } from './messages';

describe('the allow-list', () => {
  it('lets the phone see the conversation', () => {
    for (const type of [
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
    ]) {
      expect(isAllowedToPhone(type), type).toBe(true);
    }
  });

  it('keeps every message that acts on the computer away from the phone', () => {
    for (const type of [
      'openFile',
      'openFolder',
      'openDiff',
      'openExternal',
      'copyToClipboard',
      'newSession',
      'requestCommands',
      'diag',
      // Not in the design's list either: the phone is a narrow window, and
      // these are the webview's own business.
      'commandsList',
      'instructionFiles',
      'claudeMemory',
      'codexMemory',
      'sessionStatsSettled',
      'diffError',
      'uiSetEditorText',
    ]) {
      expect(isAllowedToPhone(type), type).toBe(false);
    }
  });

  it('lets the phone say only what a phone may say', () => {
    for (const type of ['ready', 'sendPrompt', 'abortTurn', 'uiDialogAnswer']) {
      expect(isAllowedFromPhone(type), type).toBe(true);
    }
    for (const type of [
      'openFile',
      'openFolder',
      'openDiff',
      'openExternal',
      'copyToClipboard',
      'newSession',
      'requestCommands',
      'diag',
      'agentEvent',
    ]) {
      expect(isAllowedFromPhone(type), type).toBe(false);
    }
  });

  it('refuses an unknown type in both directions', () => {
    expect(isAllowedToPhone('somethingElse')).toBe(false);
    expect(isAllowedFromPhone('somethingElse')).toBe(false);
    expect(isAllowedToPhone('')).toBe(false);
    expect(isAllowedFromPhone('')).toBe(false);
  });

  it('has no duplicates in either list', () => {
    expect(new Set(REMOTE_HOST_TO_PHONE_TYPES).size).toBe(REMOTE_HOST_TO_PHONE_TYPES.length);
    expect(new Set(REMOTE_PHONE_TO_HOST_TYPES).size).toBe(REMOTE_PHONE_TO_HOST_TYPES.length);
  });

  it('shares one budget over the blocks of a tool result', () => {
    // The limit is the **result's**, not the block's: two blocks of eighty
    // characters are not two budgets of a hundred.
    const cut = cutContent(
      [
        { type: 'text', text: 'y'.repeat(80) },
        { type: 'text', text: 'z'.repeat(80) },
      ],
      100,
    );
    const first = cut[0] as { text: string };
    const second = cut[1] as { text: string };
    // The first block fits whole; the second takes what is left.
    expect(first.text).toBe('y'.repeat(80));
    expect(second.text.startsWith('z'.repeat(20))).toBe(true);
    expect(second.text).toContain('60 more characters');
  });

  it('bounds a result of many small blocks', () => {
    // Fifty blocks of ten characters are five hundred characters: only a
    // hundred of them fit in the budget.
    const many = Array.from({ length: 50 }, () => ({ type: 'text', text: 'x'.repeat(10) }));
    const cut = cutContent(many, 100);
    const kept = cut.filter((block) => !(block as { text: string }).text.includes('cut here'));
    expect(kept.length).toBe(10);
    expect((cut[10] as { text: string }).text).toContain('cut here');
  });

  it('says the cut once, and says how much was left out', () => {
    const cut = cutContent(
      [
        { type: 'text', text: 'y'.repeat(200) },
        { type: 'text', text: 'z'.repeat(200) },
      ],
      100,
    );
    // The note is said once — on the block that was cut — and the blocks
    // the budget did not reach are dropped.
    expect(cut.length).toBe(1);
    expect((cut[0] as { text: string }).text).toContain('300 more characters');
  });

  it('bounds the payload of a result of many small blocks', () => {
    // Ten thousand blocks of one character: the payload must not grow with
    // the number of blocks — a note per block would be bigger than the
    // output it stands for.
    const few = Array.from({ length: 200 }, () => ({ type: 'text', text: 'x' }));
    const many = Array.from({ length: 10_000 }, () => ({ type: 'text', text: 'x' }));
    const cut = cutContent(many, 100);
    // The payload does not grow with the number of blocks: the blocks the
    // budget did not reach are dropped, and the note is said once.
    const small = JSON.stringify(cutContent(few, 100)).length;
    expect(JSON.stringify(cut).length).toBeLessThan(small + 10);
    // The blocks that fit are kept, and the note is said once.
    expect(cut.filter((b) => !(b as { text: string }).text.includes('cut here')).length).toBe(100);
  });

  it('does not split a character at the edge of the cut', () => {
    // An emoji outside the basic plane is two code units: a cut between
    // them would leave a surrogate on its own, and the phone would show a
    // broken character.
    const emoji = '🚀'.repeat(10);
    const cut = cutContent([{ type: 'text', text: emoji }], 5);
    const text = (cut[0] as { text: string }).text;
    const kept = text.split('\n\n')[0] ?? '';
    expect(kept.length).toBe(4);
    // Nothing in the text is a lone surrogate.
    for (let i = 0; i < kept.length; i++) {
      const code = kept.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        // A high surrogate must be followed by a low one.
        const next = kept.charCodeAt(i + 1);
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        i += 1;
      }
    }
  });

  it('leaves a result that fits alone', () => {
    const content = [{ type: 'text', text: 'ok' }];
    expect(cutContent(content, 100)).toBe(content);
  });

  it('cuts the output of a tool that is still running', () => {
    // A tool that prints a megabyte while it runs must not be able to
    // send it to the phone in pieces (§6.2).
    const event = {
      type: 'tool_execution_update',
      partialResult: { content: [{ type: 'text', text: 'y'.repeat(500) }] },
    };
    const cut = eventForPhone(event, 100)!;
    const partial = cut['partialResult'] as { content: Array<{ text: string }> };
    expect(partial.content[0]?.text.length).toBeLessThan(500);
    expect(partial.content[0]?.text).toContain('cut here');
    // The other fields of the event are left alone.
    expect(cut['type']).toBe('tool_execution_update');
  });

  it('cuts the tool output of an event that comes through the host\'s path', () => {
    // The cutting is in **one** place: a path that goes around it would
    // be a way around the limit (§6.2).
    const cut = forPhone(
      {
        type: 'agentEvent',
        event: {
          type: 'tool_execution_end',
          result: { content: [{ type: 'text', text: 'y'.repeat(500) }] },
        },
      },
      100,
    );
    const event = (cut as unknown as { event: { result: { content: Array<{ text: string }> } } })
      .event;
    expect(event.result.content[0]?.text.length).toBeLessThan(500);
    expect(event.result.content[0]?.text).toContain('cut here');
  });

  it('checks the message a phone sends', () => {
    expect(phoneMessage('ready', { type: 'ready' })).toEqual({ type: 'ready' });
    expect(phoneMessage('abortTurn', { type: 'abortTurn' })).toEqual({ type: 'abortTurn' });
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: 'hi' })).toEqual({
      type: 'sendPrompt',
      text: 'hi',
    });
    // The images of a prompt are dropped: a prompt from a phone is text
    // only (§14).
    expect(
      phoneMessage('sendPrompt', { type: 'sendPrompt', text: 'hi', images: [{ data: 'x' }] }),
    ).toEqual({ type: 'sendPrompt', text: 'hi' });
    // A malformed message is dropped.
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: 42 })).toBeUndefined();
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt' })).toBeUndefined();
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: '' })).toBeUndefined();
    expect(phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: '' })).toBeUndefined();
    expect(phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q1' })).toBeUndefined();
    expect(phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q1', cancelled: true })).toEqual(
      { type: 'uiDialogAnswer', id: 'q1', cancelled: true },
    );
    expect(phoneMessage('somethingElse', { type: 'somethingElse' })).toBeUndefined();
  });

  it('bounds the prompt a phone may send by the panel\'s own bound', () => {
    // The same bound as the panel's prompt, in UTF-8 bytes: a prompt the
    // host would refuse is refused on the phone's side already (§10).
    const fits = 'x'.repeat(MAX_PROMPT_BYTES);
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: fits })).toBeDefined();
    const long = 'x'.repeat(MAX_PROMPT_BYTES + 1);
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: long })).toBeUndefined();
    // Counted in bytes, not in characters: a Cyrillic letter is two.
    const cyrillic = 'ж'.repeat(MAX_PROMPT_BYTES / 2 + 1);
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: cyrillic })).toBeUndefined();
    // A prompt of nothing but blanks is no prompt.
    expect(phoneMessage('sendPrompt', { type: 'sendPrompt', text: '   ' })).toBeUndefined();
  });

  it('passes a Yes or No on as nothing but that', () => {
    expect(
      phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q', confirmed: false, extra: 1 }),
    ).toEqual({ type: 'uiDialogAnswer', id: 'q', confirmed: false });
    // Yes or No, or text — never both: the host could not tell which counts.
    expect(
      phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q', confirmed: true, value: 'Yes' }),
    ).toBeUndefined();
    expect(
      phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q', confirmed: 'yes' }),
    ).toBeUndefined();
  });

  it('bounds an answer by the panel\'s own bound', () => {
    const fits = 'x'.repeat(REMOTE_MAX_ANSWER_CHARS);
    expect(phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q', value: fits })).toBeDefined();
    const long = 'x'.repeat(REMOTE_MAX_ANSWER_CHARS + 1);
    expect(phoneMessage('uiDialogAnswer', { type: 'uiDialogAnswer', id: 'q', value: long })).toBeUndefined();
  });
});

// ─── The cap, in every place a tool's output travels ─────────────────────────

const BIG = 'y'.repeat(200_000);
const LIMIT = 16_384;

/** The longest string anywhere in a value. */
function longest(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) return value.reduce<number>((max, item) => Math.max(max, longest(item)), 0);
  if (value && typeof value === 'object') {
    return Object.values(value).reduce<number>((max, item) => Math.max(max, longest(item)), 0);
  }
  return 0;
}

/** The note a cut leaves is short: a cut string is the limit and a little. */
const CUT_SLACK = 200;

const TOOL_RESULT = {
  role: 'toolResult',
  toolCallId: 'call-1',
  toolName: 'bash',
  content: [{ type: 'text', text: BIG }],
  details: { truncation: { truncated: true }, fullOutputPath: '/tmp/out' },
  isError: false,
  timestamp: 3,
};

describe('the phone\'s copy — the cap holds everywhere', () => {
  it('cuts the tool result message when it starts and when it ends', () => {
    for (const type of ['message_start', 'message_end']) {
      const copy = eventForPhone({ type, message: TOOL_RESULT }, LIMIT);
      expect(longest(copy), type).toBeLessThan(LIMIT + CUT_SLACK);
      const message = copy?.['message'] as { content: Array<{ text: string }>; details?: unknown };
      expect(message.content[0]?.text).toContain('cut here');
      // The details are the computer's: the phone has no diff editor.
      expect(message.details).toBeUndefined();
    }
  });

  it('gives the phone the end of a turn and of a run without their messages', () => {
    // `turn_end.toolResults` and `agent_end.messages` carry the whole
    // output once more — the phone has had it as its own events.
    const turnEnd = eventForPhone(
      { type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [TOOL_RESULT] },
      LIMIT,
    );
    expect(turnEnd).toEqual({ type: 'turn_end' });
    const agentEnd = eventForPhone({ type: 'agent_end', messages: [TOOL_RESULT], willRetry: false }, LIMIT);
    expect(agentEnd).toEqual({ type: 'agent_end', willRetry: false });
  });

  it('leaves an edit\'s diff and patch on the computer', () => {
    const copy = eventForPhone(
      {
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'edit',
        result: { content: [{ type: 'text', text: 'ok' }], details: { diff: BIG, patch: BIG } },
        isError: false,
      },
      LIMIT,
    );
    expect(longest(copy)).toBeLessThan(LIMIT);
    expect((copy?.['result'] as { details?: unknown }).details).toBeUndefined();
  });

  it('cuts a tool call\'s arguments — a write carries the whole file', () => {
    const start = eventForPhone(
      { type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'write', args: { path: 'a.ts', content: BIG } },
      LIMIT,
    );
    expect(longest(start)).toBeLessThan(LIMIT + CUT_SLACK);
    const args = start?.['args'] as { path: string; content: string };
    // The path comes first, and it is whole: it is the card's summary.
    expect(args.path).toBe('a.ts');
  });

  it('gives the phone the text and the thinking, not a tool call\'s streamed arguments', () => {
    const usage = { input: 1, output: 1 };
    const text = eventForPhone(
      { type: 'message_update', usage, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' } },
      LIMIT,
    );
    expect(text).toEqual({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' },
    });
    const toolcall = eventForPhone(
      { type: 'message_update', usage, assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: BIG } },
      LIMIT,
    );
    expect(toolcall).toBeUndefined();
  });

  it('does not give the phone what is not part of the conversation', () => {
    for (const type of ['entry_appended', 'bash_execution_update', 'extension_error', 'session_info_changed']) {
      expect(eventForPhone({ type, delta: BIG }, LIMIT), type).toBeUndefined();
    }
    expect(forPhone({ type: 'agentEvent', event: { type: 'entry_appended' } }, LIMIT)).toBeUndefined();
  });

  it('cuts every message of a transcript', () => {
    const msg = {
      type: 'sessionMessages',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', data: BIG, mimeType: 'image/png' }], timestamp: 1 },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Sure.', textSignature: BIG },
            { type: 'thinking', thinking: 'hm', thinkingSignature: BIG },
            { type: 'toolCall', id: 'call-1', name: 'write', arguments: { path: 'a.ts', content: BIG } },
          ],
          timestamp: 2,
        },
        TOOL_RESULT,
        { role: 'bashExecution', command: 'cat big', output: BIG, exitCode: 0, cancelled: false, truncated: false, timestamp: 4 },
      ],
    } as unknown as HostMessage;
    const copy = forPhone(msg, LIMIT) as unknown as { messages: Array<Record<string, unknown>> };
    expect(longest(copy)).toBeLessThan(LIMIT + CUT_SLACK);
    // The image is said, not carried.
    const image = (copy.messages[0]?.['content'] as Array<Record<string, unknown>>)[1];
    expect(image).toEqual({ type: 'image', mimeType: 'image/png' });
    // The assistant's text is whole, its signatures are gone.
    const blocks = copy.messages[1]?.['content'] as Array<Record<string, unknown>>;
    expect(blocks[0]).toEqual({ type: 'text', text: 'Sure.' });
    expect(blocks[1]).toEqual({ type: 'thinking', thinking: 'hm' });
    expect((blocks[2]?.['arguments'] as { path: string }).path).toBe('a.ts');
    // The command's output is cut like a tool's.
    expect(copy.messages[3]?.['output']).toContain('cut here');
  });

  it('keeps the assistant\'s own text whole', () => {
    const answer = 'z'.repeat(100_000);
    const copy = messageForPhone({ role: 'assistant', content: [{ type: 'text', text: answer }], timestamp: 1 }, LIMIT) as {
      content: Array<{ text: string }>;
    };
    expect(copy.content[0]?.text).toBe(answer);
  });

  it('bounds a transcript as a whole: the oldest messages are left out, and said', () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({
      role: 'assistant',
      content: [{ type: 'text', text: `${i}`.repeat(1_000) }],
      timestamp: i,
    }));
    const copy = transcriptForPhone(messages, LIMIT, 5_000) as Array<Record<string, unknown>>;
    expect(copy[0]?.['role']).toBe(REMOTE_TRANSCRIPT_CUT_ROLE);
    const omitted = copy[0]?.['omitted'] as number;
    expect(omitted).toBeGreaterThan(0);
    expect(copy.length).toBe(1 + 10 - omitted);
    // The newest message is the one the phone must see.
    expect((copy[copy.length - 1]?.['content'] as Array<{ text: string }>)[0]?.text.startsWith('9')).toBe(true);
    expect(JSON.stringify(copy).length).toBeLessThanOrEqual(5_000 + 200);
  });

  it('leaves a transcript that fits alone', () => {
    const messages = [{ role: 'user', content: 'hi', timestamp: 1 }];
    expect(transcriptForPhone(messages, LIMIT)).toEqual(messages);
  });

  it('bounds any value by one budget, and a deep one as well', () => {
    const bounded = boundedJson({ a: BIG, b: BIG, c: [BIG] }, 100);
    expect(JSON.stringify(bounded).length).toBeLessThan(400);
    let deep: unknown = 'x';
    for (let i = 0; i < 100; i++) deep = [deep];
    expect(() => JSON.stringify(boundedJson(deep, 100))).not.toThrow();
  });

  it('bounds what a value costs in its JSON, whatever its shape', () => {
    const limit = 100;
    const ceiling = limit + BOUNDED_JSON_SLACK;
    const shapes: Array<[string, unknown]> = [
      ['a long key', { ['k'.repeat(10_000)]: 'x' }],
      ['many numbers', Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => [`n${i}`, i]))],
      ['empty objects', Array.from({ length: 100_000 }, () => ({}))],
      ['empty arrays', Array.from({ length: 100_000 }, () => [])],
      ['booleans', Array.from({ length: 100_000 }, () => true)],
      ['long strings', { a: BIG, b: BIG, c: [BIG] }],
    ];
    for (const [what, value] of shapes) {
      const json = JSON.stringify(boundedJson(value, limit));
      expect(json.length, what).toBeLessThanOrEqual(ceiling);
    }
  });

  it('bounds what a value costs in its JSON when its text has to be escaped', () => {
    const limit = 1_000;
    const ceiling = limit + BOUNDED_JSON_SLACK;
    const hostile = [
      '\n'.repeat(1_000),
      '"'.repeat(1_000),
      '\\'.repeat(1_000),
      '\u0001'.repeat(1_000),
      '\ud800'.repeat(1_000),
      '\udc00'.repeat(1_000),
      'ok\n"\\\u0001\ud800'.repeat(500),
    ];
    for (const text of hostile) {
      const label = JSON.stringify(text.slice(0, 8));
      // As a value.
      expect(JSON.stringify(boundedJson({ text }, limit)).length, `value ${label}`).toBeLessThanOrEqual(ceiling);
      // As a key.
      expect(JSON.stringify(boundedJson({ [text]: 1 }, limit)).length, `key ${label}`).toBeLessThanOrEqual(ceiling);
      // In a list of them.
      expect(JSON.stringify(boundedJson([text, text, text], limit)).length, `list ${label}`).toBeLessThanOrEqual(ceiling);
    }
  });

  it('charges a text that fits by its length but not by its JSON', () => {
    // A thousand newlines are a thousand characters, and two thousand in
    // the JSON: under a limit of 1 002 the text must be cut, not kept whole.
    const text = '\n'.repeat(1_000);
    const json = JSON.stringify(boundedJson(text, 1_002));
    expect(json.length).toBeLessThanOrEqual(1_002 + BOUNDED_JSON_SLACK);
    const controls = '\u0001'.repeat(1_000);
    expect(JSON.stringify(boundedJson(controls, 1_002)).length).toBeLessThanOrEqual(1_002 + BOUNDED_JSON_SLACK);
  });

  it('does not split a character when it cuts', () => {
    const emoji = '😀'.repeat(1_000);
    const cut = boundedJson(emoji, 101) as string;
    const kept = cut.split('\n\n')[0] ?? '';
    // Every surrogate the cut kept has its pair.
    expect(kept.length % 2).toBe(0);
    expect(kept).toBe('😀'.repeat(kept.length / 2));
  });

  it('bounds a deep value, and does not overflow the stack', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 10_000; i++) deep = [deep];
    const json = JSON.stringify(boundedJson(deep, 10_000));
    expect(json.length).toBeLessThan(200);
  });

  it('keeps a value that fits as it is', () => {
    const value = { path: 'a.ts', n: 3, ok: true, list: [1, 'two', null], nested: { x: 'y' } };
    expect(boundedJson(value, 1_000)).toEqual(value);
  });

  it('cuts a result of any shape', () => {
    const shapes: Array<[string, unknown]> = [
      ['a string result', BIG],
      ['an array result', [BIG, BIG]],
      ['a number result', 42],
      ['a result whose content is a string', { content: BIG }],
      ['an unknown block', { content: [{ type: 'resource', blob: BIG }] }],
      ['a block that is not an object', { content: [BIG] }],
    ];
    for (const [what, result] of shapes) {
      const copy = eventForPhone({ type: 'tool_execution_end', toolCallId: 'c', toolName: 'x', result }, LIMIT);
      expect(JSON.stringify(copy).length, what).toBeLessThan(LIMIT + 1_000);
    }
  });

  it('bounds the number of blocks, empty ones included', () => {
    const empty = Array.from({ length: 100_000 }, () => ({ type: 'text', text: '' }));
    const images = Array.from({ length: 100_000 }, () => ({ type: 'image', mimeType: 'image/png', data: 'x' }));
    for (const [what, content] of [['empty text blocks', empty], ['image blocks', images]] as const) {
      const copy = messageForPhone({ role: 'toolResult', toolCallId: 'c', content }, LIMIT);
      expect(JSON.stringify(copy).length, what).toBeLessThan(10_000);
      // The phone is told that there was more.
      expect(JSON.stringify(copy), what).toContain('more parts of this result are in VS Code');
    }
    const assistant = messageForPhone(
      { role: 'assistant', content: Array.from({ length: 100_000 }, () => ({ type: 'text', text: '' })) },
      LIMIT,
    );
    expect(JSON.stringify(assistant).length).toBeLessThan(10_000);
  });

  it('charges a value cut at the depth bound what its null costs', () => {
    // A tree whose leaves all sit at the bound: every one of them is a
    // `null` that costs four, where an empty container would have cost two.
    // A binary tree just past the bound has thousands of such leaves under
    // the node limit.
    // The two branches of a level are the same array: the shape of a binary
    // tree, at the memory of a list — `boundedJson` walks it as a tree.
    let value: unknown = [];
    for (let i = 0; i < 34; i++) value = [value, value];
    // The budget, not the node count, is what binds: the undercharge only
    // shows when the budget is spent.
    const limit = 3_000;
    const json = JSON.stringify(boundedJson(value, limit));
    // What was emitted is what was charged: no more than the limit allows.
    const nulls = (json.match(/null/g) ?? []).length;
    expect(nulls).toBeGreaterThan(0);
    expect(json.length).toBeLessThanOrEqual(limit + BOUNDED_JSON_SLACK);
  });

  it('gives the phone an assistant message with its known fields only', () => {
    const copy = messageForPhone(
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello.' }],
        timestamp: 7,
        stopReason: 'stop',
        model: 'a-model',
        usage: { input: 1, output: 2, cost: { total: 0 } },
        diagnostics: [{ details: BIG }],
        deferred: { blob: BIG },
        somethingNew: BIG,
        responseId: BIG,
      },
      LIMIT,
    ) as Record<string, unknown>;
    expect(copy).toEqual({
      role: 'assistant',
      timestamp: 7,
      stopReason: 'stop',
      model: 'a-model',
      content: [{ type: 'text', text: 'Hello.' }],
    });
  });

  it('does not pass on an assistant block whose text is not a text', () => {
    const copy = messageForPhone(
      {
        role: 'assistant',
        content: [
          { type: 'text', text: { blob: BIG } },
          { type: 'thinking', thinking: [BIG] },
          { type: 'somethingNew', payload: BIG },
          BIG,
          { type: 'text', text: 'kept' },
        ],
        timestamp: 1,
      },
      LIMIT,
    ) as { content: unknown[] };
    expect(copy.content).toEqual([{ type: 'text', text: 'kept' }]);
    expect(longest(copy)).toBeLessThan(LIMIT);
  });

  it('says how many of the assistant\'s blocks were left out', () => {
    const content = Array.from({ length: 200 }, (_, i) => ({ type: 'text', text: `${i}` }));
    const copy = messageForPhone({ role: 'assistant', content, timestamp: 1 }, LIMIT) as {
      content: Array<{ text: string }>;
    };
    expect(copy.content.length).toBe(65);
    expect(copy.content[64]?.text).toContain('136 more parts of this message are in VS Code');
  });
});
