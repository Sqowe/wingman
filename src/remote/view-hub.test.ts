/**
 * Tests for the ViewHub — the phones' side of the session.
 *
 * The phone is played by a fake session: the hub's seam exists for exactly
 * this, so that the rules can be checked without a socket. What is proved
 * here: which messages a phone may see, when it may see them, how the
 * stream is batched and cut, what the catch-up carries, and what the phone
 * may say.
 */

import { webcrypto } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  REMOTE_MAX_BATCH_BYTES,
  REMOTE_MAX_DEFERRED_PER_PHONE,
  REMOTE_MAX_PENDING_PER_PHONE,
  splitBySize,
  ViewHub,
  type PhoneSession,
  type ViewHubOptions,
} from './view-hub';
import type { DeviceStore, DeviceSessionOptions } from '@sqowe/remote-protocol/host';
import {
  base64Decode,
  base64Encode,
  utf8,
  isOpenHandshakeFrame,
  sizeOfJson,
  type RemoteCrypto,
  type RemoteInnerMessage,
} from '@sqowe/remote-protocol';
import { transcriptForPhone, eventForPhone } from '../shared/remote-allow-list';
import type { HostMessage } from '../shared/messages';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

/** A phone's session, without a socket. */
class FakeSession implements PhoneSession {
  public established = true;
  public readonly sent: RemoteInnerMessage[] = [];
  public closedWith?: string;
  /** Whether the phone has been greeted — the room may be sent to it. */
  public greeted = false;
  /** Whether the next send fails — the message does not leave. */
  public failNext = false;
  /** A gate the send waits for — the test decides when it goes. */
  public gate?: Promise<void>;
  /** Whether the gated send fails when it goes. */
  public failGated = false;
  /** Whether the next send rejects instead of answering. */
  public rejectNext = false;
  /** Every message the hub handed to the session, sent or not. */
  public readonly offered: RemoteInnerMessage[] = [];

  constructor(private readonly _options: DeviceSessionOptions) {}

  /** Deliver an inner message, as a frame from the phone would. */
  public deliver(message: RemoteInnerMessage): void {
    if (message.t === 'hello') this.greeted = true;
    void this._options.events?.onMessage?.(message);
  }

  public async onFrame(ct: string): Promise<void> {
    // The real session opens the frame; the fake only has to notice a new
    // handshake — it is a new connection.
    try {
      if (isOpenHandshakeFrame(base64Decode(ct))) {
        this._options.events?.onHandshake?.();
      }
    } catch {
      // Not a frame the fake understands.
    }
  }

  public async send(message: RemoteInnerMessage): Promise<boolean> {
    this.offered.push(message);
    if (this.rejectNext) {
      this.rejectNext = false;
      throw new Error('the session broke');
    }
    if (this.gate) {
      await this.gate;
      if (this.failGated) {
        this.failGated = false;
        return false;
      }
    }
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    // The real session refuses the room until the greeting is answered, and
    // the phone gets nothing it can read. A question card is the exception.
    if (!this.greeted && message.t === 'hostBatch') return false;
    if (!this.greeted && message.t === 'hostMessage') {
      const payload = message.message as { type?: unknown } | undefined;
      if (payload?.type !== 'uiDialog') return false;
    }
    this.sent.push(message);
    return true;
  }

  public close(reason: string): void {
    this.closedWith = reason;
  }

  /** The phone asks for the room, as its `catchup` frame would. */
  public async askForRoom(): Promise<void> {
    await this._options.events?.onCatchup?.();
  }

  /** The session ends by itself — a send failed, say — and tells the hub. */
  public endItself(reason: string): void {
    this.closedWith = reason;
    this.established = false;
    this._options.events?.onClosed?.(reason);
  }

  public reset(): void {
    // The cards that waited for a greeting are gone.
    this.resetCalled = true;
  }

  /** Whether the session was reset — the cards that waited went with it. */
  public resetCalled = false;

  /**
   * The numbers of waiting questions the hub's word made the session read —
   * one for every time it said the number may have changed.
   */
  public readonly questionCounts: Array<number | undefined> = [];
  /** Whether the next word about the questions fails. */
  public failQuestions = false;

  public async questionsChanged(): Promise<boolean> {
    if (this.failQuestions) {
      this.failQuestions = false;
      throw new Error('the count broke');
    }
    this.questionCounts.push(this._options.waitingQuestions?.());
    return true;
  }

  /** The number of waiting questions the session would send now — none without the app's count. */
  public waiting(): number | undefined {
    return this._options.waitingQuestions?.();
  }
}

/** The store — the hub only asks it for a phone's key. */
function makeStore(ids: string[]): DeviceStore {
  return {
    list: async () =>
      ids.map((id) => ({
        id,
        name: 'a phone',
        pairedAt: 0,
        key: base64Encode(new Uint8Array(32).fill(7)),
      })),
  } as unknown as DeviceStore;
}

/** A store whose list waits for the test — a key that is still being read. */
function gatedStore(ids: string[]): { store: DeviceStore; open: () => void } {
  const base = makeStore(ids);
  let open: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    store: {
      list: async () => {
        await gate;
        return base.list();
      },
    } as unknown as DeviceStore,
    open: () => open?.(),
  };
}

/** The host's half — what the provider answers. */
function makeBridge(over: Partial<ViewHubOptions['bridge']> = {}): ViewHubOptions['bridge'] {
  return {
    catchupStatus: () => [{ type: 'agentStatus', running: true } as HostMessage],
    catchupMessages: async () => [{ role: 'user', content: 'hello' }],
    catchupDialogs: () => [],
    handleRemoteClientMessage: () => undefined,
    setPhoneChannel: () => undefined,
    ...over,
  };
}

/** The hub, with the sessions it made. */
function makeHub(over: Partial<ViewHubOptions> = {}): {
  hub: ViewHub;
  sessions: Map<string, FakeSession>;
  bridgeMessages: Array<{ deviceId: string; raw: unknown }>;
  /** Connect a phone, without the catch-up. */
  connect: (deviceId: string) => Promise<void>;
  /** Connect a phone and catch it up — the phone is live from then on. */
  fromPhone: (deviceId: string) => Promise<void>;
} {
  const sessions = new Map<string, FakeSession>();
  const bridgeMessages: Array<{ deviceId: string; raw: unknown }> = [];
  const hub = new ViewHub({
    crypto,
    room: 'room-1',
    version: '0.4.7',
    devices: makeStore(['device-1', 'device-2']),
    send: () => true,
    bridge: makeBridge({
      handleRemoteClientMessage: (deviceId: string, raw: unknown) => {
        bridgeMessages.push({ deviceId, raw });
      },
    }),
    sessionFactory: (options) => {
      const session = new FakeSession(options);
      sessions.set(options.deviceId, session);
      return session;
    },
    ...over,
  });
  const connect = async (deviceId: string): Promise<void> => {
    await hub.onFrame(deviceId, 'x');
  };
  const fromPhone = async (deviceId: string): Promise<void> => {
    await connect(deviceId);
    // The phone greets the host; only then may the room be sent to it.
    sessions
      .get(deviceId)
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup(deviceId);
    // The catch-up is not what these tests are about.
    sessions.get(deviceId)?.sent.splice(0);
  };
  return { hub, sessions, bridgeMessages, connect, fromPhone };
}

/** The messages a session was sent, unwrapped. */
function hostMessages(session: FakeSession): HostMessage[] {
  return session.sent
    .filter((m): m is Extract<RemoteInnerMessage, { t: 'hostMessage' }> => m.t === 'hostMessage')
    .map((m) => m.message as HostMessage);
}

/** The batches a session was sent. */
function batches(session: FakeSession): RemoteInnerMessage[][] {
  return session.sent
    .filter((m): m is Extract<RemoteInnerMessage, { t: 'hostBatch' }> => m.t === 'hostBatch')
    .map((m) => m.messages as unknown[] as RemoteInnerMessage[]);
}

