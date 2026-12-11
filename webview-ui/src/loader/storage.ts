/**
 * What the phone keeps: its pairing and the UI it was last given.
 *
 * Both live in IndexedDB. The **device key** is kept as a key object —
 * imported non-extractable (`importDeviceKey`), so the page's own code cannot
 * read it back out — and IndexedDB can hold such an object as it is. The
 * **UI** is kept as the container's bytes and checked against its hash
 * before every run (design doc §8.1, step 4).
 *
 * One computer per phone in v1: there is one pairing. It is kept under the
 * machine's id all the same, so that a phone paired with several computers
 * later needs no change to what is stored.
 *
 * The rest of the loader sees only {@link LoaderStore}; the tests give it a
 * store in memory.
 */

import type { RemoteCryptoKey } from '@sqowe/remote-protocol';

/** The phone's pairing with its computer. */
export interface StoredPairing {
  machine: string;
  deviceId: string;
  /** The device key — a non-extractable key object. */
  key: RemoteCryptoKey;
  /** When it was paired, epoch ms. */
  pairedAt: number;
}

/** A UI the phone was given. */
export interface StoredUi {
  /** SHA-256 of the container, hex. */
  hash: string;
  /** The container's bytes. */
  bytes: Uint8Array;
  /** When it was last run or kept, epoch ms. */
  usedAt: number;
}

/** What the loader keeps. */
export interface LoaderStore {
  pairing(): Promise<StoredPairing | undefined>;
  setPairing(pairing: StoredPairing): Promise<void>;
  clearPairing(): Promise<void>;
  /** The UI most recently kept or run. */
  latestUi(): Promise<StoredUi | undefined>;
  ui(hash: string): Promise<StoredUi | undefined>;
  /** Keep a UI; the oldest beyond {@link KEPT_UIS} are let go. */
  putUi(ui: StoredUi): Promise<void>;
  /** Let a UI go — one that no longer matches its hash. */
  deleteUi(hash: string): Promise<void>;
}

/**
 * How many UIs are kept.
 *
 * Two: two windows of one computer can run two versions of the extension
 * for a while — an update that one window has not been reloaded for — and a
 * page that moves between them should not fetch the UI every time.
 */
export const KEPT_UIS = 2;

/**
 * The UIs to keep when `incoming` is kept among `stored`: the
 * {@link KEPT_UIS} used last. The incoming one replaces a copy of itself; it
 * is not kept when it is older than all of those — a write that arrives late
 * does not push a newer UI out.
 */
export function keptUis(stored: readonly StoredUi[], incoming: StoredUi): StoredUi[] {
  return [incoming, ...stored.filter((other) => other.hash !== incoming.hash)]
    .sort((a, b) => b.usedAt - a.usedAt)
    .slice(0, KEPT_UIS);
}

const DB_NAME = 'wingman';
const DB_VERSION = 1;
const PAIRINGS = 'pairings';
const UIS = 'uis';

/** IndexedDB, behind {@link LoaderStore}. */
export class IndexedDbStore implements LoaderStore {
  private _db: Promise<IDBDatabase> | undefined;

  constructor(private readonly _factory: IDBFactory = indexedDB) {}

  public async pairing(): Promise<StoredPairing | undefined> {
    const all = await this._all<StoredPairing>(PAIRINGS);
    return all[0];
  }

  public async setPairing(pairing: StoredPairing): Promise<void> {
    // One computer per phone: a new pairing replaces the old one.
    await this._write(PAIRINGS, (store) => {
      store.clear();
      store.put(pairing, pairing.machine);
    });
  }

  public async clearPairing(): Promise<void> {
    await this._write(PAIRINGS, (store) => {
      store.clear();
    });
  }

  public async latestUi(): Promise<StoredUi | undefined> {
    const all = await this._all<StoredUi>(UIS);
    return all.sort((a, b) => b.usedAt - a.usedAt)[0];
  }

  public async ui(hash: string): Promise<StoredUi | undefined> {
    const all = await this._all<StoredUi>(UIS);
    return all.find((ui) => ui.hash === hash);
  }

  public async putUi(ui: StoredUi): Promise<void> {
    // The read, the choice and the writes are one transaction: IndexedDB
    // runs two writing transactions on a store one after the other, so two
    // UIs kept at the same moment cannot both choose from the same stale
    // list and leave more than KEPT_UIS behind.
    const db = await this._open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(UIS, 'readwrite');
      const store = transaction.objectStore(UIS);
      const request = store.getAll();
      request.onsuccess = () => {
        const all = request.result as StoredUi[];
        const kept = keptUis(all, ui);
        for (const old of all) {
          if (!kept.some((one) => one.hash === old.hash)) store.delete(old.hash);
        }
        if (kept.some((one) => one.hash === ui.hash)) store.put(ui, ui.hash);
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write aborted'));
    });
  }


  public async deleteUi(hash: string): Promise<void> {
    await this._write(UIS, (store) => {
      store.delete(hash);
    });
  }

  private _open(): Promise<IDBDatabase> {
    this._db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this._factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PAIRINGS)) db.createObjectStore(PAIRINGS);
        if (!db.objectStoreNames.contains(UIS)) db.createObjectStore(UIS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB did not open'));
      request.onblocked = () => reject(new Error('IndexedDB is held by another page'));
    });
    // A failed open is not kept: the next call tries again.
    this._db.catch(() => {
      this._db = undefined;
    });
    return this._db;
  }

  private async _all<T>(name: string): Promise<T[]> {
    const db = await this._open();
    return new Promise<T[]>((resolve, reject) => {
      const request = db.transaction(name, 'readonly').objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result as T[]);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
    });
  }

  private async _write(name: string, change: (store: IDBObjectStore) => void): Promise<void> {
    const db = await this._open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(name, 'readwrite');
      change(transaction.objectStore(name));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write aborted'));
    });
  }
}

/** A store in memory — for the tests, and for a page whose IndexedDB is gone. */
export class MemoryStore implements LoaderStore {
  private _pairing: StoredPairing | undefined;
  private readonly _uis = new Map<string, StoredUi>();

  public async pairing(): Promise<StoredPairing | undefined> {
    return this._pairing;
  }

  public async setPairing(pairing: StoredPairing): Promise<void> {
    this._pairing = pairing;
  }

  public async clearPairing(): Promise<void> {
    this._pairing = undefined;
  }

  public async latestUi(): Promise<StoredUi | undefined> {
    return [...this._uis.values()].sort((a, b) => b.usedAt - a.usedAt)[0];
  }

  public async ui(hash: string): Promise<StoredUi | undefined> {
    return this._uis.get(hash);
  }

  public async putUi(ui: StoredUi): Promise<void> {
    const kept = keptUis([...this._uis.values()], ui);
    this._uis.clear();
    for (const one of kept) this._uis.set(one.hash, one);
  }


  public async deleteUi(hash: string): Promise<void> {
    this._uis.delete(hash);
  }
}
