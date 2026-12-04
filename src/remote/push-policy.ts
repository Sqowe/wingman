/**
 * When a push notification is sent, and what it says (design doc §9).
 *
 * - **When.** A question pi is waiting on, or — with `notifyOnFinish` — a
 *   finished run. Only while the VS Code window is **not focused** and **no**
 *   phone has the page on screen: a developer who is looking at either
 *   surface needs no buzz.
 * - **What.** Short and generic: the room's name and what happened — never
 *   the command or the question. The details are read on the page, over the
 *   encrypted channel. The payload is encrypted to the browser (RFC 8291),
 *   but a lock screen shows what it carries.
 * - **How.** Declarative Web Push (`{web_push: 8030, notification}`) with
 *   `navigate` the room's page on the user's relay — shown without a service
 *   worker on iOS / iPadOS 18.4+, and by the loader's service worker
 *   elsewhere (`webview-ui/sw/sw.ts`). A `Topic` per room and kind, so that a
 *   newer notice replaces one the push service has not delivered yet, and the
 *   same value as the notification's `tag`, so that the phone shows one.
 *   `Urgency: high` for a question; the `TTL` is the time the question has
 *   left, or 15 minutes.
 *
 * Pure apart from a hash: no `vscode` import, no I/O.
 */

import { createHash } from 'node:crypto';
import { isLoopbackHost } from './settings';

/** What a notification is about. */
export type PushKind = 'question' | 'finished';

/** How long a notice is kept by the push service when nothing says otherwise. */
export const PUSH_DEFAULT_TTL_SECONDS = 15 * 60;

/** The longest a notice is kept, whatever the question's deadline: a day. */
export const PUSH_MAX_TTL_SECONDS = 24 * 60 * 60;

/** The longest room name a notification carries, in characters. */
export const PUSH_MAX_ROOM_NAME_CHARS = 60;

/**
 * The VAPID subject used when the relay's own address cannot be.
 *
 * Apple's push service refuses a subject on `localhost` (`403 BadJwtToken`),
 * and a relay on this computer is the only one reached over plain `http`.
 */
export const PUSH_FALLBACK_SUBJECT = 'https://github.com/sqowe/wingman';

/** What the decision is made from. */
export interface PushSituation {
  kind: PushKind;
  /** Whether the VS Code window has the focus. */
  windowFocused: boolean;
  /** Whether any connected phone has the page on screen. */
  phoneVisible: boolean;
  /** `sqoweWingman.remote.notifyOnFinish`. */
  notifyOnFinish: boolean;
  /** When the question runs out, epoch ms — pi's timeout. */
  expiresAt?: number;
  /** Now, epoch ms. */
  now: number;
}

/** Whether to send, and for how long the push service keeps it. */
export type PushDecision =
  | { send: true; ttlSeconds: number; urgency: 'high' | 'normal' }
  | { send: false; reason: string };

/** Decide whether a notification goes out. */
export function decidePush(situation: PushSituation): PushDecision {
  if (situation.kind === 'finished' && !situation.notifyOnFinish) {
    return { send: false, reason: 'notifications for a finished run are off' };
  }
  if (situation.windowFocused) return { send: false, reason: 'the VS Code window has the focus' };
  if (situation.phoneVisible) return { send: false, reason: 'a phone has the page on screen' };
  if (situation.kind === 'finished') {
    return { send: true, ttlSeconds: PUSH_DEFAULT_TTL_SECONDS, urgency: 'normal' };
  }
  let ttlSeconds = PUSH_DEFAULT_TTL_SECONDS;
  if (situation.expiresAt !== undefined && Number.isFinite(situation.expiresAt)) {
    const left = Math.ceil((situation.expiresAt - situation.now) / 1000);
    // A question that has run out is not worth a buzz: pi has answered it.
    if (left <= 0) return { send: false, reason: 'the question has run out' };
    ttlSeconds = Math.min(left, PUSH_MAX_TTL_SECONDS);
  }
  return { send: true, ttlSeconds, urgency: 'high' };
}

/** The notification, as it is sent. */
export interface PushNotice {
  /** The JSON the push message carries. */
  payload: string;
  /** The `Topic` header — and the notification's `tag`. */
  topic: string;
}

/** What a notification is built from. */
export interface PushNoticeInput {
  kind: PushKind;
  /** The room — the window — it is about. */
  room: string;
  /** The room's display name: the window's folder. */
  roomName?: string;
  /** The relay's base URL, normalised (`settings.ts`). */
  relayBase: string;
}

/** Build the notification. */
export function buildPushNotice(input: PushNoticeInput): PushNotice {
  const topic = pushTopic(input.room, input.kind);
  const name = displayRoomName(input.roomName);
  const notification = {
    title: name ? `Wingman · ${name}` : 'Wingman',
    body: input.kind === 'question' ? 'Needs an answer' : 'Finished',
    navigate: roomPageUrl(input.relayBase, input.room),
    tag: topic,
    lang: 'en',
    dir: 'ltr',
  };
  return { payload: JSON.stringify({ web_push: 8030, notification }), topic };
}

/**
 * The `Topic` for a room and a kind.
 *
 * A topic is at most 32 characters of base64url, and a room id may be 128:
 * the topic is a hash of the two, cut to 24 bytes — 32 characters.
 */
export function pushTopic(room: string, kind: PushKind): string {
  return createHash('sha256').update(`${kind}\n${room}`, 'utf8').digest().subarray(0, 24).toString('base64url');
}

/**
 * The page a tapped notification opens: the loader at the root of the
 * relay, with the room in the fragment (`#room=<id>`) — the address the
 * loader reads, and the only kind the service worker opens.
 */
export function roomPageUrl(relayBase: string, room: string): string {
  return `${new URL(relayBase).origin}/#room=${encodeURIComponent(room)}`;
}

/**
 * The VAPID subject: the relay's address — the contact a push service sees
 * for whoever sends.
 *
 * A relay on this computer cannot be one (Apple refuses `localhost`, and a
 * loopback address is nobody's contact): then the project's page is.
 */
export function vapidSubject(relayBase: string): string {
  try {
    const url = new URL(relayBase);
    if (url.protocol === 'https:' && !isLoopbackHost(url.hostname)) return url.origin;
  } catch {
    // An address that is not one: the fallback.
  }
  return PUSH_FALLBACK_SUBJECT;
}

/**
 * The room's name as a notification shows it: one line, no control or
 * direction marks, at most {@link PUSH_MAX_ROOM_NAME_CHARS} characters.
 */
function displayRoomName(name: string | undefined): string {
  if (!name) return '';
  // Control characters, line breaks and the marks that change the
  // direction of text: a folder's name must not rearrange a lock screen.
  const clean = name
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  return chars.length > PUSH_MAX_ROOM_NAME_CHARS
    ? `${chars.slice(0, PUSH_MAX_ROOM_NAME_CHARS - 1).join('')}…`
    : clean;
}
