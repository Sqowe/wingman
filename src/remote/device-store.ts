/**
 * The device list — the phones paired with this machine.
 *
 * The list belongs to the **machine**, not to a window: a phone paired with
 * one window is paired with the computer, and every window announces the
 * same list to the relay (design doc §5.2). So it lives in the secret
 * storage, which every window of the profile shares, and the windows learn
 * about a change through the secret storage's change event.
 *
 * ## Why the key is in a secret of its own
 *
 * The secret storage has no compare-and-swap, and the list is shared by
 * every window: two windows that change it at the same moment can overwrite
 * each other's work. A whole-array write is the danger — a window that
 * writes a list it read a moment ago restores whatever was revoked since.
 *
 * So the **key** — the one secret a phone has — lives in a secret of its
 * own, and the list holds only the metadata:
 *
 *  - `sqoweWingman.remote.devices` — the metadata: id, name, when it was
 *    paired, when it was last seen. **No key.**
 *  - `sqoweWingman.remote.device.<id>` — the key, and nothing else.
 *
 * Now a revoked phone cannot come back by accident: only a **new pairing**
 * writes a key, and a revocation deletes it. A window that writes a stale
 * list may bring back the *name* of a revoked phone — and the relay would
 * admit an id whose key is gone, and the phone's handshake would fail. The
 * list is pruned on every read: an entry without a key is not a device.
 *
 * What can still be lost is a **newly paired** phone that another window's
 * write drops out of the list: the phone is paired and the relay does not
 * know it. The user pairs it again. That is recoverable; a revoked key
 * coming back is not, and it cannot happen.
 *
 * ## A revoked phone stays revoked
 *
 * Only {@link DeviceStore.add} writes a key, and it writes **fresh** ones: the
 * store makes the device's id and its key itself, inside the lock, and hands
 * them back. A caller cannot give it an id or a key, so nothing a caller
 * holds — a phone it read before a revocation, a pairing that was in flight
 * while the phone was revoked — can ever be written back. A revoked key is
 * gone for good, however long a window was asleep, with no list of removed
 * ids to keep and nothing for such a list to forget.
 *
 * ## The lock
 *
 * Two windows that change the list at the same moment are kept apart by a
 * lock in the extension's global storage (`store-lock.ts`). It is held for
 * the read, the change and the write — milliseconds — and nothing else.
 *
 * The module does not import `vscode`: it takes the calls it needs, so that
 * it can be tested without the extension-host runtime.
 */

import { randomBytes } from 'node:crypto';
import { StoreLock } from './store-lock';
import { isValidDeviceName } from '../shared/remote-messages';

/** How many bytes a device key is. */
export const REMOTE_DEVICE_KEY_BYTES = 32;

/** How many bytes a device id is, before base64url. */
const REMOTE_DEVICE_ID_BYTES = 16;

/** What a pairing knows about a phone before the store makes it a device. */
export interface NewDevice {
  /** The name the phone sent — the user may have edited it. */
  name: string;
  /** When it was paired, epoch milliseconds. */
  pairedAt: number;
}

/** How the device list is set up. */
export interface DeviceStoreOptions {
  /** Where the store's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/** A phone paired with this machine. */
export interface RemoteDevice {
  /** The device id the relay knows it by. */
  id: string;
  /** The name the phone sent — the user may have edited it. */
  name: string;
  /** When it was paired, epoch milliseconds. */
  pairedAt: number;
  /** When it was last seen, epoch milliseconds. Absent when it never was. */
  lastSeen?: number;
  /** The 32-byte device key, base64. */
  key: string;
}

/**
 * The part of VS Code's secret storage the device list needs.
 *
 * `vscode.SecretStorage` satisfies it structurally, and a test can supply
 * its own.
 */
export interface DeviceSecrets {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
  /**
   * Every key the secret storage holds for this extension.
   *
   * Newer VS Code versions have it; 1.82, the oldest this extension
   * supports, does not. Used only to forget **every** device key, including
   * one whose entry another window's stale write dropped from the list.
   */
  keys?(): Thenable<string[]>;
}

/** Where the device list's metadata is kept. */
export const DEVICES_SECRET_KEY = 'sqoweWingman.remote.devices';

/** The prefix every device's key is stored under. */
const DEVICE_SECRET_PREFIX = 'sqoweWingman.remote.device.';

/** Where one device's key is kept. */
export function deviceSecretKey(id: string): string {
  return `sqoweWingman.remote.device.${id}`;
}

/**
 * Whether a secret key belongs to a device.
 *
 * The list's metadata and the devices' keys are both part of the device
 * list, and a change to either of them has to reach the other windows: a
 * revocation deletes the key first and the metadata afterwards, so a window
 * that hears only about one of them would keep a revoked phone.
 */
export function isDeviceSecret(key: string): boolean {
  return key === DEVICES_SECRET_KEY || key.startsWith(DEVICE_SECRET_PREFIX);
}

/** The store could not be read, and must not be written over. */
export class DeviceStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeviceStoreError';
  }
}

