/**
 * Unit tests for slash-commands helpers.
 *
 * These cover the pure logic that drives the composer's slash menu:
 * - When to open / close the menu (slashFilterFromValue)
 * - Which commands to show (filterCommands)
 * - What text to insert on selection (buildInsertedText)
 *
 * No DOM / jsdom needed — all pure functions.
 */
import { describe, it, expect } from 'vitest';
import { slashFilterFromValue, filterCommands, buildInsertedText, commandForText, commandImageBehaviour } from './slash-commands';
import type { PiCommand } from '@shared/messages';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const cmds: PiCommand[] = [
  { name: '/skill:review-fix-loop', description: 'Autonomous review loop' },
  { name: '/skill:firecrawl', description: 'Web search' },
  { name: '/fix-issue', description: 'Fix a GitHub issue', argumentHint: '[issue-number]' },
  { name: '/compact', description: 'Compact the session' },
];

// ─── slashFilterFromValue ────────────────────────────────────────────────────

describe('slashFilterFromValue', () => {
  it('returns "/" for a bare slash', () => {
    expect(slashFilterFromValue('/')).toBe('/');
  });

  it('returns the prefix for a partial command name', () => {
    expect(slashFilterFromValue('/ski')).toBe('/ski');
    expect(slashFilterFromValue('/fix-issue')).toBe('/fix-issue');
  });

  it('returns null for empty string', () => {
    expect(slashFilterFromValue('')).toBeNull();
  });

  it('returns null when a command has been inserted with trailing space', () => {
    // This is the key insert-and-stay case: after selectCommand inserts
    // "/fix-issue ", the menu must NOT reopen.
    expect(slashFilterFromValue('/fix-issue ')).toBeNull();
  });

  it('returns null when the user has typed arguments after the command', () => {
    expect(slashFilterFromValue('/fix-issue 123')).toBeNull();
    expect(slashFilterFromValue('/skill:review-fix-loop focus on auth')).toBeNull();
  });

  it('returns null for plain text (no leading slash)', () => {
    expect(slashFilterFromValue('hello')).toBeNull();
    expect(slashFilterFromValue('fix something')).toBeNull();
  });

  it('returns null for a slash not at position 0', () => {
    expect(slashFilterFromValue('some /cmd')).toBeNull();
  });

  it('returns the full token for a skill:name command', () => {
    expect(slashFilterFromValue('/skill:review')).toBe('/skill:review');
  });
});

// ─── filterCommands ──────────────────────────────────────────────────────────

describe('filterCommands', () => {
  it('returns empty array when prefix is null', () => {
    expect(filterCommands(cmds, null)).toEqual([]);
  });

  it('returns all commands for bare "/"', () => {
    expect(filterCommands(cmds, '/')).toHaveLength(4);
  });

  it('filters case-insensitively', () => {
    expect(filterCommands(cmds, '/SKI')).toHaveLength(2);
    expect(filterCommands(cmds, '/ski')).toHaveLength(2);
  });

  it('matches skill: prefix', () => {
    const results = filterCommands(cmds, '/skill:');
    expect(results).toHaveLength(2);
    expect(results.map((c) => c.name)).toEqual([
      '/skill:review-fix-loop',
      '/skill:firecrawl',
    ]);
  });

  it('returns empty array when no command matches', () => {
    expect(filterCommands(cmds, '/zzz')).toHaveLength(0);
  });

  it('returns commands matching the full typed prefix (startsWith semantics)', () => {
    // '/fix-issue' matches only '/fix-issue' given the current fixture set;
    // the behavior is startsWith, not exact-match.
    const results = filterCommands(cmds, '/fix-issue');
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('/fix-issue');
  });

  it('excludes builtIn commands even when they match the prefix', () => {
    const withBuiltIn: PiCommand[] = [
      ...cmds,
      { name: '/settings', description: 'Open settings', builtIn: true },
      { name: '/skill:extra', description: 'Extra skill', builtIn: false },
    ];
    // '/' matches everything but builtIn entries must be excluded.
    const all = filterCommands(withBuiltIn, '/');
    expect(all.every((c) => !c.builtIn)).toBe(true);
    expect(all.map((c) => c.name)).not.toContain('/settings');
    expect(all.map((c) => c.name)).toContain('/skill:extra');
  });

  it('excludes builtIn commands even when prefix matches exactly', () => {
    const withBuiltIn: PiCommand[] = [
      { name: '/compact', description: 'Compact session', builtIn: true },
    ];
    expect(filterCommands(withBuiltIn, '/compact')).toHaveLength(0);
  });

  it('preserves argumentHint on matched commands', () => {
    const [cmd] = filterCommands(cmds, '/fix-issue');
    expect(cmd.argumentHint).toBe('[issue-number]');
  });

  it('returns empty array for empty command list', () => {
    expect(filterCommands([], '/')).toEqual([]);
  });
});