/** Wait for the batch timer. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('the ViewHub', () => {
  it('sends the phone the messages it may see', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.post({ type: 'agentStatus', running: true });
    const sent = hostMessages(sessions.get('device-1')!);
    expect(sent.map((m) => m.type)).toEqual(['agentStatus']);
  });

  it('keeps the messages that act on the computer away from the phone', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.post({ type: 'commandsList', commands: [] });
    hub.post({ type: 'diffError', toolCallId: 'x', reason: 'open-failed', message: 'no' });
    expect(hostMessages(sessions.get('device-1')!)).toEqual([]);
  });

  it('never offers the phone a diff button', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.post({ type: 'chatConfig', showViewDiffButton: true });
    expect(hostMessages(sessions.get('device-1')!)).toEqual([
      { type: 'chatConfig', showViewDiffButton: false },
    ]);
  });

  it('never offers the phone a diff button in the catch-up either', async () => {
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupStatus: () => [{ type: 'chatConfig', showViewDiffButton: true } as HostMessage],
      }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    const config = hostMessages(sessions.get('device-1')!).find(
      (m) => m.type === 'chatConfig',
    );
    expect(config).toEqual({ type: 'chatConfig', showViewDiffButton: false });
  });

  it('sends the phone nothing for the room before its catch-up', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    hub.post({ type: 'agentStatus', running: true });
    hub.agentEvent({ type: 'message_start', message: { role: 'assistant' } } as never);
    await sleep(120);
    expect(sessions.get('device-1')!.sent).toEqual([]);
  });

  it('sends the phone a question card even before its catch-up', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    hub.post({
      type: 'uiDialog',
      id: 'q1',
      kind: 'select',
      question: '?',
      options: [],
    });
    expect(hostMessages(sessions.get('device-1')!).map((m) => m.type)).toEqual(['uiDialog']);
  });

  it('batches the events into one frame', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.agentEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } } as never);
    hub.agentEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } } as never);
    hub.agentEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta' } } as never);
    // Nothing goes out before the batch is due.
    expect(sessions.get('device-1')!.sent).toEqual([]);
    await sleep(120);
    const sent = sessions.get('device-1')!.sent;
    expect(sent.length).toBe(1);
    expect(sent[0]?.t).toBe('hostBatch');
    expect((sent[0] as Extract<RemoteInnerMessage, { t: 'hostBatch' }>).messages.length).toBe(3);
  });

  it("does not send a phone pi's echo of its own prompt, and sends it to the others", async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    await fromPhone('device-2');
    const echo = { type: 'message_start', message: { role: 'user', content: 'hi', timestamp: 1 } };

    hub.agentEvent(echo as never, { skipDevice: 'device-1' });
    await sleep(120);

    expect(batches(sessions.get('device-1')!)).toEqual([]);
    const other = batches(sessions.get('device-2')!);
    expect(other).toHaveLength(1);
    expect((other[0]?.[0] as { event?: { type?: string } } | undefined)?.event?.type).toBe(
      'message_start',
    );
  });

  it('sends an event to a phone once', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.agentEvent({ type: 'message_start', message: { role: 'assistant' } } as never);
    // The phone catches up: the events of the turn that is running are
    // given to it once, in the catch-up.
    await hub.catchup('device-1');
    const delivered = batches(sessions.get('device-1')!);
    expect(delivered.length).toBe(1);
    expect(delivered[0]?.length).toBe(1);
    const afterCatchup = sessions.get('device-1')!.sent.length;
    await sleep(120);
    const sent = sessions.get('device-1')!.sent;
    // The batch that follows the catch-up must not repeat them.
    expect(sent.length).toBe(afterCatchup);
  });

  it('cuts the tool output for the phone and marks the cut', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.toolOutputLimit = 100;
    hub.agentEvent({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'y'.repeat(500) }] },
    } as never);
    await sleep(120);
    const batch = sessions.get('device-1')!.sent[0] as Extract<
      RemoteInnerMessage,
      { t: 'hostBatch' }
    >;
    const message = batch.messages[0] as { type: string; event: Record<string, unknown> };
    const result = message.event['result'] as { content: Array<{ text: string }> };
    const text = result.content[0]?.text ?? '';
    expect(text.length).toBeLessThan(500);
    expect(text).toContain('cut here');
  });

  it('cuts the tool output in the transcript too', () => {
    const cut = transcriptForPhone(
      [
        { role: 'toolResult', content: [{ type: 'text', text: 'y'.repeat(500) }] },
        { role: 'assistant', content: [{ type: 'text', text: 'z'.repeat(500) }] },
      ],
      100,
    );
    const tool = cut[0] as { content: Array<{ text: string }> };
    const assistant = cut[1] as { content: Array<{ text: string }> };
    expect(tool.content[0]?.text.length).toBeLessThan(500);
    // The assistant's own text is not a tool's output: it is not cut.
    expect(assistant.content[0]?.text.length).toBe(500);
  });

  it('leaves a short tool output alone', () => {
    const event = { type: 'tool_execution_end', result: { content: [{ type: 'text', text: 'ok' }] } };
    expect(eventForPhone(event, 100)).toEqual({
      type: 'tool_execution_end',
      toolCallId: undefined,
      toolName: undefined,
      result: { content: [{ type: 'text', text: 'ok' }] },
      isError: undefined,
    });
  });

  it('splits a batch that would not fit into one frame', () => {
    const big = 'x'.repeat(REMOTE_MAX_BATCH_BYTES);
    const chunks = splitBySize([
      { type: 'agentEvent', event: { text: big } },
      { type: 'agentEvent', event: { text: big } },
      { type: 'agentEvent', event: { text: big } },
    ]);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat().length).toBe(3);
  });

  it('counts the whole batch — its own fields and the commas included', () => {
    // Two messages whose sizes alone fit into the bound, but whose batch —
    // with its fields, brackets and comma — does not.
    const overhead = sizeOfJson({ type: 'agentEvent', event: { text: '' } });
    const each = Math.floor(REMOTE_MAX_BATCH_BYTES / 2) - 5;
    const message = (): HostMessage => ({
      type: 'agentEvent',
      event: { text: 'x'.repeat(each - overhead) },
    });
    expect(sizeOfJson(message())).toBe(each);
    const chunks = splitBySize([message(), message()]);
    expect(chunks.length).toBe(2);
    // And every batch of many small messages is within the bound, as a whole.
    const small = Array.from({ length: 3_000 }, (_, i): HostMessage => ({
      type: 'agentEvent',
      event: { text: `${i} ${'y'.repeat(1_000)}` },
    }));
    for (const chunk of splitBySize(small)) {
      expect(sizeOfJson({ t: 'hostBatch', messages: chunk })).toBeLessThanOrEqual(REMOTE_MAX_BATCH_BYTES);
    }
  });

  it('splits a batch that would carry more messages than the protocol allows', () => {
    const many = Array.from({ length: 20_000 }, () => ({
      type: 'agentEvent' as const,
      event: { type: 'x' },
    }));
    const chunks = splitBySize(many);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(10_000);
  });

  it('carries the catch-up in the design\'s order', async () => {
    const { hub, sessions, fromPhone } = makeHub({
      bridge: makeBridge({
        catchupStatus: () => [{ type: 'agentStatus', running: true } as HostMessage],
        catchupMessages: async () => [{ role: 'user', content: 'hello' }],
        catchupDialogs: () => [
          { type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] },
        ],
      }),
    });
    await fromPhone('device-1');
    hub.agentEvent({ type: 'message_start', message: { role: 'assistant' } } as never);
    await hub.catchup('device-1');
    const sent = sessions.get('device-1')!.sent;
    expect(sent.map((m) => m.t)).toEqual(['hostMessage', 'hostMessage', 'hostBatch', 'hostMessage']);
    const first = sent[0] as Extract<RemoteInnerMessage, { t: 'hostMessage' }>;
    expect((first.message as HostMessage).type).toBe('agentStatus');
    const second = sent[1] as Extract<RemoteInnerMessage, { t: 'hostMessage' }>;
    expect((second.message as HostMessage).type).toBe('sessionMessages');
    const fourth = sent[3] as Extract<RemoteInnerMessage, { t: 'hostMessage' }>;
    expect((fourth.message as HostMessage).type).toBe('uiDialog');
  });

  it('does not catch a phone up twice at once', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await Promise.all([hub.catchup('device-1'), hub.catchup('device-1')]);
    const status = hostMessages(sessions.get('device-1')!).filter(
      (m) => m.type === 'agentStatus',
    );
    expect(status.length).toBe(1);
  });

  it('forgets the old session when the session is replaced', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    hub.agentEvent({ type: 'message_start', message: { role: 'assistant' } } as never);
    hub.resetSession();
    await hub.catchup('device-1');
    const batch = batches(sessions.get('device-1')!);
    expect(batch.length).toBe(0);
  });

  it('drops a message from the phone that is not allowed', async () => {
    const { sessions, bridgeMessages, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'openFile', path: '/etc/passwd' },
    });
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'newSession' },
    });
    expect(bridgeMessages).toEqual([]);
  });

  it('passes the phone\'s allowed messages on', async () => {
    const { sessions, bridgeMessages, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'abortTurn' },
    });
    expect(bridgeMessages.length).toBe(1);
    expect(bridgeMessages[0]?.deviceId).toBe('device-1');
    expect(bridgeMessages[0]?.raw).toEqual({ type: 'abortTurn' });
  });

  it('drops the phone\'s images — a prompt from a phone is text only', async () => {
    const { sessions, bridgeMessages, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'sendPrompt', text: 'hi', images: [{ data: 'AAAA' }] },
    });
    expect(bridgeMessages[0]?.raw).toEqual({ type: 'sendPrompt', text: 'hi' });
  });

  it('withdraws a card from the phones that did not answer', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    await fromPhone('device-2');
    hub.withdrawDialog('q1', 'device-1');
    expect(hostMessages(sessions.get('device-1')!)).toEqual([]);
    expect(hostMessages(sessions.get('device-2')!)).toEqual([
      { type: 'uiDialogCancel', id: 'q1', reason: 'answeredElsewhere' },
    ]);
  });

  it('handles two frames that arrive at once, one after another', async () => {
    const order: string[] = [];
    const { hub, connect } = makeHub({
      sessionFactory: (options) => {
        const session = new FakeSession(options);
        // The frames are handled one after another: the counter of the
        // frames the host expects must move in step with them.
        (session as unknown as { onFrame: (ct: string) => Promise<void> }).onFrame = async (
          ct: string,
        ) => {
          order.push(`start ${ct}`);
          await sleep(20);
          order.push(`end ${ct}`);
        };
        return session;
      },
    });
    await connect('device-1');
    await Promise.all([hub.onFrame('device-1', 'a'), hub.onFrame('device-1', 'b')]);
    // The frame that connected the phone is handled first; the two that
    // arrive together are handled one after another.
    expect(order).toEqual(['start x', 'end x', 'start a', 'end a', 'start b', 'end b']);
  });

  it('cuts the tool output in the catch-up too', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.toolOutputLimit = 100;
    hub.agentEvent({
      type: 'tool_execution_end',
      toolCallId: 'call-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'y'.repeat(500) }] },
    } as never);
    await hub.catchup('device-1');
    const batch = batches(sessions.get('device-1')!)[0] ?? [];
    const message = batch[0] as unknown as { type: string; event: Record<string, unknown> };
    const result = message.event['result'] as { content: Array<{ text: string }> };
    expect(result.content[0]?.text.length).toBeLessThan(500);
    expect(result.content[0]?.text).toContain('cut here');
  });

  it('does not mark a phone live when the catch-up could not be delivered', async () => {
    // The phone asks for the room before it has been greeted: the host
    // refuses the room's messages, and the phone must not be taken for
    // live — it would miss the transcript and never be given it again.
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    await hub.catchup('device-1');
    // Nothing was sent: the phone was not greeted.
    expect(sessions.get('device-1')!.sent).toEqual([]);
    // The phone is not live: the room's messages are still held back.
    hub.post({ type: 'agentStatus', running: true });
    expect(sessions.get('device-1')!.sent).toEqual([]);
  });

  it('holds the room back from a phone that has not been caught up', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    // The phone asks for the room; the transcript is read while it waits.
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([{ role: 'user', content: 'hello' }]);
    });
    const slow = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await slow.connect('device-1');
    slow.sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = slow.hub.catchup('device-1');
    // While the catch-up waits, the room's messages are held back.
    slow.hub.post({ type: 'agentStatus', running: true });
    release?.();
    await catching;
    // The message that arrived meanwhile is delivered after the catch-up.
    const sent = hostMessages(slow.sessions.get('device-1')!);
    expect(sent.map((m) => m.type)).toContain('agentStatus');
    expect(sessions.get('device-1')!.sent).toEqual([]);
  });

  it('forgets the old connection when the phone handshakes again', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    const before = sessions.get('device-1')!.sent.length;
    // The phone reconnects: it is a new connection, and the room is held
    // back until it has been caught up again.
    await hub.onFrame(
      'device-1',
      base64Encode(
        utf8(
          JSON.stringify({
            v: 1,
            device: 'device-1',
            nD: base64Encode(new Uint8Array(16).fill(3)),
          }),
        ),
      ),
    );
    hub.post({ type: 'agentStatus', running: true });
    // Nothing was sent after the new handshake: the room is held back
    // until the phone has been caught up again.
    expect(sessions.get('device-1')!.sent.length).toBe(before);
  });

  it('does not take a phone live when the transcript could not be read', async () => {
    // A transcript that could not be read is **not** an empty one: the
    // catch-up fails, and the phone is not taken for live — it would be
    // missing its history and would never be given it again.
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => null }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    const after = sessions.get('device-1')!.sent.length;
    // The phone is not live: the room's messages are still held back.
    hub.post({ type: 'agentStatus', running: true });
    expect(sessions.get('device-1')!.sent.length).toBe(after);
  });

  it('forgets what a phone was owed when the session is replaced', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    // The catch-up is under way, and a message arrives in the middle of it.
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([{ role: 'user', content: 'the old session' }]);
    });
    const slow = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await slow.connect('device-1');
    slow.sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = slow.hub.catchup('device-1');
    slow.hub.post({ type: 'modelState', state: null });
    // The session is replaced: the message belongs to the old one.
    slow.hub.resetSession();
    release?.();
    await catching;
    // The old message is not sent to the phone of the new session.
    const modelStates = hostMessages(slow.sessions.get('device-1')!).filter(
      (m) => m.type === 'modelState',
    );
    expect(modelStates.length).toBe(0);
    // The old transcript does not reach the phone either: the catch-up
    // belongs to the session that is gone.
    const transcripts = hostMessages(slow.sessions.get('device-1')!).filter(
      (m) => m.type === 'sessionMessages',
    );
    expect(transcripts.length).toBe(0);
    expect(sessions.get('device-1')!.sent).toEqual([]);
  });

  it('tells a revoked phone that it is revoked', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    await hub.revoke('device-1');
    const sent = sessions.get('device-1')!.sent;
    expect(sent.map((m) => m.t)).toEqual(['deviceRevoked']);
    expect(sessions.get('device-1')!.closedWith).toBe('the phone was revoked');
  });

  it('suspends a revoked phone at once', async () => {
    // The notice is a courtesy: the phone may not send anything any more
    // while it is being told (§5.3).
    const { hub, sessions, fromPhone, bridgeMessages } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    // The notice waits.
    let release: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const revoking = hub.revoke('device-1');
    await sleep(0);
    // The phone sends a prompt while it is being revoked: it is dropped.
    session.deliver({ t: 'clientMessage', message: { type: 'abortTurn' } });
    await sleep(0);
    expect(bridgeMessages.length).toBe(0);
    release?.();
    await revoking;
    expect(session.closedWith).toBe('the phone was revoked');
  });

  it('does not lose a message that finishes while the transcript is read', async () => {
    // The transcript is read while the assistant's message is finished:
    // the buffer drops the message's events — the transcript has them now
    // — but the transcript that was read does not have the message yet.
    // The phone must be told about the message all the same, and once.
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([{ role: 'user', content: 'hello' }]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.agentEvent({
      type: 'message_start',
      message: { role: 'assistant', timestamp: 1_700_000_000_000 },
    } as never);
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' },
    } as never);
    const catching = hub.catchup('device-1');
    // Let the catch-up take its snapshot and start reading the transcript.
    await sleep(0);
    // The message finishes while the transcript is in the air.
    hub.agentEvent({
      type: 'message_end',
      message: { role: 'assistant', timestamp: 1_700_000_000_000 },
    } as never);
    release?.();
    await catching;
    // The message is delivered — once.
    const delivered = batches(sessions.get('device-1')!).flat() as unknown as Array<{
      type: string;
      event: Record<string, unknown>;
    }>;
    const starts = delivered.filter((m) => m.event['type'] === 'message_start');
    expect(starts.length).toBe(1);
  });

  it('does not send a message the transcript already holds', async () => {
    // The transcript was read after the message was finished: it holds the
    // message, and the buffer still holds its events. The phone must get
    // the message once — from the transcript.
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupMessages: async () => [
          {
            role: 'assistant',
            timestamp: 1_700_000_000_000,
            content: [{ type: 'text', text: 'Hi' }],
          },
        ],
      }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.agentEvent({
      type: 'message_start',
      message: { role: 'assistant', timestamp: 1_700_000_000_000 },
    } as never);
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' },
    } as never);
    await hub.catchup('device-1');
    const delivered = batches(sessions.get('device-1')!).flat() as unknown as Array<{
      type: string;
      event: Record<string, unknown>;
    }>;
    expect(delivered.filter((m) => m.event['type'] === 'message_start').length).toBe(0);
  });

  it('does not send a tool the transcript already holds', async () => {
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupMessages: async () => [
          { role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [] },
        ],
      }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.agentEvent({
      type: 'tool_execution_start',
      toolCallId: 'call-1',
      toolName: 'bash',
    } as never);
    await hub.catchup('device-1');
    expect(batches(sessions.get('device-1')!).flat().length).toBe(0);
  });

  it('does not take a phone live when a batch could not be sent', async () => {
    // The events are not known to have arrived: the cursor may not move
    // past them, and the phone has to be caught up again.
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.failNext = true;
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
    } as never);
    await sleep(120);
    expect(sessions.get('device-1')!.sent.filter((m) => m.t === 'hostBatch').length).toBe(0);
    // The phone is not live any more: the room is held back from it.
    const before = sessions.get('device-1')!.sent.length;
    hub.post({ type: 'agentStatus', running: true });
    expect(sessions.get('device-1')!.sent.length).toBe(before);
  });

  it('forgets a phone that has gone', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.disconnect('device-1');
    expect(sessions.get('device-1')!.closedWith).toBe('the phone left the room');
    // Nothing more is sent for a phone that is not there.
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' },
    } as never);
    await sleep(120);
    expect(sessions.get('device-1')!.sent.filter((m) => m.t === 'hostBatch').length).toBe(0);
    expect(hub.sessionCount).toBe(0);
  });

  it('bounds the messages that wait for a phone that is being caught up', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    for (let i = 0; i < REMOTE_MAX_DEFERRED_PER_PHONE + 50; i++) {
      hub.post({ type: 'modelState', state: null });
    }
    release?.();
    await catching;
    const sent = hostMessages(sessions.get('device-1')!).filter((m) => m.type === 'modelState');
    expect(sent.length).toBeLessThanOrEqual(REMOTE_MAX_DEFERRED_PER_PHONE);
  });

  it('bounds the events that wait for a phone that is not live', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    const total = REMOTE_MAX_PENDING_PER_PHONE + 50;
    for (let i = 0; i < total; i++) hub.agentEvent({ type: 'agent_start' } as never);
    release?.();
    await catching;
    await sleep(120);
    const delivered = batches(sessions.get('device-1')!).flat().length;
    expect(delivered).toBeLessThanOrEqual(REMOTE_MAX_PENDING_PER_PHONE);
  });

  it('does not send an event twice when two flushes overlap', async () => {
    // The first batch is on its way when the second one starts: the events
    // are taken out of the queue when the flush **starts**, so the second
    // flush does not take them again.
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    let release: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'a' },
    } as never);
    await sleep(120);
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'b' },
    } as never);
    await sleep(120);
    release?.();
    await sleep(120);
    expect(batches(session).flat().length).toBe(2);
  });

  it('sends the events that arrived while the catch-up was under way', async () => {
    // The batch timer fires while the phone is not live yet, and it is not
    // re-armed by itself: the catch-up has to send the events that waited.
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    hub.agentEvent({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'a' },
    } as never);
    // The timer fires while the phone is not live yet.
    await sleep(120);
    release?.();
    await catching;
    await sleep(120);
    // The event goes out — even though nothing else happened.
    expect(batches(sessions.get('device-1')!).flat().length).toBe(1);
  });

  it('tells a phone that the session was replaced', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.resetSession();
    // The phone is told: it knows that it has to ask for the catch-up
    // again.
    const sent = hostMessages(sessions.get('device-1')!);
    expect(sent.map((m) => m.type)).toContain('sessionReset');
    // And it can be caught up again.
    await hub.catchup('device-1');
    const transcripts = hostMessages(sessions.get('device-1')!).filter(
      (m) => m.type === 'sessionMessages',
    );
    expect(transcripts.length).toBe(1);
  });

  it('does not let an old catch-up mark a new connection live', async () => {
    // The phone connects again while the catch-up is under way: the old
    // catch-up belongs to the connection that is gone.
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([{ role: 'user', content: 'the old session' }]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    // The phone connects again: it is a new connection.
    await hub.onFrame(
      'device-1',
      base64Encode(
        utf8(
          JSON.stringify({
            v: 1,
            device: 'device-1',
            nD: base64Encode(new Uint8Array(16).fill(3)),
          }),
        ),
      ),
    );
    release?.();
    await catching;
    // The old transcript did not reach the phone.
    const transcripts = hostMessages(sessions.get('device-1')!).filter(
      (m) => m.type === 'sessionMessages',
    );
    expect(transcripts.length).toBe(0);
    // And the new connection is not blocked by the old catch-up.
    await hub.catchup('device-1');
    expect(
      hostMessages(sessions.get('device-1')!).filter((m) => m.type === 'sessionMessages').length,
    ).toBe(1);
  });

  it('withdraws a card from a phone that has not been greeted', async () => {
    // The withdrawal has to reach the phone even when the greeting has
    // not been answered: only the session knows which cards are waiting
    // for it (§7.3).
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    hub.post({ type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] });
    hub.withdrawDialog('q1');
    const offered = sessions
      .get('device-1')!
      .offered.filter((m): m is Extract<RemoteInnerMessage, { t: 'hostMessage' }> =>
        m.t === 'hostMessage',
      )
      .map((m) => (m.message as HostMessage).type);
    expect(offered).toEqual(['uiDialog', 'uiDialogCancel']);
  });

  it('does not take a phone live when a message could not be sent', async () => {
    // The message is not known to have arrived: the phone is not taken for
    // live, and the room is held back from it.
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.failNext = true;
    hub.post({ type: 'agentStatus', running: true });
    await sleep(20);
    const before = sessions.get('device-1')!.sent.length;
    hub.post({ type: 'agentStatus', running: true });
    expect(sessions.get('device-1')!.sent.length).toBe(before);
  });

  it('takes a live phone out of the live state while it is being caught up', async () => {
    // The phone asks for the room again while it is live: the live traffic
    // waits for the catch-up, so that the phone does not get the room's
    // events twice (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const first = hub.catchup('device-1');
    release?.();
    await first;
    const session = sessions.get('device-1')!;
    // The phone asks again: the live traffic waits for the catch-up.
    const second = hub.catchup('device-1');
    await sleep(0);
    hub.post({ type: 'modelState', state: null });
    await second;
    // The message came after the catch-up's own content.
    const types = hostMessages(session).map((m) => m.type);
    const transcript = types.lastIndexOf('sessionMessages');
    const model = types.indexOf('modelState');
    expect(transcript).toBeGreaterThanOrEqual(0);
    expect(model).toBeGreaterThan(transcript);
  });

  it('does not send the old session\'s messages when the session is replaced', async () => {
    // The messages that waited for the catch-up are on their way when the
    // session is replaced: the ones after them must not go out (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const session = sessions.get('device-1')!;
    const catching = hub.catchup('device-1');
    await sleep(0);
    // Two messages wait for the catch-up.
    hub.post({ type: 'modelState', state: null });
    hub.post({ type: 'uiStatus', key: 'k', text: 't' });
    // The first one waits on its way out.
    let sent: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      sent = () => resolve();
    });
    release?.();
    await sleep(0);
    // The session is replaced while the first message is on its way.
    hub.resetSession();
    sent?.();
    await catching;
    // The second message of the old session did not go out.
    const statuses = hostMessages(session).filter((m) => m.type === 'uiStatus');
    expect(statuses.length).toBe(0);
  });

  it('forgets the cards that waited for a greeting when the session is replaced', async () => {
    // The cards belong to the conversation that is replaced (§7.4).
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    hub.post({ type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] });
    hub.resetSession();
    expect(sessions.get('device-1')!.resetCalled).toBe(true);
  });

  it('does not take a live phone live when its queue overflows', async () => {
    // The events that did not fit in the queue are lost: a phone that
    // misses one is missing a part of the conversation, and it must not go
    // on as if it had everything (§6.3).
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    // The batch waits: the queue fills up.
    let release: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    for (let i = 0; i < REMOTE_MAX_PENDING_PER_PHONE + 50; i++) {
      hub.agentEvent({ type: 'agent_start' } as never);
    }
    await sleep(120);
    // The phone is not live any more: the room is held back from it.
    const before = session.sent.length;
    hub.post({ type: 'agentStatus', running: true });
    await sleep(20);
    expect(session.sent.length).toBe(before);
    // And it is told: it knows that what it has is not the room, and it
    // asks for the catch-up again.
    release?.();
    await sleep(20);
    expect(hostMessages(session).map((m) => m.type)).toContain('sessionReset');
  });

  it('drops a malformed message from the phone', async () => {
    // The phone is not the computer: its messages are checked field by
    // field, and a fresh payload is built from them (§10).
    const { sessions, bridgeMessages, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'sendPrompt', text: 42 },
    });
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'uiDialogAnswer', id: '', value: 'x' },
    });
    expect(bridgeMessages.length).toBe(0);
  });

  it('does not pass the extra fields of a phone\'s message on', async () => {
    const { sessions, bridgeMessages, fromPhone } = makeHub();
    await fromPhone('device-1');
    sessions.get('device-1')!.deliver({
      t: 'clientMessage',
      message: { type: 'abortTurn', extra: 'not ours' },
    });
    expect(bridgeMessages.length).toBe(1);
    expect(bridgeMessages[0]?.raw).toEqual({ type: 'abortTurn' });
  });

  it('drains the messages that wait while the catch-up is finishing', async () => {
    // A message that arrives while the catch-up's own messages are on
    // their way waits for the next round: the phone must not be taken for
    // live with it still in the queue (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const session = sessions.get('device-1')!;
    const catching = hub.catchup('device-1');
    await sleep(0);
    // The first message waits for the catch-up.
    hub.post({ type: 'modelState', state: null });
    // The second one arrives while the first is on its way.
    let sent: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      sent = () => resolve();
    });
    release?.();
    await sleep(0);
    hub.post({ type: 'uiStatus', key: 'k', text: 't' });
    sent?.();
    await catching;
    // Both messages went out.
    const types = hostMessages(session).map((m) => m.type);
    expect(types).toContain('modelState');
    expect(types).toContain('uiStatus');
  });

  it('does not take a phone live when events were lost during the catch-up', async () => {
    // The queue of a phone that is being caught up is bounded: an event
    // that does not fit is lost, and the catch-up is then **not** whole
    // (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    // The queue overflows while the transcript is being read.
    for (let i = 0; i < REMOTE_MAX_PENDING_PER_PHONE + 50; i++) {
      hub.agentEvent({ type: 'agent_start' } as never);
    }
    release?.();
    await catching;
    // The phone is not live: it is missing events, and it has to be
    // caught up again.
    const before = sessions.get('device-1')!.sent.length;
    hub.post({ type: 'agentStatus', running: true });
    await sleep(20);
    expect(sessions.get('device-1')!.sent.length).toBe(before);
  });

  it('does not let an old batch disturb a phone that is caught up again', async () => {
    // The batch is on its way when the phone is caught up again, and it
    // fails: it belongs to the state that was replaced, and it may not
    // take the phone out of the live state (§6.3).
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    let release: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    session.failGated = true;
    hub.agentEvent({ type: 'agent_start' } as never);
    await sleep(120);
    // The phone is caught up again while the batch is on its way.
    const catching = hub.catchup('device-1');
    await sleep(0);
    release?.();
    await catching;
    await sleep(120);
    // The old batch did not take the phone out of the live state.
    const before = session.sent.length;
    hub.post({ type: 'agentStatus', running: true });
    await sleep(20);
    expect(session.sent.length).toBeGreaterThan(before);
  });

  it('does not let a stale catch-up block the one that is needed', async () => {
    // The catch-up of a connection that is gone must not keep the phone
    // from being caught up again (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    await sleep(0);
    // The phone connects again: the catch-up that is under way is stale.
    await hub.onFrame(
      'device-1',
      base64Encode(
        utf8(
          JSON.stringify({
            v: 1,
            device: 'device-1',
            nD: base64Encode(new Uint8Array(16).fill(3)),
          }),
        ),
      ),
    );
    release?.();
    await catching;
    // The new connection is caught up — the stale catch-up did not block
    // it.
    await hub.catchup('device-1');
    expect(
      hostMessages(sessions.get('device-1')!).filter((m) => m.type === 'sessionMessages').length,
    ).toBe(1);
  });

  it('retires the events the catch-up has covered', async () => {
    // The events the catch-up gave the phone leave the queue: they will
    // never be sent, and they must not count against its bounds (§6.3).
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    sessions
      .get('device-1')
      ?.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    hub.agentEvent({ type: 'agent_start' } as never);
    await hub.catchup('device-1');
    // The run that is going was given in the catch-up — its `agent_start`
    // begins the snapshot — and the live stream does not repeat it.
    const caughtUp = batches(sessions.get('device-1')!).flat().length;
    expect(caughtUp).toBe(1);
    await sleep(120);
    const delivered = batches(sessions.get('device-1')!).flat().length;
    expect(delivered).toBe(caughtUp);
  });

  it('forgets a session that is made after the hub is gone', async () => {
    // The window closed while the phone\'s key was being read: the session
    // must not be put into the hub afterwards (§6.1).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      devices: {
        list: async () => {
          await pending;
          return [
            {
              id: 'device-1',
              name: 'a phone',
              pairedAt: 0,
              key: base64Encode(new Uint8Array(32).fill(7)),
            },
          ];
        },
      } as unknown as DeviceStore,
    });
    const connecting = connect('device-1');
    await sleep(0);
    hub.dispose();
    release?.();
    await connecting;
    expect(sessions.size).toBe(0);
    expect(hub.sessionCount).toBe(0);
  });

  it('does not queue for a phone that has not opened the room', async () => {
    // A phone holds a session with every window and opens one room: a
    // queue that filled while it waited would lose events the moment its
    // catch-up began, and the phone would be told to start again — for
    // ever, while the agent streams (§6.3).
    let release: (() => void) | undefined;
    const pending = new Promise<unknown[]>((resolve) => {
      release = () => resolve([]);
    });
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({ catchupMessages: async () => pending }),
    });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    // Far more events than the queue holds, while the phone is in the list.
    for (let i = 0; i < REMOTE_MAX_PENDING_PER_PHONE + 100; i++) {
      hub.agentEvent({ type: 'queue_update', steering: [], followUp: [] } as never);
    }
    const catching = hub.catchup('device-1');
    await sleep(0);
    // One event while the transcript is read.
    hub.agentEvent({ type: 'queue_update', steering: [], followUp: [] } as never);
    release?.();
    await catching;
    // The phone is live — it was not told to start again.
    expect(hostMessages(session).map((m) => m.type)).not.toContain('sessionReset');
    await sleep(120);
    expect(batches(session).flat().length).toBeGreaterThan(0);
  });

  it('forgets every phone when the relay connection drops', async () => {
    // The relay closes the phones with the host and says no `deviceLeft`.
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    await fromPhone('device-2');
    hub.disconnectAll('the relay connection dropped');
    expect(hub.sessionCount).toBe(0);
    expect(sessions.get('device-1')?.closedWith).toBe('the relay connection dropped');
    expect(sessions.get('device-2')?.closedWith).toBe('the relay connection dropped');
    // Nothing more is encrypted for them.
    sessions.get('device-1')!.offered.splice(0);
    hub.agentEvent({ type: 'agent_start' } as never);
    hub.post({ type: 'agentStatus', running: true });
    await sleep(120);
    expect(sessions.get('device-1')!.offered).toHaveLength(0);
  });

  it('answers one phone alone', async () => {
    // The answer to a prompt is the phone's own: the other phones are not
    // told that a prompt they did not send was refused (§6.2).
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    await fromPhone('device-2');
    hub.postTo('device-1', { type: 'promptRejected', reason: 'busy' });
    await sleep(0);
    expect(hostMessages(sessions.get('device-1')!)).toEqual([{ type: 'promptRejected', reason: 'busy' }]);
    expect(hostMessages(sessions.get('device-2')!)).toEqual([]);
  });

  it('does not give a late phone the turn of an agent that went away', async () => {
    // pi exited in the middle of an answer: no `message_end` will come, and
    // the answer must not be shown to a phone that joins now as one that is
    // still being written (§6.3).
    const { hub, sessions, connect } = makeHub();
    hub.agentEvent({ type: 'agent_start' } as never);
    hub.agentEvent({ type: 'message_start', message: { role: 'assistant', timestamp: 1, content: [] } } as never);
    hub.post({ type: 'agentStatus', running: false, reason: 'pi exited' });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    expect(batches(session).flat()).toHaveLength(0);
  });

  it('says once which messages it does not send to the phones', () => {
    const lines: string[] = [];
    const { hub } = makeHub({ log: (line) => lines.push(line) });
    for (let i = 0; i < 10; i++) hub.post({ type: 'commandsList', commands: [] });
    expect(lines.filter((line) => line.includes('commandsList'))).toHaveLength(1);
  });

  it('does not deliver what a failed catch-up kept after a newer status', async () => {
    // The first catch-up keeps a status that arrives while it reads the
    // transcript, and then fails. The run ends before the phone asks again.
    // The retry sends the status as it is now — and the old one, kept by
    // the catch-up that failed, must not follow it as the last word.
    let running = true;
    let first = true;
    let hubRef: ViewHub | undefined;
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupStatus: () => [{ type: 'agentStatus', running }],
        catchupMessages: async () => {
          if (first) {
            first = false;
            hubRef?.post({ type: 'agentStatus', running: true });
            return null;
          }
          return [{ role: 'user', content: 'hello' }];
        },
      }),
    });
    hubRef = hub;
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    // The run ends while the phone is not in the room: nothing is kept.
    running = false;
    hub.post({ type: 'agentStatus', running: false });
    session.sent.splice(0);
    await hub.catchup('device-1');
    const statuses = hostMessages(session).filter((m) => m.type === 'agentStatus');
    expect(statuses).toEqual([{ type: 'agentStatus', running: false }]);
  });

  it('does not let a revocation forget the session that replaced the revoked one', async () => {
    // The notice of a revocation is on its way when the old session ends by
    // itself and the device connects again. The revocation closes the
    // session it suspended — and leaves the new one in the hub.
    const { hub, sessions, fromPhone, connect } = makeHub();
    await fromPhone('device-1');
    const old = sessions.get('device-1')!;
    let release: (() => void) | undefined;
    old.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const revoking = hub.revoke('device-1');
    await sleep(0);
    old.endItself('the relay connection is down');
    expect(hub.sessionCount).toBe(0);
    await connect('device-1');
    const replacement = sessions.get('device-1')!;
    expect(replacement).not.toBe(old);
    release?.();
    await revoking;
    expect(old.closedWith).toBe('the phone was revoked');
    expect(replacement.closedWith).toBeUndefined();
    expect(hub.sessionCount).toBe(1);
    // The new session is the hub's: a reply to the device reaches it.
    replacement.greeted = true;
    hub.postTo('device-1', { type: 'agentStatus', running: false });
    await sleep(0);
    expect(hostMessages(replacement)).toEqual([{ type: 'agentStatus', running: false }]);
  });

  it('does not let the end of an old session forget the one that replaced it', async () => {
    const { hub, sessions, fromPhone, connect } = makeHub();
    await fromPhone('device-1');
    const old = sessions.get('device-1')!;
    hub.disconnect('device-1');
    await connect('device-1');
    const replacement = sessions.get('device-1')!;
    expect(replacement).not.toBe(old);
    // The old session says it has ended — after it was replaced.
    old.endItself('late');
    expect(hub.sessionCount).toBe(1);
  });

  it('gives a revoked phone nothing of the room while its notice is on its way', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    let release: (() => void) | undefined;
    session.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const before = session.offered.length;
    const revoking = hub.revoke('device-1');
    await sleep(0);
    // Everything the hub can send, while the phone is being told it is
    // revoked: the phone's own request for the room, the room's messages
    // and events, a question card and its withdrawal, a reply, a reset.
    await session.askForRoom();
    await hub.catchup('device-1');
    hub.post({ type: 'agentStatus', running: true });
    hub.post({ type: 'uiDialog', id: 'q1', kind: 'select', question: '?', options: [] });
    hub.withdrawDialog('q1');
    hub.postTo('device-1', { type: 'agentStatus', running: false });
    hub.agentEvent({ type: 'agent_start' });
    hub.resetSession();
    await sleep(80);
    release?.();
    await revoking;
    // Nothing but the notice was handed to its session.
    expect(session.offered.slice(before).map((m) => m.t)).toEqual(['deviceRevoked']);
  });

  it('closes and forgets a revoked phone whose notice failed', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const session = sessions.get('device-1')!;
    session.rejectNext = true;
    await expect(hub.revoke('device-1')).resolves.toBeUndefined();
    expect(session.closedWith).toBe('the phone was revoked');
    expect(hub.sessionCount).toBe(0);
  });

  it('does not let a send that never finishes hold the catch-up for ever', async () => {
    const { hub, sessions, connect } = makeHub({ catchupTimeoutMs: 50 });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    // The first send of the catch-up never finishes.
    session.gate = new Promise<void>(() => undefined);
    const first = hub.catchup('device-1');
    const ended = await Promise.race([first.then(() => true), sleep(1_000).then(() => false)]);
    expect(ended).toBe(true);
    // The stalled session is closed: the phone starts a new one.
    expect(session.closedWith).toBe('a message to the phone did not leave in time');
    // And the catch-up does not block the next one.
    session.gate = undefined;
    session.closedWith = undefined;
    const before = session.offered.length;
    await hub.catchup('device-1');
    expect(session.offered.length).toBeGreaterThan(before);
  });

  it('does not let a session that was replaced ask for the room', async () => {
    // The old session asks for the room after its phone was disconnected:
    // that must not make a session of its own for the device.
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    const old = sessions.get('device-1')!;
    hub.disconnect('device-1');
    const before = old.offered.length;
    await old.askForRoom();
    expect(hub.sessionCount).toBe(0);
    expect(old.offered.length).toBe(before);
  });

  it('does not keep a session made for a phone that left while it was made', async () => {
    const gated = gatedStore(['device-1']);
    const { hub, sessions } = makeHub({ devices: gated.store });
    const frame = hub.onFrame('device-1', 'x');
    await sleep(0);
    // The phone leaves while its key is being read.
    hub.disconnect('device-1');
    gated.open();
    await frame;
    expect(hub.sessionCount).toBe(0);
    expect(sessions.has('device-1')).toBe(false);
    // The phone's next connection has a session of its own.
    await hub.onFrame('device-1', 'x');
    expect(hub.sessionCount).toBe(1);
  });

  it('does not keep a session made while the relay connection dropped', async () => {
    const gated = gatedStore(['device-1']);
    const { hub } = makeHub({ devices: gated.store });
    const frame = hub.onFrame('device-1', 'x');
    await sleep(0);
    hub.disconnectAll('the relay connection is down');
    gated.open();
    await frame;
    expect(hub.sessionCount).toBe(0);
  });

  it('does not keep a session made for a phone that was revoked while it was made', async () => {
    const gated = gatedStore(['device-1']);
    const { hub } = makeHub({ devices: gated.store });
    const frame = hub.onFrame('device-1', 'x');
    await sleep(0);
    await hub.revoke('device-1');
    gated.open();
    await frame;
    expect(hub.sessionCount).toBe(0);
  });

  it('does not make a new connection wait for a session that was abandoned', async () => {
    // The phone leaves while its session is being made, and connects again
    // at once: the new connection's frame makes its own session, and the
    // abandoned one is not put into the hub.
    const gated = gatedStore(['device-1']);
    let made = 0;
    const { hub } = makeHub({
      devices: gated.store,
      sessionFactory: (options) => {
        made += 1;
        return new FakeSession(options);
      },
    });
    const first = hub.onFrame('device-1', 'x');
    await sleep(0);
    hub.disconnect('device-1');
    const second = hub.onFrame('device-1', 'x');
    await sleep(0);
    gated.open();
    await Promise.all([first, second]);
    expect(made).toBe(1);
    expect(hub.sessionCount).toBe(1);
  });

  it('does not show a card of the catch-up after it was withdrawn', async () => {
    // Two questions are open. The first card is on its way when the second
    // is answered elsewhere: its withdrawal goes out — and its card must
    // not follow it (§7.3).
    const card = (id: string): HostMessage => ({
      type: 'uiDialog',
      id,
      kind: 'select',
      question: '?',
      options: [],
    });
    let session: FakeSession | undefined;
    let release: (() => void) | undefined;
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupDialogs: () => {
          // The cards' sends wait from here on.
          if (session) {
            session.gate = new Promise<void>((resolve) => {
              release = () => resolve();
            });
          }
          return [card('a'), card('b')];
        },
      }),
    });
    await connect('device-1');
    session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    const catching = hub.catchup('device-1');
    while (!release) await sleep(0);
    hub.withdrawDialog('b');
    release();
    await catching;
    const dialogs = session.offered
      .filter((m): m is Extract<RemoteInnerMessage, { t: 'hostMessage' }> => m.t === 'hostMessage')
      .map((m) => m.message as HostMessage)
      .filter((m) => m.type === 'uiDialog' || m.type === 'uiDialogCancel')
      .map((m) => `${m.type}:${(m as { id: string }).id}`);
    expect(dialogs).toEqual(['uiDialog:a', 'uiDialogCancel:b']);
  });

  it('does not show a card twice when it was shown after the transcript', async () => {
    const card: HostMessage = { type: 'uiDialog', id: 'c', kind: 'select', question: '?', options: [] };
    let hubRef: ViewHub | undefined;
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupDialogs: () => {
          // The question is asked after the transcript was queued: its card
          // goes out live, and it is in the snapshot of the open questions.
          hubRef?.post(card);
          return [card];
        },
      }),
    });
    hubRef = hub;
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    await sleep(0);
    const cards = hostMessages(session).filter((m) => m.type === 'uiDialog');
    expect(cards).toHaveLength(1);
  });

  it('shows a card again when it was shown before the transcript', async () => {
    // The transcript replaces what the phone shows: a card shown before it
    // is wiped, and the snapshot of the open questions gives it back.
    const card: HostMessage = { type: 'uiDialog', id: 'c', kind: 'select', question: '?', options: [] };
    let hubRef: ViewHub | undefined;
    const { hub, sessions, connect } = makeHub({
      bridge: makeBridge({
        catchupMessages: async () => {
          hubRef?.post(card);
          return [{ role: 'user', content: 'hello' }];
        },
        catchupDialogs: () => [card],
      }),
    });
    hubRef = hub;
    await connect('device-1');
    const session = sessions.get('device-1')!;
    session.deliver({ t: 'hello', protocolVersion: 1, loaderVersion: '1', visible: true });
    await hub.catchup('device-1');
    const types = hostMessages(session).map((m) => m.type);
    // The card comes after the transcript, whatever came before it.
    expect(types.lastIndexOf('uiDialog')).toBeGreaterThan(types.indexOf('sessionMessages'));
  });

  it('gives a withdrawn card the reason it was withdrawn', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.withdrawDialog('q1', undefined, 'timeout');
    await sleep(0);
    expect(hostMessages(sessions.get('device-1')!)).toEqual([
      { type: 'uiDialogCancel', id: 'q1', reason: 'timeout' },
    ]);
  });

  it('gives a card answered elsewhere the answer that counts', async () => {
    const { hub, sessions, fromPhone } = makeHub();
    await fromPhone('device-1');
    hub.withdrawDialog('q1', undefined, 'answeredElsewhere', { confirmed: true });
    await sleep(0);
    expect(hostMessages(sessions.get('device-1')!)).toEqual([
      { type: 'uiDialogCancel', id: 'q1', reason: 'answeredElsewhere', answer: { confirmed: true } },
    ]);
  });
});

// ─── Push (stage 6) ───────────────────────────────────────────────────────────

describe('ViewHub — push', () => {
  const STATUS = { t: 'pushStatus' as const, publicKey: 'BKey', subscribed: true };

  function pushHandler() {
    return {
      status: vi.fn(async () => STATUS),
      subscribe: vi.fn(async () => STATUS),
      unsubscribe: vi.fn(async () => ({ ...STATUS, subscribed: false })),
    };
  }

  /** The phone's events, as the real session raises them. */
  function events(session: FakeSession) {
    return (session as unknown as { _options: DeviceSessionOptions })._options.events!;
  }

  it('answers the phone that asked, and no other', async () => {
    const push = pushHandler();
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    await connect('device-2');
    const one = sessions.get('device-1')!;

    events(one).onPushQuery?.();
    events(one).onPushSubscribe?.({ endpoint: 'e' }, 'BKey');
    events(one).onPushUnsubscribe?.('e');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(push.status).toHaveBeenCalledWith('device-1');
    expect(push.subscribe).toHaveBeenCalledWith('device-1', { endpoint: 'e' }, 'BKey');
    expect(push.unsubscribe).toHaveBeenCalledWith('device-1', 'e');
    expect(one.offered.filter((m) => m.t === 'pushStatus')).toHaveLength(3);
    expect(sessions.get('device-2')!.offered).toEqual([]);
    hub.dispose();
  });

  it("routes an unsubscribe without an endpoint — the phone's Turn off — and answers it", async () => {
    const push = pushHandler();
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    const one = sessions.get('device-1')!;
    events(one).onPushUnsubscribe?.(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push.unsubscribe).toHaveBeenCalledWith('device-1', undefined);
    expect(one.offered.at(-1)).toEqual({ ...STATUS, subscribed: false });
    hub.dispose();
  });

  it('answers one phone\'s push messages in the order they came — a slow answer is not overtaken', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const push = {
      ...pushHandler(),
      // The question is slow; the turn-off after it is quick.
      status: vi.fn(async () => {
        await held;
        return { t: 'pushStatus' as const, publicKey: 'BKey', subscribed: true };
      }),
      unsubscribe: vi.fn(async () => ({ t: 'pushStatus' as const, publicKey: 'BKey', subscribed: false })),
    };
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    const one = sessions.get('device-1')!;

    events(one).onPushQuery?.();
    events(one).onPushUnsubscribe?.(undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(push.unsubscribe).not.toHaveBeenCalled();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(one.offered.filter((m) => m.t === 'pushStatus').map((m) => (m as { subscribed: boolean }).subscribed)).toEqual([
      true,
      false,
    ]);
    hub.dispose();
  });

  it('keeps push mutations in device order across phone sessions', async () => {
    let stored = false;
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const push = {
      ...pushHandler(),
      subscribe: vi.fn(async () => {
        order.push('subscribe:start');
        await held;
        stored = true;
        order.push('subscribe:end');
        return STATUS;
      }),
      unsubscribe: vi.fn(async () => {
        order.push('unsubscribe');
        stored = false;
        return { ...STATUS, subscribed: false };
      }),
    };
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    const first = sessions.get('device-1')!;
    events(first).onPushSubscribe?.({ endpoint: 'e' }, 'BKey', 1);
    await sleep(0);

    hub.disconnect('device-1');
    await connect('device-1');
    const second = sessions.get('device-1')!;
    expect(second).not.toBe(first);
    events(second).onPushUnsubscribe?.(undefined, 2);
    await sleep(10);
    release();
    for (let i = 0; i < 10; i++) await sleep(0);

    expect(order).toEqual(['subscribe:start', 'subscribe:end', 'unsubscribe']);
    expect(stored).toBe(false);
    hub.dispose();
  });

  it("gives every answer the number of the request it answers", async () => {
    const push = pushHandler();
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    const one = sessions.get('device-1')!;
    events(one).onPushQuery?.(7);
    events(one).onPushUnsubscribe?.(undefined, 8);
    events(one).onPushQuery?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const refs = one.offered
      .filter((m) => m.t === 'pushStatus')
      .map((m) => (m as { ref?: number }).ref);
    expect(refs).toEqual([7, 8, undefined]);
    hub.dispose();
  });

  it('logs an answer that could not be delivered, and answers the next one all the same', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const lines: string[] = [];
      const push = pushHandler();
      const { hub, sessions, connect } = makeHub({ push, log: (line) => lines.push(line) });
      await connect('device-1');
      const one = sessions.get('device-1')!;
      // The first answer's send throws; the hub's delivery passes it on.
      const deliver = (hub as unknown as { _deliver: (...a: unknown[]) => Promise<boolean> })._deliver;
      let first = true;
      (hub as unknown as { _deliver: (...a: unknown[]) => Promise<boolean> })._deliver = function (
        this: unknown,
        ...args: unknown[]
      ) {
        if (first) {
          first = false;
          return Promise.reject(new Error('the session broke'));
        }
        return deliver.apply(hub, args);
      };
      events(one).onPushQuery?.(1);
      events(one).onPushQuery?.(2);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
      expect(lines.join('\n')).toMatch(/could not be sent/);
      expect(one.offered.filter((m) => m.t === 'pushStatus').map((m) => (m as { ref?: number }).ref)).toEqual([2]);
      hub.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('says push is unavailable when the window has no push', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    events(sessions.get('device-1')!).onPushQuery?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessions.get('device-1')!.offered).toEqual([
      { t: 'pushStatus', subscribed: false, problem: 'unavailable' },
    ]);
    hub.dispose();
  });

  it('does not answer a phone that was revoked while its answer was made', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const push = { ...pushHandler(), status: vi.fn(async () => (await held, STATUS)) };
    const { hub, sessions, connect } = makeHub({ push });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    events(session).onPushQuery?.();
    const revoking = hub.revoke('device-1');
    release();
    await revoking;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.offered.filter((m) => m.t === 'pushStatus')).toEqual([]);
    hub.dispose();
  });

  it('knows whether a phone has the page on screen', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    await connect('device-2');
    expect(hub.anyPhoneVisible).toBe(false);

    events(sessions.get('device-1')!).onVisibility?.(true);
    expect(hub.anyPhoneVisible).toBe(true);
    events(sessions.get('device-1')!).onVisibility?.(false);
    events(sessions.get('device-2')!).onVisibility?.(true);
    expect(hub.anyPhoneVisible).toBe(true);

    // A phone that has gone is not looking.
    hub.disconnect('device-2');
    expect(hub.anyPhoneVisible).toBe(false);
    hub.dispose();
  });

  it('forgets that a phone was on screen when it starts a new connection', async () => {
    const { hub, sessions, connect } = makeHub();
    await connect('device-1');
    events(sessions.get('device-1')!).onVisibility?.(true);
    events(sessions.get('device-1')!).onHandshake?.();
    expect(hub.anyPhoneVisible).toBe(false);
    hub.dispose();
  });
});

