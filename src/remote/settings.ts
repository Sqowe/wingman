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
 * reader that asks VS Code for the values lives in `settings-host.ts`; the
 * relay address is normalised by the Sqowe remote kit (`normalizeRelayUrl`
 * of `@sqowe/remote-protocol/host`), which Remote Control runs on.
 *
 * A hand-edited `settings.json` must never put the feature into a state the
 * code cannot reason about: an unparsable relay URL falls back to "no
 * relay", an address that would carry the token in the clear is refused, and
 * an unknown value falls back to the shipped default rather than to
 * something that disables the feature.
 */

import { REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT } from '../shared/remote-allow-list';

export { REMOTE_DEFAULT_TOOL_OUTPUT_LIMIT };

/** The configuration section the Remote Control settings live in. */
export const REMOTE_CONFIG_SECTION = 'sqoweWingman.remote';

/**
 * The context key that holds the window's `RemoteSessionState`
 * (`@sqowe/remote-protocol/host`).
 *
 * Published by the status-bar item and read by the `enablement` clauses of
 * the Remote Control commands in `package.json` (design doc §15.20). It lives
 * here, in a module without the `vscode` import, so that tests of the
 * manifest can read it without loading the `vscode` module.
 */
export const REMOTE_STATE_CONTEXT_KEY = 'sqoweWingman.remote.state';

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
