/**
 * Tests for the catch-up buffer — what a phone that joins late is missing.
 *
 * The rule the buffer keeps is one sentence: **it holds exactly the events
 * that `get_messages` does not have yet** (§6.3). The tests below are that
 * rule, written out.
 */

import { describe, expect, it } from 'vitest';
import { CatchupBuffer, isInTranscript, transcriptIdentities } from './catchup-buffer';

/** The events of a buffer's snapshot — the raw pi events, without the identity. */
function events(buffer: CatchupBuffer): Record<string, unknown>[] {
  return buffer.snapshot().map((entry) => entry.event);
}

/** A `message_start` for an assistant message. */
function assistantStart(timestamp?: number): Record<string, unknown> {
  return {
    type: 'message_start',
    message: { role: 'assistant', content: [], ...(timestamp !== undefined ? { timestamp } : {}) },
  };
}

/** A `message_update` with a text delta. */
function delta(text: string): Record<string, unknown> {
  return {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
  };
}

/** A `message_end` for a message of a role. */
function messageEnd(role: string, toolCallId?: string): Record<string, unknown> {
  return {
    type: 'message_end',
    message: { role, ...(toolCallId !== undefined ? { toolCallId } : {}) },
  };
}

describe('the catch-up buffer', () => {
  it('keeps the assistant message that is being streamed', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('Hel'));
    buffer.accept(delta('lo'));
    // The two deltas are joined: the phone's transcript is the same, and the
    // buffer holds one event instead of two.
    const snapshot = events(buffer);
    expect(snapshot.map((e) => e['type'])).toEqual(['message_start', 'message_update']);
    const update = snapshot[1] as { assistantMessageEvent: { delta: string } };
    expect(update.assistantMessageEvent.delta).toBe('Hello');
  });

  it('does not join deltas of different content blocks', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'a' },
    });
    buffer.accept({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'b' },
    });
    expect(events(buffer).length).toBe(3);
  });

  it('drops the message once it has ended — the transcript has it then', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('Hello'));
    buffer.accept(messageEnd('assistant'));
    expect(buffer.empty).toBe(true);
  });

  it('keeps a tool that has started and not ended', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(messageEnd('assistant'));
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: {} });
    expect(events(buffer).map((e) => e['type'])).toEqual([
      'tool_execution_start',
      'tool_execution_end',
    ]);
  });

  it('drops the tool when its result message ends — the transcript has it then', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(messageEnd('assistant'));
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: {} });
    buffer.accept({ type: 'message_start', message: { role: 'toolResult' } });
    buffer.accept(messageEnd('toolResult', 'call-1'));
    expect(buffer.empty).toBe(true);
  });

  it('keeps the tool until the turn ends, if its result never comes', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({ type: 'turn_end', message: {}, toolResults: [] });
    expect(buffer.empty).toBe(true);
  });

  it('keeps a tool of one call when another tool ends', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-2', toolName: 'read' });
    buffer.accept(messageEnd('toolResult', 'call-1'));
    expect(events(buffer).map((e) => e['toolCallId'])).toEqual(['call-2']);
  });

  it('does not keep a user message — it is in the transcript', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'message_start', message: { role: 'user', content: 'hi' } });
    buffer.accept(messageEnd('user'));
    expect(buffer.empty).toBe(true);
  });

  it('does not keep the events it has no use for', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'agent_start' });
    buffer.accept({ type: 'turn_start', turnIndex: 0 });
    buffer.accept({ type: 'queue_update', queue: [] });
    buffer.accept({ type: 'agent_end', messages: [] });
    buffer.accept({ type: 'agent_settled', aborted: false });
    expect(buffer.empty).toBe(true);
  });

  it('begins the snapshot with the run that is going', () => {
    // A phone that joins in the middle of a run has never seen its
    // `agent_start`, and its Stop button follows it (§6.3).
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'agent_start' });
    buffer.accept(assistantStart());
    buffer.accept(delta('Hel'));
    expect(events(buffer).map((e) => e['type'])).toEqual([
      'agent_start',
      'message_start',
      'message_update',
    ]);
    expect(buffer.running).toBe(true);
    buffer.accept({ type: 'agent_end', messages: [] });
    expect(buffer.running).toBe(false);
    expect(buffer.empty).toBe(true);
  });

  it('keeps the last update of a tool run, not every one of them', () => {
    // pi's update carries the output so far — a running command sends its
    // whole tail every 100 ms — and the phone replaces the partial output.
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    for (let i = 0; i < 100; i++) {
      buffer.accept({
        type: 'tool_execution_update',
        toolCallId: 'call-1',
        partialResult: { content: [{ type: 'text', text: `${'y'.repeat(50_000)}${i}` }] },
      });
    }
    const snapshot = events(buffer);
    expect(snapshot.map((e) => e['type'])).toEqual(['tool_execution_start', 'tool_execution_update']);
    const last = snapshot[1]?.['partialResult'] as { content: Array<{ text: string }> };
    expect(last.content[0]?.text.endsWith('99')).toBe(true);
    expect(buffer.bytes).toBeLessThan(60_000);
  });

  it('keeps a running tool\'s start when the bound is reached', () => {
    // The start is what the phone's updates hang on: a long command must not
    // push it out (§6.3).
    const buffer = new CatchupBuffer({ maxBytes: 100_000 });
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: { content: [{ type: 'text', text: 'y'.repeat(200_000) }] },
    });
    const types = events(buffer).map((e) => e['type']);
    expect(types).toContain('tool_execution_start');
    expect(buffer.bytes).toBeLessThanOrEqual(100_000);
  });

  it('drops the end\'s superseded update', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({
      type: 'tool_execution_update',
      toolCallId: 'call-1',
      partialResult: { content: [{ type: 'text', text: 'so far' }] },
    });
    buffer.accept({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      result: { content: [{ type: 'text', text: 'all of it' }] },
    });
    expect(events(buffer).map((e) => e['type'])).toEqual(['tool_execution_start', 'tool_execution_end']);
  });

  it('starts a new message cleanly', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('one'));
    buffer.accept(assistantStart());
    buffer.accept(delta('two'));
    expect(events(buffer).map((e) => e['type'])).toEqual(['message_start', 'message_update']);
  });

  it('is bounded — the oldest events go first', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    for (let i = 0; i < 30; i++) buffer.accept(delta(`x${i}`));
    const snapshot = events(buffer);
    expect(snapshot.length).toBeLessThanOrEqual(31);
    expect(snapshot[0]?.['type']).toBe('message_start');
  });

  it('keeps the anchor when the bound is reached', () => {
    // A stream of deltas is one event (they are joined), so the bound is
    // reached by the *tool* events — and the anchor of the message being
    // streamed stays.
    const buffer = new CatchupBuffer({ maxEvents: 4 });
    buffer.accept(assistantStart());
    for (let i = 0; i < 20; i++) {
      buffer.accept({ type: 'tool_execution_end', toolCallId: `call-${i}`, toolName: 'bash' });
    }
    const snapshot = events(buffer);
    expect(snapshot.length).toBeLessThanOrEqual(4);
    expect(snapshot[0]?.['type']).toBe('message_start');
  });

  it('keeps the byte bound when the answer is nothing but deltas', () => {
    // A stream of deltas is one event (they are joined), but the **text**
    // still grows — and the bound has to see it.
    const buffer = new CatchupBuffer({ maxBytes: 4000 });
    buffer.accept(assistantStart());
    for (let i = 0; i < 40; i++) buffer.accept(delta('x'.repeat(200)));
    const snapshot = events(buffer);
    // The bound is reached by the size of the text, so the oldest events go.
    expect(snapshot.length).toBeLessThanOrEqual(2);
    expect(snapshot[0]?.['type']).toBe('message_start');
  });

  it('counts the bytes of the text, not of the fields', () => {
    // A megabyte of text inside a nested object must be counted: a bound
    // that did not see it would be no bound at all.
    const buffer = new CatchupBuffer({ maxBytes: 1000 });
    buffer.accept(assistantStart());
    buffer.accept({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'y'.repeat(5000) }] },
    });
    // The tool's event is dropped: it is the oldest one, and the bound is
    // reached by its size.
    const snapshot = events(buffer);
    expect(snapshot.some((e) => e['type'] === 'tool_execution_end')).toBe(false);
  });

  it('forgets everything when it is cleared', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('Hello'));
    buffer.clear();
    expect(buffer.empty).toBe(true);
  });

  it('counts the bytes of the text in UTF-8, not in characters', () => {
    // A Chinese character is three bytes in UTF-8 and one in UTF-16: a
    // bound that counts characters would let three times the text through.
    const buffer = new CatchupBuffer({ maxBytes: 2000 });
    buffer.accept(assistantStart());
    for (let i = 0; i < 20; i++) buffer.accept(delta('汉'.repeat(50)));
    // The text is joined into one event, and the bound sees its real size:
    // twenty deltas of fifty Chinese characters are three thousand bytes.
    const snapshot = buffer.snapshot();
    expect(snapshot.length).toBeLessThanOrEqual(2);
    expect(snapshot[0]?.event['type']).toBe('message_start');
  });

  it('counts an emoji for what it costs', () => {
    // An emoji outside the basic plane is four bytes in UTF-8 and two
    // UTF-16 code units.
    const buffer = new CatchupBuffer({ maxBytes: 2000 });
    buffer.accept(assistantStart());
    for (let i = 0; i < 20; i++) buffer.accept(delta('🚀'.repeat(50)));
    const snapshot = buffer.snapshot();
    expect(snapshot.length).toBeLessThanOrEqual(2);
    expect(snapshot[0]?.event['type']).toBe('message_start');
  });

  it('says which message an event belongs to', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart(1_700_000_000_000));
    buffer.accept(delta('Hello'));
    const snapshot = buffer.snapshot();
    expect(snapshot[0]?.assistantTimestamp).toBe(1_700_000_000_000);
    expect(snapshot[1]?.assistantTimestamp).toBe(1_700_000_000_000);
  });

  it('says which tool run an event belongs to', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    expect(buffer.snapshot()[0]?.toolCallId).toBe('call-1');
  });

  it('leaves out the events of a message the transcript already holds', () => {
    // The transcript has the assistant's message: the events of that
    // message must not be given to the phone as well — it would show the
    // message twice.
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart(1_700_000_000_000));
    buffer.accept(delta('Hello'));
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    const identities = transcriptIdentities([
      { role: 'assistant', timestamp: 1_700_000_000_000, content: [] },
    ]);
    const kept = buffer.snapshot().filter((entry) => !isInTranscript(entry, identities));
    expect(kept.map((entry) => entry.event['type'])).toEqual(['tool_execution_start']);
  });

  it('leaves out the tool run the transcript already holds', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'bash' });
    buffer.accept({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'bash', result: {} });
    const identities = transcriptIdentities([
      { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [] },
    ]);
    const kept = buffer.snapshot().filter((entry) => !isInTranscript(entry, identities));
    expect(kept).toEqual([]);
  });

  it('keeps the events of a message the transcript does not hold', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart(1_700_000_000_000));
    buffer.accept(delta('Hello'));
    const identities = transcriptIdentities([
      { role: 'assistant', timestamp: 1_600_000_000_000, content: [] },
    ]);
    const kept = buffer.snapshot().filter((entry) => !isInTranscript(entry, identities));
    expect(kept.length).toBe(2);
  });

  it('counts the escaping of the joined text', () => {
    // A newline takes six bytes in the JSON (`\n` is two, a control
    // character six): a bound that counted the characters would let three
    // times the text through.
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('a'.repeat(100)));
    const before = buffer.bytes;
    buffer.accept(delta('\n'.repeat(10)));
    expect(buffer.bytes - before).toBeGreaterThan(50);
  });

  it('counts a backslash in the joined text', () => {
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('a'.repeat(100)));
    const before = buffer.bytes;
    buffer.accept(delta('\\'.repeat(10)));
    expect(buffer.bytes - before).toBeGreaterThan(10);
  });

  it('drops a message whose end never came when the turn ends', () => {
    // An abort or an error can end a turn without the message's end: the
    // turn's messages are in the transcript, and nothing of it is kept.
    const buffer = new CatchupBuffer();
    buffer.accept(assistantStart());
    buffer.accept(delta('half an answer'));
    buffer.accept({ type: 'turn_end', message: { role: 'assistant', content: [] }, toolResults: [] });
    expect(events(buffer)).toEqual([]);
  });

  it('keeps an anchor small — a write\'s arguments are not kept whole', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({
      type: 'tool_execution_start',
      toolCallId: 'call-1',
      toolName: 'write',
      args: { path: 'a.ts', content: 'x'.repeat(5_000_000) },
    });
    expect(buffer.bytes).toBeLessThan(4_096);
    const start = events(buffer)[0] as { args: { path: string; content: string } };
    expect(start.args.path).toBe('a.ts');
  });

  it('holds its byte bound even when nothing but anchors is left', () => {
    const buffer = new CatchupBuffer({ maxBytes: 2_000 });
    buffer.accept(assistantStart());
    for (let i = 0; i < 100; i++) {
      buffer.accept({ type: 'tool_execution_start', toolCallId: `call-${i}`, toolName: 'bash', args: { command: 'ls' } });
    }
    expect(buffer.bytes).toBeLessThanOrEqual(2_000);
    // The message's anchor goes last: the tool runs went first.
    expect(events(buffer)[0]?.['type']).toBe('message_start');
  });

  it('holds its count bound even when nothing but anchors is left', () => {
    const buffer = new CatchupBuffer({ maxEvents: 4 });
    for (let i = 0; i < 20; i++) {
      buffer.accept({ type: 'tool_execution_start', toolCallId: `call-${i}`, toolName: 'bash', args: {} });
    }
    const snapshot = events(buffer);
    expect(snapshot.length).toBeLessThanOrEqual(4);
    // The newest runs are the ones kept.
    expect(snapshot[snapshot.length - 1]?.['toolCallId']).toBe('call-19');
  });

  it('does not split a character when it slims an anchor', () => {
    const buffer = new CatchupBuffer();
    buffer.accept({
      type: 'tool_execution_start',
      toolCallId: 'call-1',
      toolName: 'write',
      args: { content: `${'a'.repeat(1_023)}😀${'b'.repeat(10)}` },
    });
    const content = (events(buffer)[0] as { args: { content: string } }).args.content;
    expect(content).toBe('a'.repeat(1_023));
    // No surrogate is left on its own.
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(content)).toBe(false);
  });

  it('takes no room for an update the phone is never given', () => {
    // A `write` streams its whole file as a tool call's arguments: those
    // deltas must not push out the answer the phone will show.
    const buffer = new CatchupBuffer({ maxBytes: 2_000 });
    buffer.accept(assistantStart());
    buffer.accept(delta('the visible answer'));
    for (let i = 0; i < 100; i++) {
      buffer.accept({
        type: 'message_update',
        assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: 'x'.repeat(1_000) },
      });
    }
    const snapshot = events(buffer);
    expect(snapshot.map((e) => e['type'])).toEqual(['message_start', 'message_update']);
    const update = snapshot[1]?.['assistantMessageEvent'] as { delta: string };
    expect(update.delta).toBe('the visible answer');
  });
});
