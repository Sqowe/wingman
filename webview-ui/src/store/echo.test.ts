/**
 * A prompt typed on one surface is shown on the other (design doc §15.13,
 * §15.14).
 *
 * pi reports every prompt it takes as a user message. The host does not
 * send a surface pi's record of its own prompt — that one is on screen from
 * the moment it was sent — so every user message a surface hears is one it
 * has not shown: a prompt from the other surface, or one a pi extension sent.
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { useChatStore, type ChatItem, type SystemItem, type UserItem } from './index';

type Ev = { type: string; [key: string]: unknown };

function dispatch(...events: Ev[]): void {
  useChatStore.getState().dispatchEvents(events as never);
}

function users(): UserItem[] {
  return useChatStore.getState().items.filter((i): i is UserItem => i.itemKind === 'user');
}

function items(): ChatItem[] {
  return useChatStore.getState().items;
}

/** pi's record of a user message, as its event carries it. */
function userMessage(content: unknown, type = 'message_start'): Ev {
  return { type, message: { role: 'user', content, timestamp: 1 } };
}

beforeEach(() => {
  useChatStore.setState({
    items: [],
    isStreaming: false,
    _currentAssistantId: null,
    pendingDialogAnswers: [],
  });
});

describe('a user message pi reports', () => {
  it('is shown — a prompt typed on the other surface', () => {
    useChatStore.getState().addUserMessage('typed here');

    dispatch({ type: 'agent_start' }, userMessage('typed on the phone'));

    expect(users().map((u) => u.text)).toEqual(['typed here', 'typed on the phone']);
  });

  it('is shown once: its end changes nothing', () => {
    dispatch(userMessage('typed on the phone'), userMessage('typed on the phone', 'message_end'));

    expect(users()).toHaveLength(1);
  });

  it('is read from content blocks, images counted', () => {
    dispatch(
      userMessage([
        { type: 'text', text: 'look at this' },
        { type: 'image', data: '', mimeType: 'image/png' },
      ]),
    );

    expect(users()[0]).toMatchObject({ text: 'look at this', imageCount: 1 });
  });

  it('shows nothing for a message without text or images', () => {
    dispatch(userMessage([]));

    expect(users()).toHaveLength(0);
  });

  it("takes the turn's summary away, as a prompt of this surface does", () => {
    useChatStore.setState({
      items: [{ itemKind: 'summary', id: 's', stats: {} } as unknown as ChatItem],
    });

    dispatch(userMessage('typed on the phone'));

    expect(items().some((i) => i.itemKind === 'summary')).toBe(false);
  });
});

describe("the phone's transcript", () => {
  it('says how many of the oldest messages it leaves out', () => {
    useChatStore.getState().setMessages([
      { role: 'remoteTranscriptCut', omitted: 12, timestamp: 1 },
      { role: 'user', content: 'the newest', timestamp: 2 },
    ]);

    const note = items()[0] as SystemItem;
    expect(note.itemKind).toBe('system');
    expect(note.text).toBe(
      '12 earlier messages of this conversation are not shown on the phone — the whole conversation is in VS Code.',
    );
    expect(users().map((u) => u.text)).toEqual(['the newest']);
  });
});
