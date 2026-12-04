/**
 * The phone's link to the relay — the socket, the addresses, the wait
 * before a new attempt.
 *
 * The phone's side of Remote Control (the pairing in `remote-pair-client.ts`,
 * the sessions in `remote-device-client.ts`) runs in the phone's browser, and
 * it is tested in Node against the real host over the mock relay. So, like
 * the rest of `src/shared/remote-*`, it touches no platform API: the socket
 * is handed in, as a factory over the platform's own WebSocket, and it speaks
 * only text.
 *
 * See `docs/design/remote-control.md` §5.1.
 */

import { RELAY_DEVICE_PATH, RELAY_PAIR_PATH } from './remote-envelope';

/**
 * A connection to the relay, as the phone's code sees it.
 *
 * `send` says whether the text was handed to an open connection: a frame
 * that was not is a frame the other end never sees, and its counter is
 * spent (§5.3).
 */
export interface PhoneSocket {
  send(text: string): boolean;
  close(code?: number, reason?: string): void;
}

/**
 * What a connection reports.
 *
 * Only **text** reaches `onMessage`: the relay speaks JSON text frames, and
 * a binary frame is a protocol mistake that the factory drops. An error is
 * not reported on its own — a browser follows it with a close, and the close
 * is what the phone acts on.
 */
export interface PhoneSocketHandlers {
  onOpen(): void;
  onMessage(text: string): void;
  onClose(code: number, reason: string): void;
}

/** Opens a connection: the browser's WebSocket on the phone, a test's in Node. */
export type PhoneSocketFactory = (url: string, handlers: PhoneSocketHandlers) => PhoneSocket;

/**
 * The relay's WebSocket address, from the address of the page it served.
 *
 * The page and the relay are one server: the relay serves the page, and the
 * page connects back to where it came from — never anywhere else. `https:`
 * becomes `wss:`; plain `http:` (a relay on the developer's own computer)
 * becomes `ws:`. Anything else is not a page the relay served.
 */
export function relayWebSocketBase(pageOrigin: string): string | null {
  let url: URL;
  try {
    url = new URL(pageOrigin);
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return `wss://${url.host}`;
  if (url.protocol === 'http:') return `ws://${url.host}`;
  return null;
}

/** The address of a pairing channel. */
export function pairChannelUrl(base: string, machine: string, pairId: string): string {
  return (
    `${base}${RELAY_PAIR_PATH}` +
    `?machine=${encodeURIComponent(machine)}&pair=${encodeURIComponent(pairId)}`
  );
}

/** The address a paired phone connects to. */
export function deviceChannelUrl(base: string, machine: string, device: string): string {
  return (
    `${base}${RELAY_DEVICE_PATH}` +
    `?machine=${encodeURIComponent(machine)}&device=${encodeURIComponent(device)}`
  );
}

/**
 * The wait before the next attempt, in milliseconds.
 *
 * Doubles from `baseMs` up to `capMs`, with up to a quarter taken off at
 * random so that many phones do not come back at the same moment. `random`
 * is injected so that a test can make it exact.
 */
export function phoneBackoffMs(
  attempt: number,
  baseMs: number,
  capMs: number,
  random: () => number,
): number {
  const exponent = Math.max(0, Math.min(attempt, 30));
  const full = Math.min(capMs, baseMs * 2 ** exponent);
  return Math.round(full * (1 - 0.25 * random()));
}