/** One entry of the metadata list. */
interface DeviceEntry {
  id: string;
  name: string;
  pairedAt: number;
  lastSeen?: number;
}

/**
 * The device list, in the secret storage.
 */
export class DeviceStore {
  private readonly _secrets: DeviceSecrets;
  /**
   * The lock that keeps the windows of a profile apart.
   *
   * Absent when the store has no directory of its own — then it is used by
   * one window only, and there is nobody to collide with.
   */
  private readonly _lock?: StoreLock;
  private readonly _listeners = new Set<(devices: RemoteDevice[]) => void>();
  private _cache?: RemoteDevice[];
  /**
   * True when the last read failed.
   *
   * The list is then **not** known, and it must not be written: a write
   * would replace whatever is stored with what this window happens to know,
   * and a transient failure of the secret storage would cost the user every
   * paired phone.
   */
  private _unavailable = false;
  /** The mutations, one after another. */
  private _chain: Promise<unknown> = Promise.resolve();

  /**
   * @param secrets where the list is kept.
   * @param lockDir the extension's global storage — the lock that keeps two
   *   windows from changing the list at the same moment.
   */
  constructor(secrets: DeviceSecrets, lockDir?: string, options: DeviceStoreOptions = {}) {
    this._secrets = secrets;
    if (lockDir) {
      this._lock = new StoreLock(lockDir, 'devices', options.log ? { log: options.log } : {});
    }
  }

  /** Whether the list could be read the last time it was asked for. */
  public get unavailable(): boolean {
    return this._unavailable;
  }

  /**
   * The devices, newest last.
   *
   * Throws when the store could not be read: an empty list would be a lie,
   * and a caller that acted on it would announce an empty device list to the
   * relay — which drops every paired phone.
   *
   * The read goes through the **same queue** as the mutations: a read that
   * started before a change and finished after it must not publish its older
   * result over the newer one — the relay would be told about phones that
   * are not paired any more, and would drop the ones that are.
   */
  public async list(): Promise<RemoteDevice[]> {
    // The cache is only trusted while the store is **known to be readable**.
    // After a failed reload the cached list is stale — a revoked phone may be
    // in it — and a caller that went on trusting it would announce a phone
    // that is not paired.
    if (this._cache && !this._unavailable) return [...this._cache];
    return this._enqueue(async () => {
      if (this._cache && !this._unavailable) return [...this._cache];
      const read = await this._read();
      this._cache = read.devices;
      return [...read.devices];
    });
  }

  /**
   * Read the list.
   *
   * An entry whose key is gone is **pruned**: the phone was revoked, and a
   * stale write of the list must not bring it back.
   */
  private async _read(): Promise<{ devices: RemoteDevice[] }> {
    // One boundary for the whole read: the metadata **and** every device's
    // key. A failure in the middle must leave the store marked unavailable,
    // or a caller would go on trusting a list it could not refresh.
    try {
      const entries = await this._readEntries();
      const devices: RemoteDevice[] = [];
      for (const entry of entries) {
        const key = await this._secrets.get(deviceSecretKey(entry.id));
        if (!key) continue; // revoked: the key is gone
        if (decodedLength(key) !== REMOTE_DEVICE_KEY_BYTES) continue;
        devices.push({
          id: entry.id,
          name: entry.name,
          pairedAt: entry.pairedAt,
          ...(entry.lastSeen !== undefined ? { lastSeen: entry.lastSeen } : {}),
          key,
        });
      }
      this._unavailable = false;
      return { devices };
    } catch (err) {
      this._unavailable = true;
      if (err instanceof DeviceStoreError) throw err;
      throw new DeviceStoreError(`the device list could not be read: ${String(err)}`);
    }
  }