describe('ViewHub — the questions waiting, for the phones', () => {
  /** A bridge that counts the window's questions and says when the number changes. */
  function questionsBridge(count: () => number): {
    bridge: ViewHubOptions['bridge'];
    fire: () => void;
    listeners: () => number;
  } {
    const listeners = new Set<() => void>();
    return {
      bridge: makeBridge({
        waitingQuestions: count,
        onQuestionsChanged: (listener) => {
          listeners.add(listener);
          return { dispose: () => listeners.delete(listener) };
        },
      }),
      fire: () => {
        for (const listener of [...listeners]) listener();
      },
      listeners: () => listeners.size,
    };
  }

  it("gives every session the window's count, read when the session asks", async () => {
    let count = 2;
    const { bridge } = questionsBridge(() => count);
    const { sessions, connect } = makeHub({ bridge });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    expect(session.waiting()).toBe(2);
    count = 3;
    expect(session.waiting()).toBe(3);
  });

  it('gives a session no count when the provider cannot say', async () => {
    const { sessions, connect } = makeHub();
    await connect('device-1');
    const options = (sessions.get('device-1') as unknown as { _options: DeviceSessionOptions })._options;
    expect('waitingQuestions' in options).toBe(false);
  });

  it('tells every phone that the number may have changed — not a revoked one, nor one without a session', async () => {
    let count = 1;
    const { bridge, fire } = questionsBridge(() => count);
    const { hub, sessions, connect } = makeHub({ bridge });
    await connect('device-1');
    await connect('device-2');
    const one = sessions.get('device-1')!;
    const two = sessions.get('device-2')!;

    fire();
    expect(one.questionCounts).toEqual([1]);
    expect(two.questionCounts).toEqual([1]);

    // The second phone is being revoked: the room is not its any more.
    let release: (() => void) | undefined;
    two.gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const revoking = hub.revoke('device-2');
    await sleep(0);
    count = 2;
    fire();
    expect(one.questionCounts).toEqual([1, 2]);
    expect(two.questionCounts).toEqual([1]);
    release?.();
    await revoking;

    // A session that has not been established carries nothing.
    one.established = false;
    fire();
    expect(one.questionCounts).toEqual([1, 2]);
  });

  it('goes on when one session cannot tell its phone', async () => {
    const lines: string[] = [];
    const { bridge, fire } = questionsBridge(() => 4);
    const { sessions, connect } = makeHub({ bridge, log: (line) => lines.push(line) });
    await connect('device-1');
    await connect('device-2');
    sessions.get('device-1')!.failQuestions = true;
    fire();
    await sleep(0);
    expect(sessions.get('device-2')!.questionCounts).toEqual([4]);
    expect(lines.join('\n')).toMatch(/not sent to device-1: Error: the count broke/);
  });

  it('stops listening when it is disposed', async () => {
    const { bridge, fire, listeners } = questionsBridge(() => 1);
    const { hub, sessions, connect } = makeHub({ bridge });
    await connect('device-1');
    const session = sessions.get('device-1')!;
    expect(listeners()).toBe(1);
    hub.dispose();
    expect(listeners()).toBe(0);
    fire();
    expect(session.questionCounts).toEqual([]);
  });
});
