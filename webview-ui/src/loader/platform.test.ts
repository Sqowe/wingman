// @vitest-environment node
/**
 * What the loader needs from the browser: unpacking with a bound, running
 * the UI's files, the phone's name.
 */

import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { browserGunzip, guessDeviceName, runUi, type UiTarget } from './platform';

describe("the browser's gunzip", () => {
  it('unpacks what was packed', async () => {
    const text = 'the phone page '.repeat(1000);
    const packed = new Uint8Array(gzipSync(Buffer.from(text)));

    const bytes = await browserGunzip(packed, 1_000_000);

    expect(new TextDecoder().decode(bytes)).toBe(text);
  });

  it('stops at the bound, however small the stream is', async () => {
    const packed = new Uint8Array(gzipSync(new Uint8Array(4 * 1024 * 1024)));

    await expect(browserGunzip(packed, 1000)).rejects.toThrow(/more than 1000 bytes/);
  });

  it('refuses what is not gzip', async () => {
    await expect(browserGunzip(new TextEncoder().encode('plain'), 1000)).rejects.toThrow();
  });
});

describe('running the UI', () => {
  it('adds the style before the script, each from a blob URL', async () => {
    const added: string[] = [];
    const target: UiTarget = {
      addStyle: (url) => added.push(`style ${url}`),
      addScript: async (url) => {
        added.push(`script ${url}`);
      },
      createUrl: (blob) => `blob:${blob.type}`,
    };

    await runUi({ js: 'x();', css: 'body{}' }, target);

    expect(added).toEqual(['style blob:text/css', 'script blob:text/javascript']);
  });

  it('adds no stylesheet for a UI without one', async () => {
    const added: string[] = [];
    await runUi(
      { js: 'x();', css: '' },
      {
        addStyle: (url) => added.push(url),
        addScript: async () => undefined,
        createUrl: () => 'blob:x',
      },
    );

    expect(added).toEqual([]);
  });
});

describe("the phone's name", () => {
  const cases: Array<[string, string, number?]> = [
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'iPhone Safari',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
      'iPhone Chrome',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'iPad Safari',
      5,
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Mac Safari',
      0,
    ],
    [
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      'Android phone Chrome',
    ],
    [
      'Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
      'Android phone Firefox',
    ],
    ['something else entirely', 'Phone'],
  ];

  it.each(cases)('names %s', (ua, name, touch) => {
    expect(guessDeviceName(ua, touch ?? 0)).toBe(name);
  });
});
