/**
 * The phone's channel to the host — the allow-list both ways, the phone's
 * own copy and links, the messages kept for the app, the questions counted.
 *
 * The module listens at the loader the moment it is loaded, so each test
 * publishes a loader of its own and loads a fresh copy of the module.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RoomInfo } from '@shared/remote-device-client';
import { LOADER_API_GLOBAL, type WingmanLoaderApi } from './loader-api';

type Listener = (room: string, messages: readonly Record<string, unknown>[]) => void;

/** A loader made by hand, with one room open — or none. */
function fakeLoader(open: string | undefined) {
  const listeners = new Set<Listener>();
  const roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  const sent: Array<{ room: string; message: Record<string, unknown> }> = [];
  /** How the next sends go: handed over, not handed over, or thrown. */
  const outcome: { next: 'sent' | 'not-sent' | 'throws' } = { next: 'sent' };
  const api: WingmanLoaderApi = {
    apiVersion: 1,
    loaderVersion: '1',
    uiHash: 'hash',
    connection: () => ({ kind: 'online' }),
    onConnection: () => () => undefined,
    rooms: () => [],
    onRooms: (listener) => {
      roomListeners.add(listener);
      return () => roomListeners.delete(listener);
    },
    openRoomId: () => open,
    openRoom: vi.fn(),
    onHostMessages: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onOther: () => () => undefined,
    sendClient: async (room, message) => {
      if (outcome.next === 'throws') throw new Error('the connection is gone');
      if (outcome.next === 'not-sent') return false;
      sent.push({ room, message });
      return true;
    },
    sendInner: async () => true,
    forget: async () => undefined,
  };
  return {
    api,
    sent,
    listeners,
    outcome,
    deliver: (room: string, messages: Record<string, unknown>[]) => {
      for (const listener of listeners) listener(room, messages);
    },
    setRooms: (rooms: RoomInfo[]) => {
      for (const listener of roomListeners) listener(rooms);
    },
  };
}

/** Let the sends that are on their way settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

const scope = globalThis as Record<string, unknown>;

/** Load the module with a loader whose open room is `open` — `null` for none. */
async function load(open: string | null = 'r1') {
  const loader = fakeLoader(open ?? undefined);
  scope[LOADER_API_GLOBAL] = loader.api;
  vi.resetModules();
  const module = await import('./remoteApi');
  return { loader, module };
}

beforeEach(() => {
  vi.spyOn(window, 'open').mockImplementation(() => null);
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => undefined) },
    configurable: true,
  });
});

afterEach(() => {
  delete scope[LOADER_API_GLOBAL];
  vi.restoreAllMocks();
});

describe("the phone's channel — what it sends", () => {
  it('listens at the loader once, from the moment it is loaded', async () => {
    const { loader } = await load();

    expect(loader.listeners.size).toBe(1);
  });

  it('sends a prompt to the open room, without its images', async () => {
    const { loader, module } = await load();

    module.vscode.postMessage({
      type: 'sendPrompt',
      text: 'go on',
      images: [{ data: 'AAAA', mimeType: 'image/png' }],
    } as never);

    expect(loader.sent).toEqual([{ room: 'r1', message: { type: 'sendPrompt', text: 'go on' } }]);
  });

  it('sends nothing a phone may not send', async () => {
    const { loader, module } = await load();

    for (const message of [
      { type: 'openFile', path: '/etc/passwd' },
      { type: 'newSession' },
      { type: 'requestCommands' },
      { type: 'diag', scope: 'x', detail: 'y' },
      { type: 'sendPrompt', text: '   ' },
    ]) {
      module.vscode.postMessage(message as never);
    }

    expect(loader.sent).toEqual([]);
  });

  it('sends nothing while no room is open', async () => {
    const { loader, module } = await load(null);

    module.vscode.postMessage({ type: 'sendPrompt', text: 'go on' } as never);

    expect(loader.sent).toEqual([]);
  });

  it('tells the app a prompt was not sent when it did not reach the computer', async () => {
    const { loader, module } = await load();
    const heard: unknown[] = [];
    module.onHostMessage((message) => heard.push(message));

    loader.outcome.next = 'not-sent';
    module.vscode.postMessage({ type: 'sendPrompt', text: 'go on' } as never);
    await settle();
    loader.outcome.next = 'throws';
    module.vscode.postMessage({ type: 'sendPrompt', text: 'go on' } as never);
    await settle();

    expect(heard).toEqual([
      { type: 'promptRejected', reason: 'not-sent' },
      { type: 'promptRejected', reason: 'not-sent' },
    ]);
  });

  it('says nothing more of a prompt that reached the computer — the host answers it', async () => {
    const { module } = await load();
    const heard: unknown[] = [];
    module.onHostMessage((message) => heard.push(message));

    module.vscode.postMessage({ type: 'sendPrompt', text: 'go on' } as never);
    await settle();

    expect(heard).toEqual([]);
  });

  it("copies to the phone's own clipboard, and sends nothing", async () => {
    const { loader, module } = await load();

    module.vscode.postMessage({ type: 'copyToClipboard', text: 'the answer' } as never);

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('the answer');
    expect(loader.sent).toEqual([]);
  });

  it("opens a web link in the phone's browser, and nothing else", async () => {
    const { loader, module } = await load();

    module.vscode.postMessage({ type: 'openExternal', url: 'https://example.com/docs' } as never);
    module.vscode.postMessage({ type: 'openExternal', url: 'javascript:alert(1)' } as never);
    module.vscode.postMessage({ type: 'openExternal', url: 'file:///etc/passwd' } as never);

    expect(window.open).toHaveBeenCalledTimes(1);
    expect(window.open).toHaveBeenCalledWith(
      'https://example.com/docs',
      '_blank',
      'noopener,noreferrer',
    );
    expect(loader.sent).toEqual([]);
  });
});

