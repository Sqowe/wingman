/**
 * Unit tests for the pairing QR code.
 *
 * The matrix travels to the webview as plain data, so what matters is that
 * it is square, that it holds the right number of rows, and that the
 * encoding is the one the webview draws: '0' for a light module and '1' for
 * a dark one.
 *
 * And — the test that matters most — that the matrix **decodes back** to the
 * link it was made from. A matrix that is transposed, or indexed the wrong
 * way round, would pass every other test here and leave every phone unable
 * to scan the code.
 */

import { describe, it, expect } from 'vitest';
import jsQR from 'jsqr';
import { qrMatrix, type QrMatrix } from './qr';

/**
 * The matrix as an image a decoder can read.
 *
 * The quiet zone is four modules wide — as the standard asks — and every
 * module is a square of `scale` pixels, so that the decoder sees sharp
 * edges.
 */
function rasterize(matrix: QrMatrix, scale = 4, quiet = 4): {
  data: Uint8ClampedArray;
  size: number;
} {
  const size = (matrix.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (matrix.rows[y]?.[x] !== '1') continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const px = ((y + quiet) * scale + dy) * size + ((x + quiet) * scale + dx);
          data[px * 4] = 0;
          data[px * 4 + 1] = 0;
          data[px * 4 + 2] = 0;
          data[px * 4 + 3] = 255;
        }
      }
    }
  }
  return { data, size };
}

/** Decode a matrix, the way a phone's camera would. */
function decode(matrix: QrMatrix): string | null {
  const { data, size } = rasterize(matrix);
  return jsQR(data, size, size)?.data ?? null;
}

const LINK = 'https://relay.example.com/pair#m=machine-1&s=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('qrMatrix', () => {
  it('is square, and every row is as long as the matrix is wide', () => {
    const matrix = qrMatrix('https://relay.example.com/pair#m=machine-1&s=abc');
    expect(matrix.size).toBeGreaterThan(20);
    expect(matrix.rows).toHaveLength(matrix.size);
    for (const row of matrix.rows) {
      expect(row).toHaveLength(matrix.size);
    }
  });

  it('holds nothing but 0 and 1', () => {
    const matrix = qrMatrix('https://relay.example.com/pair#m=machine-1&s=abc');
    for (const row of matrix.rows) {
      expect(row).toMatch(/^[01]+$/);
    }
  });

  it('draws the three finder patterns, so the matrix is a QR code', () => {
    const matrix = qrMatrix('https://relay.example.com/pair#m=machine-1&s=abc');
    // The finder pattern is a 7×7 square with a ring: the top-left corner
    // is dark, the module next to it is light, and the one inside is dark.
    const at = (x: number, y: number): string => matrix.rows[y]?.[x] ?? '';
    expect(at(0, 0)).toBe('1');
    expect(at(1, 1)).toBe('0');
    expect(at(3, 3)).toBe('1');
    // The other two corners carry the same pattern: top-right and
    // bottom-left.
    expect(at(matrix.size - 1, 0)).toBe('1');
    expect(at(0, matrix.size - 1)).toBe('1');
  });

  it('grows with the text, so a long link is still readable', () => {
    const short = qrMatrix('https://a.example/pair#m=m&s=AAAA');
    const long = qrMatrix(
      `https://relay.example.com/pair#m=machine-1&s=${'A'.repeat(43)}`,
    );
    expect(long.size).toBeGreaterThanOrEqual(short.size);
  });

  it('carries the text — the same text gives the same matrix', () => {
    const text = 'https://relay.example.com/pair#m=machine-1&s=abc';
    expect(qrMatrix(text).rows).toEqual(qrMatrix(text).rows);
    expect(qrMatrix(text).rows).not.toEqual(qrMatrix(`${text}x`).rows);
  });

  it('decodes back to the link it was made from', () => {
    // The round trip that matters: what the phone's camera reads is the link
    // the QR code was made of — the secret in the fragment and nothing
    // else.
    expect(decode(qrMatrix(LINK))).toBe(LINK);
  });

  it('decodes back a link with the machine id and the secret', () => {
    const link = 'https://relay.example.com/pair#m=machine-42&s=' + 'B'.repeat(43);
    expect(decode(qrMatrix(link))).toBe(link);
  });
});