  /** The metadata list, as it is stored. */
  private async _readEntries(): Promise<DeviceEntry[]> {
    let text: string | undefined;
    try {
      text = await this._secrets.get(DEVICES_SECRET_KEY);
    } catch (err) {
      throw new DeviceStoreError(`the device list could not be read: ${String(err)}`);
    }
    if (text === undefined || text === '') return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A list that is not JSON cannot be used. It is **not** treated as an
      // empty list: writing over it would destroy whatever it was.
      throw new DeviceStoreError('the device list could not be read: it is not JSON');
    }
    if (!Array.isArray(parsed)) {
      throw new DeviceStoreError('the device list could not be read: it is not a list');
    }
    const entries: DeviceEntry[] = [];
    for (const entry of parsed) {
      const read = readEntry(entry);
      if (read !== null) entries.push(read);
    }
    return entries;
  }

  /**
   * Store a phone that has **just been paired**, and return it.
   *
   * The store makes the device's **id and key itself**, inside the lock, and
   * the caller hands them to the phone. That is what keeps a revoked phone
   * revoked: no caller can pass an id or a key in, so nothing it holds — a
   * phone read before a revocation, a pairing in flight while the phone was
   * revoked — is ever written back. Every addition is a new device.
   *
   * The key is written **before** the list: a phone that is announced but has
   * no key is a phone the relay admits and then refuses.
   */
  public async add(device: NewDevice): Promise<RemoteDevice> {
    // The device is checked **before** anything is written.
    if (!isValidNewDevice(device)) {
      throw new DeviceStoreError('the device is not a valid device');
    }
    let made: RemoteDevice | undefined;
    const stored = await this._mutate(
      async (entries) => {
        made = await this._fresh(entries, device);
        // The fence again, immediately before the key is written.
        this._fence();
        await this._secrets.store(deviceSecretKey(made.id), made.key);
        return [
          ...entries,
          { id: made.id, name: made.name, pairedAt: made.pairedAt },
        ];
      },
      // Inside the lock: the device has to be in the list that was written.
      // A pairing the list does not know about is a phone the relay will not
      // admit, and the user would be told it was paired.
      async () => (await this._read()).devices.some((d) => d.id === made?.id),
    );
    if (!stored || !made) {
      throw new DeviceStoreError('the device could not be stored');
    }
    return made;
  }

  /**
   * A new device's id and key.
   *
   * The id is random and checked against the list and the stored keys: 16
   * random bytes do not collide, and the check makes it certain.
   */
  private async _fresh(entries: DeviceEntry[], device: NewDevice): Promise<RemoteDevice> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = randomBytes(REMOTE_DEVICE_ID_BYTES).toString('base64url');
      if (entries.some((e) => e.id === id)) continue;
      if ((await this._secrets.get(deviceSecretKey(id))) !== undefined) continue;
      return {
        id,
        name: device.name,
        pairedAt: device.pairedAt,
        key: randomBytes(REMOTE_DEVICE_KEY_BYTES).toString('base64'),
      };
    }
    throw new DeviceStoreError('no fresh device id could be made');
  }

  /**
   * Remove a device. Returns whether it was there.
   *
   * The key is deleted **first**, and nothing can bring it back: only
   * {@link add} writes a key, and it always makes a new one. A stale write of
   * the list may leave the phone's name behind; the phone itself is gone.
   */
  public async remove(id: string): Promise<boolean> {
    let removed = false;
    await this._mutate(async (entries) => {
      removed = entries.some((e) => e.id === id);
      // The fence again, immediately before the key is deleted.
      this._fence();
      await this._secrets.delete(deviceSecretKey(id));
      return entries.filter((e) => e.id !== id);
    });
    return removed;
  }

  /**
   * Record that a device was seen.
   *
   * A device that is not in the list is **not** added, and a device whose
   * key is gone is not touched: a "last seen" must never bring back a phone
   * the user revoked.
   */
  public async touch(id: string, when: number): Promise<void> {
    await this._mutate(async (entries) => {
      if (!entries.some((e) => e.id === id)) return entries;
      const key = await this._secrets.get(deviceSecretKey(id));
      if (!key) return entries;
      return entries.map((e) => (e.id === id ? { ...e, lastSeen: when } : e));
    });
  }

  /**
   * The ids of the paired devices, from the cache.
   *
   * Synchronous, because the relay client announces the list on every
   * connection and cannot wait for a promise in the middle of a socket
   * handler. The cache is kept up to date by every write, and by
   * {@link reload} when another window changes the list.
   *
   * An **empty** cache means "not known", not "no devices": the caller must
   * have read the list at least once — the manager reads it before every
   * start, and announces nothing while {@link unavailable} is true.
   */
  public cachedIds(): string[] {
    // An empty list when the store is not readable: the ids of a list this
    // window no longer knows must not be announced.
    if (this._unavailable) return [];
    return (this._cache ?? []).map((d) => d.id);
  }

  /**
   * Watch the list.
   *
   * The list is shared between the windows of a profile, so a change made in
   * one window has to reach the others: the caller passes the secret
   * storage's change event in.
   */
  public onDidChange(listener: (devices: RemoteDevice[]) => void): { dispose(): void } {
    this._listeners.add(listener);
    return {
      dispose: () => {
        this._listeners.delete(listener);
      },
    };
  }

  /**
   * Forget the cached list, and read it again.
   *
   * The caller uses this when the secret storage says something changed —
   * another window paired or revoked a phone.
   */
  public async reload(): Promise<RemoteDevice[]> {
    // Through the queue, like every other publication: a reload that
    // started before a change and finished after it must not publish its
    // older result over the newer one.
    return this._enqueue(async () => {
      const read = await this._read();
      this._cache = read.devices;
      this._notify(read.devices);
      return [...read.devices];
    });
  }

  /**
   * Forget the cached list **without** reading it.
   *
   * For a change that arrives while Remote Control is off: nothing is read
   * then, but the cache must not outlive the change — the list is read afresh
   * when it is next needed.
   *
   * Through the queue: a read that is under way must not publish its result
   * over the forgetting.
   */
  public invalidate(): Promise<void> {
    return this._enqueue(async () => {
      this._cache = undefined;
    });
  }

  /**
   * Forget every paired phone: every key, and the list.
   *
   * What the master switch's **Forget paired devices** does. Returns how
   * many phones the list held.
   *
   * The keys of the phones in the list are deleted, and — where the secret
   * storage can list its keys — every other device key as well: a stale
   * write by another window can drop a phone's entry and leave its key
   * behind, and "forget" must not leave a key that nobody can see.
   */
  public async clear(): Promise<number> {
    let count = 0;
    await this._mutate(async (entries) => {
      count = entries.length;
      const ids = new Set(entries.map((e) => e.id));
      for (const id of await this._keysOnRecord()) ids.add(id);
      for (const id of ids) {
        // The fence before every write, as everywhere else.
        this._fence();
        await this._secrets.delete(deviceSecretKey(id));
      }
      return [];
    });
    return count;
  }

  /**
   * The ids of every device key the secret storage holds — or none, where it
   * cannot list its keys.
   *
   * A storage that cannot list them is not a failure: the keys of the phones
   * in the list are deleted either way.
   */
  private async _keysOnRecord(): Promise<string[]> {
    if (typeof this._secrets.keys !== 'function') return [];
    let keys: string[];
    try {
      keys = await this._secrets.keys();
    } catch {
      return [];
    }
    return keys
      .filter((key) => key.startsWith(DEVICE_SECRET_PREFIX))
      .map((key) => key.slice(DEVICE_SECRET_PREFIX.length))
      .filter((id) => id !== '');
  }

  /**
   * Apply a change to the list, and write it back.
   *
   * The list is read immediately before the write, and the change is a
   * delta — so a change made by another window in the meantime is kept.
   */
  private async _mutate(
    change: (entries: DeviceEntry[]) => Promise<DeviceEntry[]>,
    /** A check that runs inside the lock, after the write. */
    verify?: () => Promise<boolean>,
  ): Promise<boolean> {
    return this._enqueue(async () => {
      // The lock is what keeps two windows from writing over each other:
      // the secret storage has no compare-and-swap, and the list is one
      // secret. It is held for the read, the change, the write **and the
      // check** — and for nothing else.
      await this._lock?.acquire();
      let stored = true;
      try {
        // **Fencing.** The lock may have been taken over — the secret
        // storage is slow, and another window may have taken a lock it
        // believed abandoned. A lock that is not ours any more must not be
        // written through: the write would overwrite whatever the new
        // holder has written since. The check is **before every write**, the
        // device's key included.
        this._fence();
        const entries = await this._readEntries();
        const next = await change(entries);
        this._fence();
        await this._secrets.store(DEVICES_SECRET_KEY, JSON.stringify(next));
        if (verify) stored = await verify();
        if (stored) {
          // The snapshot is read and published **inside the lock**: another
          // window that writes between the write and the read must not have
          // its newer list overwritten by this older one.
          const read = await this._read();
          this._cache = read.devices;
          this._notify(read.devices);
        }
        return stored;
      } catch (err) {
        // The change did not finish. The list is **not known**: the key may
        // have been deleted and the metadata not written, or the other way
        // round. The cache must not be served — it may hold a phone that is
        // no longer paired — and the store is marked unavailable until a
        // read succeeds.
        this._unavailable = true;
        this._cache = undefined;
        throw err instanceof DeviceStoreError
          ? err
          : new DeviceStoreError(`the device list could not be changed: ${String(err)}`);
      } finally {
        this._lock?.release();
      }
    });
  }

  /**
   * The lock must still be ours.
   *
   * A lock that was taken over is not a lock, and a window that notices has
   * not written anything yet.
   */
  private _fence(): void {
    if (this._lock && !this._lock.owns()) {
      throw new DeviceStoreError('the device list is locked by another window');
    }
  }

  /** Run the mutations one after another. */
  private _enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this._chain.then(task, task);
    this._chain = run.catch(() => undefined);
    return run;
  }

  private _notify(devices: RemoteDevice[]): void {
    for (const listener of [...this._listeners]) {
      try {
        listener([...devices]);
      } catch {
        // A listener that throws must not stop the others.
      }
    }
  }
}

