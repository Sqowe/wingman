// @vitest-environment node
/**
 * The phone's theme defines every `--vscode-*` variable the app's styles
 * use, and nothing more — in light and in dark.
 *
 * Inside VS Code the editor defines them; on a phone `theme.css` does
 * (design doc §8). A style that starts using a new variable without the
 * theme defining it would show unstyled on the phone — this test is where
 * that is found.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..');
const themeFile = path.join(here, 'theme.css');
const theme = readFileSync(themeFile, 'utf8');

/** Every source file of the app, the theme left out. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) {
      out.push(...sources(file));
    } else if (/\.(css|tsx?)$/.test(name) && !/\.test\.tsx?$/.test(name) && file !== themeFile) {
      out.push(file);
    }
  }
  return out;
}

/** The variables the app's styles read. */
function used(): Set<string> {
  const names = new Set<string>();
  for (const file of sources(src)) {
    for (const match of readFileSync(file, 'utf8').matchAll(/var\((--vscode-[A-Za-z0-9-]+)/g)) {
      names.add(match[1]!);
    }
  }
  return names;
}

/** The variables a block of the theme defines. */
function defined(block: string): Set<string> {
  return new Set([...block.matchAll(/^\s*(--vscode-[A-Za-z0-9-]+)\s*:/gm)].map((m) => m[1]!));
}

const darkAt = theme.indexOf('@media (prefers-color-scheme: dark)');
const light = defined(theme.slice(0, darkAt));
const dark = defined(theme.slice(darkAt));

/** The variables that are the same in light and dark: the fonts and sizes. */
const SHARED = new Set([
  '--vscode-font-family',
  '--vscode-font-size',
  '--vscode-font-weight',
  '--vscode-editor-font-family',
  '--vscode-editor-font-size',
]);

describe("the phone's theme", () => {
  it('defines every variable the styles use, and no other', () => {
    expect([...light].sort()).toEqual([...used()].sort());
  });

  it('gives dark every colour light has', () => {
    const colours = [...light].filter((name) => !SHARED.has(name)).sort();
    expect([...dark].sort()).toEqual(colours);
  });
});
