/**
 * What push needs to keep: the machine's VAPID key pair, and each phone's
 * push subscription (design doc §9).
 *
 * Both are the **machine's**, like the device list: every window of the
 * profile sends from the same key pair, to the same subscriptions. So they
 * live in the secret storage, which every window shares.
 *
 *  - `sqoweWingman.remote.push.vapid` — the key pair, made once per machine.
 *    The public key is what a browser subscribes with; a subscription made
 *    for one key pair is useless with another.
 *  - `sqoweWingman.remote.push.sub.<deviceId>` — one phone's subscription,
 *    with the public key it was made for. **A secret of its own** per phone,
 *    for the reason the device keys have one (`device-store.ts`): the secret
 *    storage has no compare-and-swap, and a list that two windows write at
 *    once loses one of the writes.
 *
 * ## The key pair is made once
 *
 * Two windows that both find no key pair at the same moment would each make
 * one, and the phones would subscribe to whichever came last — and then be
 * sent from the other. So the key pair is made **inside a lock**
 * (`store-lock.ts`, the one the device list uses, under its own name), and
 * the storage is read again inside the lock before anything is made.
 *
 * ## Every change is made under the lock
 *
 * The secret storage has no compare-and-swap, so a "read, decide, delete"
 * that runs beside another window's write can delete what that window just
 * wrote. Every change — making the key pair, keeping a subscription,
 * deleting one, tidying away one that is no longer valid, forgetting
 * everything — runs in this window's queue **and** under the windows' lock,
 * and reads what it decides on inside it, immediately before it writes.
 *
 * ## A subscription belongs to a paired phone
 *
 * A subscription is kept only while the phone's **device key** is: a phone
 * that was revoked must not be sent to, and must not get its subscription
 * back from a write that was under way while it was revoked. So the device
 * key is checked before a subscription is written, checked **again after**
 * — a revocation in between deletes what was just written — and checked on
 * every read. Revoking a phone deletes its subscription too (the caller does
 * that, with the device).
 *
 * The module does not import `vscode`, so it can be tested without the
 * extension-host runtime.
 */

import { generateVAPIDKeys } from 'web-push';
import { StoreLock } from './store-lock';
import { deviceSecretKey, type DeviceSecrets } from './device-store';
import { parsePushSubscription, type PushSubscriptionRecord } from './push-subscription';

/** Where the machine's VAPID key pair is kept. */
export const PUSH_VAPID_SECRET_KEY = 'sqoweWingman.remote.push.vapid';

/** The prefix every phone's subscription is kept under. */
const PUSH_SUBSCRIPTION_PREFIX = 'sqoweWingman.remote.push.sub.';

/** Where one phone's subscription is kept. */
export function pushSubscriptionSecretKey(deviceId: string): string {
  return `${PUSH_SUBSCRIPTION_PREFIX}${deviceId}`;
}

/** Whether a secret key belongs to push — a change another window made. */
export function isPushSecret(key: string): boolean {
  return key === PUSH_VAPID_SECRET_KEY || key.startsWith(PUSH_SUBSCRIPTION_PREFIX);
}

/** The machine's VAPID key pair, base64url, unpadded — `web-push`'s form. */
export interface VapidKeys {
  /** The uncompressed P-256 public key: 65 bytes. */
  publicKey: string;
  /** The private scalar: 32 bytes. */
  privateKey: string;
}

/** A phone's subscription, as it is kept. */
export interface StoredPushSubscription {
  deviceId: string;
  subscription: PushSubscriptionRecord;
  /** The VAPID public key the browser subscribed with. */
  vapidPublicKey: string;
  /** When the phone sent it, epoch ms. */
  updatedAt: number;
}

/** Push could not use what is stored, or could not store. */
export class PushStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushStoreError';
  }
}

