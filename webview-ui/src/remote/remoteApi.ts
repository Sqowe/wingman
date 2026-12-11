/**
 * The phone's channel to the host — what `vscodeApi.ts` is in VS Code.
 *
 * The phone build swaps this module in for `vscodeApi.ts` at build time
 * (`vite.config.remote.ts`), so the React app runs unchanged and the VS Code
 * bundle carries none of it (design doc §8). The channel is the loader's: it
 * holds the key and the sessions, and publishes `window.wingmanLoader`
 * before this code runs (`loader-api` of `@sqowe/remote-protocol`).
 *
 * ## The allow-list is applied here
 *
 * In both directions (`remote-allow-list.ts`). The loader is a pipe and is
 * updated rarely; this module comes with the extension, so the phone
 * filters by the same rules the host it talks to applies. What a phone may
 * not send is not sent; what a phone is not shown is not shown — whatever
 * arrives.
 *
 * Two of the app's messages are the phone's own business and never leave
 * it: a copy goes to the phone's clipboard, and a link opens in a tab of
 * the phone's browser.
 *
 * ## One listener at the loader
 *
 * The loader hands what arrived before the UI listened to its **first**
 * listener. This module is that listener, from the moment it is loaded, and
 * passes the messages on: the open room's to the app (kept until the app
 * listens), and every room's open questions to the room list, counted from
 * the first message.
 */

import type { HostMessage, WebviewMessage } from '@shared/messages';
import {
  isAllowedFromPhone,
  isAllowedToPhone,
  phoneMessage,
} from '@shared/remote-allow-list';
import { useChatStore } from '../store';
import { loaderApi, type WingmanLoaderApi } from '@sqowe/remote-protocol';

/** The most messages of the open room kept for an app that is not listening yet. */
const MAX_WAITING = 10_000;

/** The schemes a link may open with — the panel's own rule (Markdown.tsx). */
const LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** The loader's interface — the page cannot run without it. */
function api(): WingmanLoaderApi {
  const found = loaderApi();
  if (!found) throw new Error('[wingman] the phone page runs without its loader');
  return found;
}

/** The webview's state, kept for the life of the page — VS Code keeps it across hides. */
let state: unknown;

const appHandlers = new Set<(message: HostMessage) => void>();
/** The open room's messages that came before the app listened. */
let waiting: HostMessage[] = [];
let attached = false;

/** The questions open in each room, by id — the room list shows their number. */
const questions = new Map<string, Set<string>>();
const questionListeners = new Set<() => void>();

/** Listen at the loader — once, from the start. */
function attach(): void {
  if (attached) return;
  attached = true;
  const loader = api();
  // A window that goes away takes its questions with it: when it comes
  // back, it is a new session, which asks the ones still open again.
  loader.onRooms((rooms) => {
    const listed = new Set(rooms.map((info) => info.room));
    let changed = false;
    for (const room of [...questions.keys()]) {
      if (listed.has(room)) continue;
      questions.delete(room);
      changed = true;
    }
    if (changed) for (const listener of questionListeners) listener();
  });
  loader.onHostMessages((room, messages) => {
    const shown: HostMessage[] = [];
    for (const message of messages) {
      const type = message['type'];
      if (typeof type !== 'string' || !isAllowedToPhone(type)) continue;
      shown.push(message as unknown as HostMessage);
    }
    if (shown.length === 0) return;
    countQuestions(room, shown);
    if (room !== loader.openRoomId()) return;
    toApp(shown);
  });
}

/** Hand messages to the app — or keep them until it listens. */
function toApp(messages: readonly HostMessage[]): void {
  if (appHandlers.size === 0) {
    waiting.push(...messages);
    if (waiting.length > MAX_WAITING) waiting.splice(0, waiting.length - MAX_WAITING);
    return;
  }
  for (const message of messages) for (const handler of appHandlers) handler(message);
}

