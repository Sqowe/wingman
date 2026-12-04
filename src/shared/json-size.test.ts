/**
 * Tests for the shared JSON sizing — the bound every limit is counted in.
 *
 * The size has to be **conservative**: a bound that is a little too large
 * is the safe kind, and a bound that is too small is not a bound at all
 * (§6.3).
 */

import { describe, expect, it } from 'vitest';
import { sizeOfJson, sizeOfString, sizeOfStringBody } from './json-size';

describe('the JSON sizing', () => {
  it('counts the bytes of the text, not the characters', () => {
    // A Chinese character is three bytes in UTF-8 and one in UTF-16.
    expect(sizeOfString('汉')).toBeGreaterThan(sizeOfString('a'));
    expect(sizeOfString('汉')).toBeGreaterThanOrEqual(5);
  });

  it('counts the quotes around a string', () => {
    expect(sizeOfString('')).toBe(2);
    expect(sizeOfStringBody('')).toBe(0);
  });

  it('counts the escaping of a quote and a backslash', () => {
    expect(sizeOfString('"')).toBeGreaterThan(sizeOfString('a'));
    expect(sizeOfString('\\')).toBeGreaterThan(sizeOfString('a'));
  });

  it('counts a control character as the JSON writes it', () => {
    // A newline is two bytes in the JSON (`\n`), and a control character
    // six (`\u00xx`).
    expect(sizeOfString('\n')).toBeGreaterThanOrEqual(4);
    expect(sizeOfString('')).toBeGreaterThanOrEqual(8);
  });

  it('counts a surrogate on its own as the JSON writes it', () => {
    // A lone surrogate is not a character: the JSON writes it as
    // `\ud800` — six bytes — where the encoder counts three.
    expect(sizeOfString('\ud800')).toBeGreaterThanOrEqual(8);
    expect(sizeOfString('\ud800')).toBeGreaterThan(sizeOfString('a'));
  });

  it('charges a number what its longest form may cost', () => {
    // A number in the exponent form is longer than a short one, and the
    // bound has to cover the longest.
    expect(sizeOfJson(1e-300)).toBeGreaterThanOrEqual(20);
    expect(sizeOfJson(1)).toBeGreaterThanOrEqual(20);
  });

  it('counts the keys of an object', () => {
    const withKey = sizeOfJson({ aLongKey: 1 });
    const without = sizeOfJson({ a: 1 });
    expect(withKey).toBeGreaterThan(without);
  });

  it('never counts a string as smaller than its JSON is', () => {
    // The count is a bound: it may be generous, never short.
    const samples = [
      '',
      'plain ascii',
      'quote " and backslash \\',
      'line\nbreak\ttab\u0001',
      'кириллица',
      '汉字和标点。',
      'emoji 😀👍🏽',
      '\ud800 lone high',
      'lone low \udc00',
      'x'.repeat(10_000),
    ];
    for (const text of samples) {
      const real = Buffer.byteLength(JSON.stringify(text), 'utf8');
      expect(sizeOfString(text), JSON.stringify(text).slice(0, 40)).toBeGreaterThanOrEqual(real);
      // Generous, not wild: a control character is the only thing counted
      // at more than its JSON.
      expect(sizeOfString(text)).toBeLessThanOrEqual(real + 6 * text.length);
    }
  });

  it('counts a plain text exactly', () => {
    for (const text of ['abc', 'кириллица', '汉字', '😀']) {
      expect(sizeOfString(text)).toBe(Buffer.byteLength(JSON.stringify(text), 'utf8'));
    }
  });
});
