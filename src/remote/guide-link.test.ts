/**
 * The release check for the setup guide the user is sent to.
 *
 * When Remote Control cannot connect — no relay yet, or a relay that is too
 * old — the user is offered a link to the setup guide. A link to nowhere is
 * worse than no link: the user is told to do something and has nothing to
 * read.
 *
 * So the guide lives **in this repository** until the relay's own repository
 * is published, and this test is what keeps the link and the guide in step:
 * a heading that is renamed, or a section that is removed, fails here rather
 * than in a user's browser.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { REMOTE_SELF_HOSTING_URL } from './guide';

const README_ANCHOR = 'remote-control';

/** The project root — the directory that holds `README.md`. */
function repoRoot(): string {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'README.md'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('cannot find the project root');
}

describe('the setup guide the user is sent to', () => {
  it('is an https address', () => {
    expect(REMOTE_SELF_HOSTING_URL.startsWith('https://')).toBe(true);
  });

  it('points at this project’s published page', () => {
    expect(REMOTE_SELF_HOSTING_URL).toContain('/sqowe/wingman');
  });

  it('points at a section that exists in the README', () => {
    const readme = fs.readFileSync(path.join(repoRoot(), 'README.md'), 'utf8');
    // The anchor of the link is the heading's own — GitHub turns "## Remote
    // Control" into "#remote-control".
    const heading = /^(#{1,6})\s+(.+)$/gm;
    const anchors = new Set<string>();
    for (const match of readme.matchAll(heading)) {
      const title = match[2].trim();
      anchors.add(
        title
          .toLowerCase()
          .replace(/[^\w\s-]/g, '')
          .trim()
          .replace(/\s+/g, '-'),
      );
    }
    expect(anchors.has(README_ANCHOR)).toBe(true);
    expect(REMOTE_SELF_HOSTING_URL.endsWith(`#${README_ANCHOR}`)).toBe(true);
  });

  it('says how to set the relay up', () => {
    const readme = fs.readFileSync(path.join(repoRoot(), 'README.md'), 'utf8');
    const section = readme.slice(readme.indexOf('## Remote Control'));
    // The three things a user needs before the feature does anything.
    expect(section).toContain('sqoweWingman.remote.relayUrl');
    expect(section).toContain('Set Remote Relay Token');
    expect(section).toContain('wingman-relay');
  });
});
