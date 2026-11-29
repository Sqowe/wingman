// @vitest-environment node
/**
 * What the phone keeps — the rules every store follows, shown on the one in
 * memory. The IndexedDB store follows them in the browser; it is checked on
 * a real phone (design doc §12, manual).
 */

import { describe, expect, it } from 'vitest';
import { KEPT_UIS, MemoryStore, keptUis } from './storage';

const ui = (hash: string, usedAt: number) => ({ hash, bytes: new Uint8Array([1]), usedAt });

describe("the phone's store", () => {
  it(`keeps the ${KEPT_UIS} UIs used last`, async () => {
    const store = new MemoryStore();
    await store.putUi(ui('a', 1));
    await store.putUi(ui('b', 2));
    await store.putUi(ui('c', 3));

    expect(await store.ui('a')).toBeUndefined();
    expect((await store.latestUi())?.hash).toBe('c');
    expect(await store.ui('b')).toBeDefined();
  });

  it('keeps a UI that was used again', async () => {
    const store = new MemoryStore();
    await store.putUi(ui('a', 1));
    await store.putUi(ui('b', 2));
    await store.putUi(ui('a', 3));
    await store.putUi(ui('c', 4));

    expect(await store.ui('a')).toBeDefined();
    expect(await store.ui('b')).toBeUndefined();
  });

  it('does not let a write that arrives late push a newer UI out', async () => {
    const store = new MemoryStore();
    await store.putUi(ui('a', 3));
    await store.putUi(ui('b', 2));

    await store.putUi(ui('c', 1));

    expect(await store.ui('c')).toBeUndefined();
    expect(await store.ui('a')).toBeDefined();
    expect(await store.ui('b')).toBeDefined();
  });

  it('chooses the same way for every store', () => {
    const kept = keptUis([ui('a', 1), ui('b', 2)], ui('c', 3)).map((one) => one.hash);
    expect(kept).toEqual(['c', 'b']);
    // A UI kept again replaces its own copy rather than taking a second place.
    expect(keptUis([ui('a', 1), ui('b', 2)], ui('a', 3)).map((one) => one.hash)).toEqual([
      'a',
      'b',
    ]);
  });

  it('lets a UI go', async () => {
    const store = new MemoryStore();
    await store.putUi(ui('a', 1));

    await store.deleteUi('a');

    expect(await store.latestUi()).toBeUndefined();
  });

  it('keeps one pairing, and forgets it', async () => {
    const store = new MemoryStore();
    const key = { type: 'secret', algorithm: { name: 'HKDF' }, extractable: false, usages: ['deriveBits'] };
    await store.setPairing({ machine: 'm', deviceId: 'd1', key, pairedAt: 1 });
    await store.setPairing({ machine: 'm', deviceId: 'd2', key, pairedAt: 2 });

    expect((await store.pairing())?.deviceId).toBe('d2');
    await store.clearPairing();
    expect(await store.pairing()).toBeUndefined();
  });
});