/**
 * Whether a new device may be stored: a name that is a name, and a date that
 * is a date. Refused **before** anything is written.
 */
function isValidNewDevice(device: NewDevice): boolean {
  // The same rule the pairing request is read with: a name that could
  // rearrange the dialogs it is shown in is not stored.
  if (!isValidDeviceName(device.name)) return false;
  return typeof device.pairedAt === 'number' && Number.isFinite(device.pairedAt);
}

/**
 * Read one entry of the stored list.
 *
 * Returns null for anything that is not a device: a device without a name
 * or without a date cannot be shown, and one with an id that is not an id
 * would be a key the store cannot address.
 */
function readEntry(entry: unknown): DeviceEntry | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const id = record['id'];
  const name = record['name'];
  const pairedAt = record['pairedAt'];
  if (typeof id !== 'string' || id === '' || id.length > 128) return null;
  // The same rule as for a name that arrives: a stored name reaches the same
  // dialogs, and a damaged or older list must not get round the rule.
  if (!isValidDeviceName(name)) return null;
  if (typeof pairedAt !== 'number' || !Number.isFinite(pairedAt)) return null;
  const lastSeen = record['lastSeen'];
  return {
    id,
    name,
    pairedAt,
    ...(typeof lastSeen === 'number' && Number.isFinite(lastSeen) ? { lastSeen } : {}),
  };
}

/**
 * How many bytes a base64 string carries — or -1 when it is not base64.
 *
 * The padding is counted rather than the string's length: the number of
 * base64 characters is not the number of bytes.
 */
function decodedLength(base64: string): number {
  if (base64.length === 0 || base64.length % 4 !== 0) return -1;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return -1;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}
