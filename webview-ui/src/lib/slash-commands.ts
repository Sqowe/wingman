/**
 * slash-commands — pure helpers for the slash-command autocomplete menu.
 *
 * Extracted from Composer.tsx so they can be unit-tested without a DOM / jsdom.
 */
import type { PiCommand } from '@shared/messages';

/**
 * Given the current textarea value, return the slash prefix to filter by, or
 * null when the menu should be closed.
 *
 * Rules:
 * - Open only when the *entire* input is a bare slash token with no whitespace,
 *   e.g. "/", "/sk", "/skill:review".
 * - Once the user has selected a command and the value becomes "/name " (trailing
 *   space) or "/name arg", the menu stays closed — they are now typing arguments.
 */
export function slashFilterFromValue(value: string): string | null {
  const match = /^(\/\S*)$/.exec(value);
  return match ? match[1] : null;
}

/**
 * Filter the full command list down to entries whose name starts with the
 * given prefix (case-insensitive). Returns an empty array when prefix is null.
 * Built-in TUI commands (`builtIn: true`) are excluded — they are inert over
 * RPC and must never appear in the autocomplete menu.
 */
export function filterCommands(
  commands: PiCommand[],
  prefix: string | null,
): PiCommand[] {
  if (prefix === null) return [];
  const lower = prefix.toLowerCase();
  return commands.filter(
    (c) => !c.builtIn && c.name.toLowerCase().startsWith(lower),
  );
}

/**
 * Build the string to insert into the textarea when the user selects a command.
 * Always appends a trailing space so the cursor lands ready to type arguments.
 */
export function buildInsertedText(cmd: PiCommand): string {
  return `${cmd.name} `;
}

/**
 * Find the command a prompt text invokes, if any.
 *
 * Returns the matching entry from the known command list, or `undefined`
 * when the text is not a command invocation. Passing the list avoids false
 * positives on absolute paths like '/usr/local/bin' — pi sends such a prompt
 * to the model as ordinary text.
 */
export function commandForText(text: string, commands?: PiCommand[]): PiCommand | undefined {
  if (!text.startsWith('/')) return undefined;
  const token = text.split(/\s/)[0];
  if (!token || token.length < 2) return undefined;
  if (commands === undefined) return undefined;
  const lower = token.toLowerCase();
  return commands.find((c) => !c.builtIn && c.name.toLowerCase() === lower);
}

/**
 * What happens to an attached image when the prompt invokes a command.
 *
 * - `carries`  — the prompt reaches the model and keeps its images: an
 *                ordinary prompt, a prompt template or a skill.
 * - `swallows` — pi eats the prompt (an extension command): the model is
 *                never called, so the image has nowhere to go.
 * - `unknown`  — pi's metadata does not say what the command does: an older
 *                pi that reports no `source`, or a command list that has not
 *                arrived yet. Handled conservatively — the images are
 *                withheld and the attachment is kept, so nothing is lost
 *                even when the guess is wrong.
 */
export type CommandImageBehaviour = 'carries' | 'swallows' | 'unknown';

/**
 * Classify what a prompt does to its attached images.
 *
 * @param commands      the known command list (undefined = none available)
 * @param commandsLoaded whether the list has actually arrived from pi. An
 *        empty list that has not arrived yet is not the same as a workspace
 *        without commands: in the first case pi may know a command that would
 *        swallow the prompt, in the second it does not.
 */
export function commandImageBehaviour(
  text: string,
  commands?: PiCommand[],
  commandsLoaded = true,
): CommandImageBehaviour {
  // Not a command at all — an ordinary prompt. The images travel with it.
  if (!text.startsWith('/')) return 'carries';
  // No command metadata whatsoever.
  if (commands === undefined) return 'unknown';
  const cmd = commandForText(text, commands);
  if (!cmd) {
    // The token matches no known command. pi sends such a prompt to the
    // model as ordinary text — unless the list has not arrived yet, in which
    // case pi may well know the command and we cannot tell what it does.
    return commandsLoaded ? 'carries' : 'unknown';
  }
  if (cmd.source === 'extension') return 'swallows';
  if (cmd.source === 'prompt' || cmd.source === 'skill') return 'carries';
  // A known command whose kind pi did not report (an older pi).
  return 'unknown';
}