// ─── buildInsertedText ───────────────────────────────────────────────────────

describe('buildInsertedText', () => {
  it('appends a single trailing space to the command name', () => {
    const cmd: PiCommand = { name: '/fix-issue', description: '' };
    expect(buildInsertedText(cmd)).toBe('/fix-issue ');
  });

  it('works for skill: commands', () => {
    const cmd: PiCommand = { name: '/skill:review-fix-loop', description: '' };
    expect(buildInsertedText(cmd)).toBe('/skill:review-fix-loop ');
  });

  it('the result is not a bare slash prefix — slashFilterFromValue returns null', () => {
    // Confirms the round-trip: after insertion the menu stays closed.
    const cmd: PiCommand = { name: '/review', description: '' };
    const inserted = buildInsertedText(cmd);
    expect(slashFilterFromValue(inserted)).toBeNull();
  });

  it('preserves the command name exactly (no normalisation)', () => {
    const cmd: PiCommand = { name: '/skill:firecrawl-search', description: '' };
    expect(buildInsertedText(cmd)).toBe('/skill:firecrawl-search ');
  });
});

// ─── commandForText ────────────────────────────────────────────

// Commands as pi reports them: a prompt template, a skill and an extension
// command — the three kinds that behave differently with an attached image.
const typedCmds: PiCommand[] = [
  { name: '/footprint', description: 'Footprint to investigation prompt', source: 'prompt' },
  { name: '/skill:review-fix-loop', description: 'Review loop', source: 'skill' },
  { name: '/usage', description: 'Show usage', source: 'extension' },
  { name: '/mystery', description: 'No source reported' },
];

describe('commandForText', () => {
  it('finds the command a prompt invokes', () => {
    expect(commandForText('/footprint some task', typedCmds)?.name).toBe('/footprint');
    expect(commandForText('/usage ', typedCmds)?.name).toBe('/usage');
  });

  it('returns undefined for ordinary text', () => {
    expect(commandForText('hello world', typedCmds)).toBeUndefined();
    expect(commandForText('', typedCmds)).toBeUndefined();
  });

  it('returns undefined for a slash token that is not a known command', () => {
    expect(commandForText('/usr/local/bin', typedCmds)).toBeUndefined();
  });

  it('returns undefined when no command list is available', () => {
    expect(commandForText('/footprint task', undefined)).toBeUndefined();
  });
});

// ─── commandImageBehaviour ──────────────────────────────────────────────────────

describe('commandImageBehaviour', () => {
  it('is "carries" for an ordinary prompt', () => {
    expect(commandImageBehaviour('what is this?', typedCmds)).toBe('carries');
    expect(commandImageBehaviour('', typedCmds)).toBe('carries');
  });

  it('is "carries" for a prompt template and for a skill', () => {
    expect(commandImageBehaviour('/footprint some task', typedCmds)).toBe('carries');
    expect(commandImageBehaviour('/skill:review-fix-loop go', typedCmds)).toBe('carries');
  });

  it('is "swallows" for an extension command', () => {
    expect(commandImageBehaviour('/usage now', typedCmds)).toBe('swallows');
  });

  it('is "unknown" for a known command whose kind pi did not report', () => {
    // An older pi reports the name but no `source`. The composer must not
    // guess: an image withheld by mistake costs the user the picture.
    expect(commandImageBehaviour('/mystery go', typedCmds)).toBe('unknown');
  });

  it('is "unknown" while the command list has not arrived', () => {
    // The list is empty AND has not been loaded — pi may know a command that
    // swallows the prompt.
    expect(commandImageBehaviour('/usage now', [], false)).toBe('unknown');
    expect(commandImageBehaviour('/usage now', undefined)).toBe('unknown');
  });

  it('is "carries" for an unknown token once the command list has arrived', () => {
    // pi sends a prompt whose command it does not know as ordinary text.
    expect(commandImageBehaviour('/usr/local/bin', typedCmds)).toBe('carries');
    // An empty list that HAS arrived means the workspace has no commands.
    expect(commandImageBehaviour('/usr/local/bin', [], true)).toBe('carries');
  });
});
