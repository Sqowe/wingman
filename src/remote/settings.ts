/**
 * The Remote Control settings — reading them, and normalising them.
 *
 * Every setting of the `sqoweWingman.remote.*` block is **application-scoped**
 * (design doc §6.1): a repository's `.vscode/settings.json` must never be able
 * to redirect the relay, switch Remote Control on, or change what the phone
 * is shown. The master switch, the relay address and the auto-start are the
 * three that would matter for that.
 *
 * Everything here is **pure** — no extension-host import — so that the
 * policy can be tested, and reasoned about, without the VS Code runtime. The
 * reader that asks VS Code for the values lives in `settings-host.ts`.
 *
 * A hand-edited `settings.json` must never put the feature into a state the
 * code cannot reason about: an unparsable relay URL falls back to "no
 * relay", an address that would carry the token in the clear is refused, and
 * an unknown value falls back to the shipped default rather than to
 * something that disables the feature.
 */

import { RELAY_HOST_PATH, RELAY_MAX_ID_CHARS } from '../shared/remote-envelope';
import { REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT } from '../shared/remote-allow-list';

export { REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT };

/** The configuration section the Remote Control settings live in. */
export const REMOTE_CONFIG_SECTION = 'sqoweWingman.remote';

/** The settings of the Remote Control feature, as the code reads them. */
export interface RemoteSettings {
  /** The master switch. Off ⇒ no connection, no commands, no status-bar item. */
  enabled: boolean;
  /** The base URL of the user's own relay. Empty ⇒ no relay is configured. */
  relayUrl: string;
  /** Start Remote Control in every window. */
  autoStart: boolean;
  /**
   * How much of a tool's output the phone gets, in characters.
   *
   * The full text always stays in VS Code: the phone gets a truncated copy,
   * marked as cut (§6.2).
   */
  toolOutputLimit: number;
  /**
   * Whether a phone is notified when a run finishes — a question always is
   * (§9). On by default (§14).
   */
  notifyOnFinish: boolean;
}

/** The smallest cap the setting may be set to. */
export const REMOTE_MIN_TOOL_OUTPUT_LIMIT = 1_024;

/** The largest cap the setting may be set to. */
export const REMOTE_MAX_TOOL_OUTPUT_LIMIT = 262_144;

/**
 * Normalise the cap on a tool's output in the phone's copy.
 *
 * A value that is not a number falls back to the default, and a value
 * outside the range is clamped to it: a hand-edited `settings.json` must
 * not be able to say "no limit" or "no output at all".
 */
export function normalizeToolOutputLimit(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT;
  }
  const value = Math.round(raw);
  if (value < REMOTE_MIN_TOOL_OUTPUT_LIMIT) return REMOTE_MIN_TOOL_OUTPUT_LIMIT;
  if (value > REMOTE_MAX_TOOL_OUTPUT_LIMIT) return REMOTE_MAX_TOOL_OUTPUT_LIMIT;
  return value;
}

/**
 * Whether a host is on this computer.
 *
 * A relay reached over plain HTTP is only allowed **here**: the host presents
 * the relay's token in an `Authorization` header, and a token that travels
 * in the clear can be read by anybody on the path — and then used to open
 * rooms on the user's relay.
 */
export function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const lower = bare.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  // The whole of 127.0.0.0/8 is loopback.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower);
}

/**
 * Normalise the relay's base URL.
 *
 * What comes back is the URL the host connects to, without a trailing slash
 * and without a query or a fragment — the host path and the machine id are
 * appended to it. Anything that is not an `http:`/`https:` URL is rejected and
 * becomes "no relay": an unusable address must not become a connection that
 * fails later, with a worse error.
 *
 * **A plain `http:` address is only accepted for a relay on this computer.**
 * The host presents the relay's token in an `Authorization` header, and a
 * token that travels in the clear can be read by anybody on the path — and
 * then used to open rooms on the user's relay. Everywhere else the address
 * must be `https:`.
 *
 * Credentials in the URL are refused too. They would end up in the output
 * channel and in error messages, and a relay that wants a token has a command
 * for it.
 */
export function normalizeRelayUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) return '';
  if (parsed.username !== '' || parsed.password !== '') return '';
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

/**
 * The URL the host's WebSocket client connects to.
 *
 * `http:` becomes `ws:` and `https:` becomes `wss:` — a relay reached over
 * plain HTTP is a relay on a local network, and the extension must not
 * silently upgrade it to TLS it cannot verify.
 *
 * Returns null when the base URL is unusable or the machine id is not a
 * valid id: the caller then says so instead of connecting to something
 * wrong.
 */
export function relayWebSocketUrl(base: string, machine: string): string | null {
  const normalized = normalizeRelayUrl(base);
  if (normalized === '') return null;
  if (machine === '' || machine.length > RELAY_MAX_ID_CHARS) return null;
  const scheme = normalized.startsWith('https://') ? 'wss://' : 'ws://';
  const authority = normalized.slice(normalized.indexOf('://') + 3);
  return `${scheme}${authority}${RELAY_HOST_PATH}?machine=${encodeURIComponent(machine)}`;
}
