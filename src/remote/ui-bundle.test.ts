/**
 * Tests for the phone page's UI bundle — what the extension delivers.
 *
 * The phone always runs the UI of the installed extension, so the bundle is
 * built here and sent through the encrypted channel (§8.1). What matters:
 * the bundle carries both files, the hash covers everything the phone is
 * about to run, and a build that is not there is said so plainly.
 */

import { webcrypto } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteUiBundleProvider, REMOTE_UI_CSS_FILE, REMOTE_UI_JS_FILE } from './ui-bundle';
import { sha256Hex, utf8, type RemoteCrypto } from '../shared/remote-crypto';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory with the remote build's files in it. */
function buildDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-ui-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return dir;
}

describe("the phone page's UI bundle", () => {
  it('carries the JavaScript and the CSS', async () => {
    const dir = buildDir({
      [REMOTE_UI_JS_FILE]: 'console.log("hi");',
      [REMOTE_UI_CSS_FILE]: 'body { color: red; }',
    });
    const provider = new RemoteUiBundleProvider({ dir, version: '0.4.7', crypto });
    const bundle = await provider.getBundle();
    expect(bundle).toBeDefined();
    const container = JSON.parse(gunzipSync(Buffer.from(bundle!.data, 'base64')).toString('utf8'));
    expect(container.js).toBe('console.log("hi");');
    expect(container.css).toBe('body { color: red; }');
  });

  it('hashes the bytes the phone is about to run', async () => {
    const dir = buildDir({
      [REMOTE_UI_JS_FILE]: 'a',
      [REMOTE_UI_CSS_FILE]: 'b',
    });
    const provider = new RemoteUiBundleProvider({ dir, version: '0.4.7', crypto });
    const bundle = await provider.getBundle();
    const raw = gunzipSync(Buffer.from(bundle!.data, 'base64'));
    expect(bundle!.hash).toBe(await sha256Hex(crypto, utf8(raw.toString('utf8'))));
    expect(bundle!.bytes).toBe(raw.length);
  });

  it('carries the version of the extension it belongs to', async () => {
    const dir = buildDir({ [REMOTE_UI_JS_FILE]: 'a', [REMOTE_UI_CSS_FILE]: 'b' });
    const provider = new RemoteUiBundleProvider({ dir, version: '1.2.3', crypto });
    expect((await provider.getBundle())?.version).toBe('1.2.3');
  });

  it('says so when the build is not there', async () => {
    const dir = buildDir({});
    const provider = new RemoteUiBundleProvider({ dir, version: '0.4.7', crypto });
    expect(await provider.getBundle()).toBeUndefined();
  });

  it('gives the phone the same bundle every time', async () => {
    const dir = buildDir({ [REMOTE_UI_JS_FILE]: 'a', [REMOTE_UI_CSS_FILE]: 'b' });
    const provider = new RemoteUiBundleProvider({ dir, version: '0.4.7', crypto });
    const first = await provider.getBundle();
    const second = await provider.getBundle();
    expect(second?.hash).toBe(first?.hash);
    expect(second?.data).toBe(first?.data);
  });

  it('tries again when the build was not there yet', async () => {
    // The build may be made after the extension has started: a failed read
    // is not kept, so that a phone that greets later gets the build that
    // is there now.
    const dir = buildDir({});
    const provider = new RemoteUiBundleProvider({ dir, version: '0.4.7', crypto });
    expect(await provider.getBundle()).toBeUndefined();
    fs.writeFileSync(path.join(dir, REMOTE_UI_JS_FILE), 'a', 'utf8');
    fs.writeFileSync(path.join(dir, REMOTE_UI_CSS_FILE), 'b', 'utf8');
    expect(await provider.getBundle()).toBeDefined();
  });
});