describe("the phone's channel — what it hears", () => {
  it("gives the app the open room's messages a phone may be shown, the earlier ones first", async () => {
    const { loader, module } = await load('r1');
    // Before the app listens: the open room's, another room's, and one a
    // phone is never shown.
    loader.deliver('r1', [
      { type: 'piStatus', status: { kind: 'found', version: '1', path: '/p' } },
      { type: 'commandsList', commands: [] },
    ]);
    loader.deliver('r2', [{ type: 'uiTitle', title: 'the other window' }]);

    const heard: string[] = [];
    module.onHostMessage((message) => heard.push(message.type));
    loader.deliver('r1', [{ type: 'uiTitle', title: 'this window' }]);

    expect(heard).toEqual(['piStatus', 'uiTitle']);
  });

  it('counts the questions every room is waiting on', async () => {
    const { loader, module } = await load('r1');
    const changes = vi.fn();
    module.onQuestionsChanged(changes);

    loader.deliver('r2', [
      { type: 'uiDialog', id: 'a' },
      { type: 'uiDialog', id: 'b' },
    ]);
    loader.deliver('r2', [{ type: 'uiDialogCancel', id: 'a', reason: 'answeredElsewhere' }]);
    loader.deliver('r1', [{ type: 'uiDialog', id: 'c' }]);

    expect(module.openQuestions()).toEqual(
      new Map([
        ['r2', 1],
        ['r1', 1],
      ]),
    );
    expect(changes).toHaveBeenCalledTimes(3);

    // The phone answers its own room's question.
    module.vscode.postMessage({ type: 'uiDialogAnswer', id: 'c', value: 'Allow once' } as never);
    await settle();
    expect(module.openQuestions().get('r1')).toBeUndefined();
  });

  it('keeps a question counted when its answer could not be sent', async () => {
    const { loader, module } = await load('r1');
    loader.deliver('r1', [{ type: 'uiDialog', id: 'q' }]);

    loader.outcome.next = 'not-sent';
    module.vscode.postMessage({ type: 'uiDialogAnswer', id: 'q', value: 'Allow once' } as never);
    await settle();
    expect(module.openQuestions().get('r1')).toBe(1);

    loader.outcome.next = 'throws';
    module.vscode.postMessage({ type: 'uiDialogAnswer', id: 'q', value: 'Allow once' } as never);
    await settle();
    expect(module.openQuestions().get('r1')).toBe(1);
  });

  it('opens the card again when its answer could not be sent', async () => {
    const { loader, module } = await load('r1');
    // The store this copy of the module talks to.
    const { useChatStore } = await import('../store');
    const card = {
      type: 'uiDialog' as const,
      id: 'q',
      kind: 'select' as const,
      question: 'Allow the command?',
      options: [{ raw: '1. Allow once', index: 1, headline: 'Allow once' }],
    };
    for (const outcome of ['not-sent', 'throws'] as const) {
      useChatStore.setState({ items: [], pendingDialogAnswers: [] });
      useChatStore.getState().addQuestionCard(card);
      useChatStore.getState().answerQuestionCard('q', 'Allow once');

      loader.outcome.next = outcome;
      module.vscode.postMessage({ type: 'uiDialogAnswer', id: 'q', value: 'Allow once' } as never);
      await settle();

      const item = useChatStore.getState().items[0] as { status: string; notSent?: boolean };
      expect(item.status).toBe('open');
      expect(item.notSent).toBe(true);
    }
  });

  it('leaves the card answered when its answer was sent', async () => {
    const { module } = await load('r1');
    const { useChatStore } = await import('../store');
    useChatStore.setState({ items: [], pendingDialogAnswers: [] });
    useChatStore.getState().addQuestionCard({
      type: 'uiDialog',
      id: 'q',
      kind: 'select',
      question: 'Allow?',
      options: [{ raw: '1. Yes', index: 1, headline: 'Yes' }],
    });
    useChatStore.getState().answerQuestionCard('q', 'Yes');

    module.vscode.postMessage({ type: 'uiDialogAnswer', id: 'q', value: 'Yes' } as never);
    await settle();

    expect((useChatStore.getState().items[0] as { status: string }).status).toBe('answered');
  });

  it('lets the questions of a window go when the window does', async () => {
    const { loader, module } = await load('r1');
    loader.deliver('r2', [{ type: 'uiDialog', id: 'q' }]);
    const changes = vi.fn();
    module.onQuestionsChanged(changes);

    loader.setRooms([{ room: 'r1', state: 'ready' }]);

    expect(module.openQuestions().get('r2')).toBeUndefined();
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('counts the questions that came before anything listened', async () => {
    const { loader, module } = await load('r1');

    loader.deliver('r2', [{ type: 'uiDialog', id: 'early' }]);

    expect(module.openQuestions().get('r2')).toBe(1);
  });
});