/** How the store is set up. */
export interface PushStoreOptions {
  /** Where the store's own lines go — the extension's output channel. */
  log?: (line: string) => void;
  /** Makes a key pair — `web-push`'s by default; a test gives its own. */
  generateKeys?: () => VapidKeys;
  /** The clock — for `updatedAt`. */
  now?: () => number;
}

/** The longest stored subscription read back, in characters. */
const MAX_STORED_CHARS = 8_192;

/**
 * The machine's push keys and the phones' subscriptions, in the secret
 * storage.
 */
export class PushStore {
  private readonly _secrets: DeviceSecrets;
  private readonly _lock?: StoreLock;
  private readonly _log?: (line: string) => void;
  private readonly _generate: () => VapidKeys;
  private readonly _now: () => number;
  /** The key pair, once it is known. Dropped when another window changes it. */
  private _vapid?: VapidKeys;
  /**
   * Moves on with every {@link invalidate} and {@link clear}: a read that
   * started before them must not put what it read into the cache after.
   */
  private _epoch = 0;
  /** The changes, one after another — in this window; the lock keeps the windows apart. */
  private _chain: Promise<unknown> = Promise.resolve();

  /**
   * @param secrets the extension's secret storage.
   * @param lockDir the extension's global storage — where the lock that keeps
   *   the windows' changes apart lives. Without it the store is one window's
   *   alone.
   */
  constructor(secrets: DeviceSecrets, lockDir?: string, options: PushStoreOptions = {}) {
    this._secrets = secrets;
    this._log = options.log;
    this._generate = options.generateKeys ?? (() => generateVAPIDKeys());
    this._now = options.now ?? Date.now;
    if (lockDir) {
      this._lock = new StoreLock(lockDir, 'push', options.log ? { log: options.log } : {});
    }
  }

  /**
   * The machine's key pair — made, once, if there is none.
   *
   * Throws when the storage cannot be read or written: a key pair that was
   * made and not kept would be one the phones subscribe to and are never
   * sent from.
   */
  public async vapidKeys(): Promise<VapidKeys> {
    if (this._vapid) return this._vapid;
    return this._locked(async () => {
      const epoch = this._epoch;
      // Read again inside the lock: another window — or an earlier call in
      // this one — may have made it meanwhile.
      const stored = await this._readVapid();
      if (stored) return this._remember(stored, epoch);
      const made = this._generate();
      if (!isVapidKeys(made)) throw new PushStoreError('the key pair that was made is not one');
      this._fence();
      try {
        await this._secrets.store(PUSH_VAPID_SECRET_KEY, JSON.stringify(made));
      } catch (err) {
        throw new PushStoreError(`the push key pair could not be kept: ${String(err)}`);
      }
      this._log?.('[remote] made the push key pair of this machine');
      return this._remember({ publicKey: made.publicKey, privateKey: made.privateKey }, epoch);
    });
  }

  /** The key pair, if one is stored — nothing is made. */
  public async existingVapidKeys(): Promise<VapidKeys | undefined> {
    if (this._vapid) return this._vapid;
    const epoch = this._epoch;
    const read = await this._readVapid();
    return read ? this._remember(read, epoch) : undefined;
  }

  /** Forget the cached key pair — another window changed or deleted it. */
  public invalidate(): void {
    this._epoch += 1;
    this._vapid = undefined;
  }

  /** Cache a key pair — unless the cache was dropped since the read began. */
  private _remember(keys: VapidKeys, epoch: number): VapidKeys {
    if (epoch === this._epoch) this._vapid = keys;
    return keys;
  }