/** Follow the questions a room asks and the ones it takes back. */
function countQuestions(room: string, messages: readonly HostMessage[]): void {
  let changed = false;
  let open = questions.get(room);
  for (const message of messages) {
    if (message.type === 'uiDialog') {
      if (!open) {
        open = new Set();
        questions.set(room, open);
      }
      if (!open.has(message.id)) {
        open.add(message.id);
        changed = true;
      }
    } else if (message.type === 'uiDialogCancel') {
      if (open?.delete(message.id)) changed = true;
    } else if (message.type === 'sessionReset' || message.type === 'sessionMessages') {
      // A conversation replaced, or caught up: its questions are asked
      // again after it, if they are still open (design doc §6.3).
      if (open && open.size > 0) {
        open.clear();
        changed = true;
      }
    }
  }
  if (changed) for (const listener of questionListeners) listener();
}

/** The phone answered a question itself: it is not open any more. */
function answered(room: string, id: string): void {
  if (questions.get(room)?.delete(id)) {
    for (const listener of questionListeners) listener();
  }
}

/** Send a message of the UI to the open room's host — or handle it here. */
function postMessage(message: WebviewMessage): void {
  // The phone's own business: its clipboard, its browser.
  if (message.type === 'copyToClipboard') {
    void copyText(message.text);
    return;
  }
  if (message.type === 'openExternal') {
    openLink(message.url);
    return;
  }
  const loader = api();
  const room = loader.openRoomId();
  if (room === undefined) return;
  if (!isAllowedFromPhone(message.type)) return;
  // Reduced to what a phone's message may carry — the images of a prompt
  // are dropped, for one (§14). The host checks the same again.
  const reduced = phoneMessage(message.type, message as unknown as Record<string, unknown>);
  if (!reduced) return;
  const answer =
    reduced['type'] === 'uiDialogAnswer' && typeof reduced['id'] === 'string'
      ? reduced['id']
      : undefined;
  const prompt = reduced['type'] === 'sendPrompt';
  const done = (sent: boolean): void => {
    // The question is answered once the answer has gone: one that could not
    // be sent is still open on the computer, and still counted — and its card
    // is opened again, so that it can be answered when the phone is back.
    if (answer !== undefined) {
      if (sent) answered(room, answer);
      else useChatStore.getState().reopenQuestionCard(answer);
    }
    // A prompt that did not reach the computer is said to be not sent —
    // the app shows it as sent the moment it is typed, and the host, which
    // never saw it, cannot say otherwise.
    if (!sent && prompt) toApp([{ type: 'promptRejected', reason: 'not-sent' }]);
  };
  loader.sendClient(room, reduced).then(done, () => done(false));
}

export const vscode = {
  postMessage,
  getState<T = unknown>(): T | undefined {
    return state as T | undefined;
  },
  setState<T>(next: T): T {
    state = next;
    return next;
  },
};

/**
 * Listen to the open room's host messages a phone may be shown.
 *
 * Unlike the webview's `message` events, nothing else on the page can post
 * into this: another site that opened the page cannot hand the UI a
 * transcript or a question of its own. The first listener is given what
 * came before it listened.
 */
export function onHostMessage(handler: (message: HostMessage) => void): () => void {
  attach();
  appHandlers.add(handler);
  if (appHandlers.size === 1 && waiting.length > 0) {
    const earlier = waiting;
    waiting = [];
    for (const message of earlier) handler(message);
  }
  return () => appHandlers.delete(handler);
}

/** How many questions each room has open. */
export function openQuestions(): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const [room, open] of questions) if (open.size > 0) counts.set(room, open.size);
  return counts;
}

/** Hear when the open questions change. */
export function onQuestionsChanged(listener: () => void): () => void {
  attach();
  questionListeners.add(listener);
  return () => questionListeners.delete(listener);
}

/** Copy to the phone's own clipboard. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Open a link the agent wrote — a web page or a mail address, in a tab of its own. */
function openLink(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!LINK_SCHEMES.has(parsed.protocol)) return;
  window.open(parsed.href, '_blank', 'noopener,noreferrer');
}

/**
 * Forget what this module heard — for the tests, which load it once and run
 * it against one loader after another.
 */
export function resetForTests(): void {
  appHandlers.clear();
  questionListeners.clear();
  questions.clear();
  waiting = [];
  attached = false;
  state = undefined;
}

// The loader keeps what came before the UI listened for its first listener:
// listen from the start, so that nothing it holds is lost.
if (loaderApi()) attach();
