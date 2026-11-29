/**
 * What a push message says — read by the service worker (`sw.ts`).
 *
 * Kept apart from the worker so that it can be tested without one: the
 * worker only wires the browser's events to these two functions.
 *
 * The extension sends **Declarative Web Push** (design doc §9):
 * `{web_push: 8030, notification: {title, body, navigate, tag}}`. Safari on
 * iOS and iPadOS 18.4 and later shows it without a service worker; every
 * other browser hands it to ours.
 */

/** The fields of a push message the worker shows. */
export interface PushNotice {
  title: string;
  body?: string;
  navigate?: string;
  tag?: string;
}

/** The longest title, body and address shown, in characters. */
const MAX_TITLE = 200;
const MAX_FIELD = 1000;

/** Read a push message's JSON — declarative, or a bare notification. */
export function readPushNotice(raw: unknown): PushNotice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const inner = record['notification'];
  const notification =
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? (inner as Record<string, unknown>)
      : record;
  const title = notification['title'];
  if (typeof title !== 'string' || title.trim().length === 0) return undefined;
  const field = (key: string): string | undefined => {
    const value = notification[key];
    return typeof value === 'string' ? value.slice(0, MAX_FIELD) : undefined;
  };
  const body = field('body');
  const navigate = field('navigate');
  const tag = field('tag');
  return {
    title: title.slice(0, MAX_TITLE),
    ...(body !== undefined ? { body } : {}),
    ...(navigate !== undefined ? { navigate } : {}),
    ...(tag !== undefined ? { tag } : {}),
  };
}

/** A page the worker can bring forward — the parts of `WindowClient` it uses. */
export interface NoticeWindow {
  readonly url: string;
  focus(): Promise<NoticeWindow>;
  navigate(url: string): Promise<NoticeWindow | null>;
}

/** The worker's view of its pages — the parts of `Clients` it uses. */
export interface NoticeClients {
  matchAll(options: { type: 'window'; includeUncontrolled: true }): Promise<readonly NoticeWindow[]>;
  openWindow(url: string): Promise<unknown>;
}

/**
 * Show the page a tapped notification is about.
 *
 * A page of this relay that is open already is brought forward and moved to
 * the target. A page that cannot be brought forward, or cannot be moved,
 * is passed over — the next one is tried — and when none can, a new window
 * opens on the target: a tap must lead to the room, not only to a page.
 */
export async function openNotificationTarget(
  clients: NoticeClients,
  origin: string,
  target: string,
): Promise<void> {
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of windows) {
    let sameRelay = false;
    try {
      sameRelay = new URL(client.url).origin === origin;
    } catch {
      sameRelay = false;
    }
    if (!sameRelay) continue;
    const focused = await client.focus().catch(() => undefined);
    if (!focused) continue;
    const moved = await focused.navigate(target).catch(() => null);
    if (moved) return;
  }
  await clients.openWindow(target);
}

/**
 * The page a notification may open: one of this relay's, never another
 * site's. A message that could send the phone anywhere is a message that
 * could be used to; anything else opens the relay's own page.
 */
export function notificationTarget(navigate: string | undefined, origin: string): string {
  const home = `${origin}/`;
  if (!navigate) return home;
  try {
    const url = new URL(navigate, origin);
    return url.origin === origin ? url.href : home;
  } catch {
    return home;
  }
}
