// @vitest-environment node
/**
 * The loader's static files — what the relay serves as they are.
 *
 * The relay's `npm run copy:loader` takes exactly six files from
 * `dist/remote-loader/` and refuses an incomplete loader; the page's security
 * policy is in its `index.html`, because the file is the same for every
 * relay; the relay adds only the one rule a `<meta>` tag cannot carry. Both
 * are checked here on the source, so that a change that would break them
 * fails a test rather than a phone.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.join(here, 'static');
const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');

/** The files the relay's copy command requires (wingman-relay, scripts/copy-loader.ts). */
const RELAY_LOADER_FILES = [
  'icon-192.png',
  'icon-512.png',
  'index.html',
  'loader.js',
  'manifest.webmanifest',
  'sw.js',
];

/** The page's policy, directive by directive. */
function policy(): Map<string, string[]> {
  const match = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  if (!match?.[1]) throw new Error('the page has no security policy');
  const directives = new Map<string, string[]>();
  for (const part of match[1].split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name, values);
  }
  return directives;
}

describe("the loader's static files", () => {
  it('are, with the two built scripts, exactly the files the relay copies', () => {
    const files = [...readdirSync(staticDir), 'loader.js', 'sw.js'].sort();

    expect(files).toEqual(RELAY_LOADER_FILES);
  });

  it('load the loader and nothing else, from the relay', () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts).toEqual(['<script src="/loader.js" defer>']);
    // No inline script, no inline style.
    expect(html).not.toMatch(/<script>(?!\s*<\/script>)/);
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle="/);
  });

  it('carry a policy that allows the relay and blob: URLs, and nothing inline', () => {
    const csp = policy();

    expect(csp.get('default-src')).toEqual(["'none'"]);
    expect(csp.get('script-src')).toEqual(["'self'", 'blob:']);
    expect(csp.get('style-src')).toEqual(["'self'", 'blob:']);
    expect(csp.get('worker-src')).toEqual(["'self'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('form-action')).toEqual(["'none'"]);
    for (const values of csp.values()) {
      expect(values).not.toContain("'unsafe-inline'");
      expect(values).not.toContain("'unsafe-eval'");
      expect(values).not.toContain('*');
      expect(values).not.toContain('https:');
    }
  });

  it('name a manifest whose icons are there', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    const manifest = JSON.parse(readFileSync(path.join(staticDir, 'manifest.webmanifest'), 'utf8'));
    const files = readdirSync(staticDir);

    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    for (const icon of manifest.icons as Array<{ src: string }>) {
      expect(files).toContain(icon.src.replace(/^\//, ''));
    }
  });
});