  /**
   * The stored key pair. Undefined when there is none; throws when the
   * storage cannot be read, or holds something that is not a key pair —
   * which is **not** "none": making a new one would leave every phone
   * subscribed to a key nobody has.
   */
  private async _readVapid(): Promise<VapidKeys | undefined> {
    let text: string | undefined;
    try {
      text = await this._secrets.get(PUSH_VAPID_SECRET_KEY);
    } catch (err) {
      throw new PushStoreError(`the push key pair could not be read: ${String(err)}`);
    }
    if (text === undefined || text === '') return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PushStoreError('the push key pair could not be read: it is not JSON');
    }
    if (!isVapidKeys(parsed)) {
      throw new PushStoreError('the push key pair could not be read: it is not a key pair');
    }
    return { publicKey: parsed.publicKey, privateKey: parsed.privateKey };
  }

  /**
   * Keep a phone's subscription.
   *
   * Returns false — and keeps nothing — when the phone is not paired, the
   * subscription is not one the host may send to, or it was made for
   * another key pair than the one stored.
   */
  public async setSubscription(
    deviceId: string,
    raw: unknown,
    vapidPublicKey: string,
  ): Promise<boolean> {
    const parsed = parsePushSubscription(raw);
    if (!parsed.ok) {
      this._log?.(`[remote] the push subscription of ${deviceId} is refused: ${parsed.reason}`);
      return false;
    }
    return this._locked(async () => {
      // The key pair as it is stored **now**, not as this window cached it.
      const current = await this._readVapid();
      if (!current || vapidPublicKey !== current.publicKey) {
        this._log?.(`[remote] the push subscription of ${deviceId} is for another key — refused`);
        return false;
      }
      if (!(await this._isPaired(deviceId))) return false;
      const stored: StoredPushSubscription = {
        deviceId,
        subscription: parsed.subscription,
        vapidPublicKey,
        updatedAt: this._now(),
      };
      const key = pushSubscriptionSecretKey(deviceId);
      this._fence();
      await this._secrets.store(key, JSON.stringify(stored));
      // Checked again after the write: a revocation that came in between
      // deleted the device's key — and must take what was just written too.
      if (!(await this._isPaired(deviceId))) {
        this._fence();
        await this._secrets.delete(key);
        return false;
      }
      return true;
    });
  }

  /**
   * A phone's subscription — if it has one, is still paired, and subscribed
   * to the current key pair.
   *
   * A subscription that is none of those is deleted — but only after it is
   * read **again inside the lock** and is still none of those: the first
   * read is a snapshot, and a valid subscription written since must not be
   * deleted for what the snapshot held.
   */
  public async subscription(deviceId: string): Promise<StoredPushSubscription | undefined> {
    const text = await this._secrets.get(pushSubscriptionSecretKey(deviceId));
    if (text === undefined || text === '') return undefined;
    const valid = await this._validated(text, deviceId, await this.existingVapidKeys());
    if (valid) return valid;
    return this._locked(async () => {
      const key = pushSubscriptionSecretKey(deviceId);
      const again = await this._secrets.get(key);
      if (again === undefined || again === '') return undefined;
      const now = await this._validated(again, deviceId, await this._readVapid());
      if (now) return now;
      this._fence();
      await this._secrets.delete(key);
      return undefined;
    });
  }

  /** Whether a phone has a subscription the host can send to. */
  public async hasSubscription(deviceId: string): Promise<boolean> {
    try {
      return (await this.subscription(deviceId)) !== undefined;
    } catch {
      return false;
    }
  }

  /**
   * Delete a phone's subscription — it unsubscribed, it was revoked, or the
   * push service said it is gone.
   *
   * With an endpoint, only a subscription **to that endpoint** is deleted:
   * a phone that unsubscribed one and subscribed again must keep the new one.
   * The record is read inside the lock, immediately before the delete.
   */
  public async deleteSubscription(deviceId: string, endpoint?: string): Promise<void> {
    await this._locked(async () => {
      const key = pushSubscriptionSecretKey(deviceId);
      if (endpoint !== undefined) {
        const text = await this._secrets.get(key);
        if (text === undefined || text === '') return;
        const stored = readStored(text, deviceId);
        if (stored && stored.subscription.endpoint !== endpoint) return;
      }
      this._fence();
      await this._secrets.delete(key);
    });
  }

  /**
   * Forget everything push keeps: the key pair, and the subscriptions of the
   * phones named — and every other one the storage can list.
   *
   * What **Forget paired devices** does, with the device keys (design doc
   * §6.1). In the same queue and under the same lock as the making of the
   * key pair: a key pair being made when Forget comes is made first, and
   * then deleted — it cannot be kept after Forget has finished.
   *
   * Every delete is tried, whatever happened to the one before it: one
   * secret that cannot be deleted must not keep the others. A failure is
   * reported once all of them have been tried.
   */
  public async clear(deviceIds: readonly string[]): Promise<void> {
    this.invalidate();
    await this._locked(async () => {
      try {
        const keys = new Set(deviceIds.map(pushSubscriptionSecretKey));
        if (typeof this._secrets.keys === 'function') {
          try {
            for (const key of await this._secrets.keys()) {
              if (key.startsWith(PUSH_SUBSCRIPTION_PREFIX)) keys.add(key);
            }
          } catch {
            // A storage that cannot list its keys: the named ones are deleted.
          }
        }
        keys.add(PUSH_VAPID_SECRET_KEY);
        const failed: string[] = [];
        for (const key of keys) {
          try {
            this._fence();
            await this._secrets.delete(key);
          } catch (err) {
            failed.push(String(err));
          }
        }
        if (failed.length > 0) {
          throw new PushStoreError(
            `${failed.length} of the push secrets could not be deleted: ${failed[0]}`,
          );
        }
      } finally {
        // Whatever was cached while the deletes ran is the deleted key pair.
        this.invalidate();
      }
    });
  }

  /** A stored subscription, if it is one the host can still send to. */
  private async _validated(
    text: string,
    deviceId: string,
    current: VapidKeys | undefined,
  ): Promise<StoredPushSubscription | undefined> {
    const stored = readStored(text, deviceId);
    if (!stored || !current || stored.vapidPublicKey !== current.publicKey) return undefined;
    if (!(await this._isPaired(deviceId))) return undefined;
    return stored;
  }

  /**
   * Run a change in this window's queue **and** under the windows' lock.
   *
   * The queue keeps this window's changes in order; the lock keeps another
   * window's out while the change reads, decides and writes.
   */
  private _locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this._chain.then(async () => {
      await this._lock?.acquire();
      try {
        return await task();
      } finally {
        this._lock?.release();
      }
    });
    this._chain = run.catch(() => undefined);
    return run;
  }

  /** Whether the phone is paired: its device key is there. */
  private async _isPaired(deviceId: string): Promise<boolean> {
    return (await this._secrets.get(deviceSecretKey(deviceId))) !== undefined;
  }

  private _fence(): void {
    if (this._lock && !this._lock.owns()) {
      throw new PushStoreError('the push key pair is locked by another window');
    }
  }
}

/** Whether a value is a key pair `web-push` can send with. */
export function isVapidKeys(value: unknown): value is VapidKeys {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    isUnpaddedBase64Url(record['publicKey'], 65) && isUnpaddedBase64Url(record['privateKey'], 32)
  );
}

function isUnpaddedBase64Url(value: unknown, bytes: number): boolean {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  return Buffer.from(value, 'base64url').length === bytes;
}

/** Read a stored subscription; undefined when it is not one. */
function readStored(text: string, deviceId: string): StoredPushSubscription | undefined {
  if (text.length > MAX_STORED_CHARS) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record['deviceId'] !== deviceId) return undefined;
  const parsed = parsePushSubscription(record['subscription']);
  if (!parsed.ok) return undefined;
  const vapidPublicKey = record['vapidPublicKey'];
  if (!isUnpaddedBase64Url(vapidPublicKey, 65)) return undefined;
  const updatedAt = record['updatedAt'];
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return undefined;
  return {
    deviceId,
    subscription: parsed.subscription,
    vapidPublicKey: vapidPublicKey as string,
    updatedAt,
  };
}
