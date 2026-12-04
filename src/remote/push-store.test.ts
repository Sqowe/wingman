/**
 * The machine's push key pair and the phones' subscriptions, in the secret
 * storage: the key pair is made once — across windows too — a subscription
 * is kept only for a paired phone and the current key, and Forget takes
 * everything.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createECDH, randomBytes } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import {
  PushStore,
  PushStoreError,
  PUSH_INDEX_SECRET_KEY,
  PUSH_VAPID_SECRET_KEY,
  isPushSecret,
  isVapidKeys,
  pushSubscriptionSecretKey,
} from './push-store';
import { deviceSecretKey, type DeviceSecrets } from './device-store';

type Secrets = DeviceSecrets & { readonly values: Map<string, string> };

function makeSecrets(values = new Map<string, string>(), withKeys = true): Secrets {
  return {
    values,
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
    ...(withKeys ? { keys: async () => [...values.keys()] } : {}),
  };
}

const DEVICE = 'device-1';
const DEVICE_KEY = 'A'.repeat(43) + '=';

function paired(secrets: Secrets, id = DEVICE): void {
  secrets.values.set(deviceSecretKey(id), DEVICE_KEY);
}

function subscription(endpoint = 'https://fcm.googleapis.com/fcm/send/abc'): Record<string, unknown> {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

const dirs: string[] = [];
function lockDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-push-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('PushStore — the key pair', () => {
  it('makes a key pair web-push can send with, keeps it, and reads it back', async () => {
    const secrets = makeSecrets();
    const keys = await new PushStore(secrets, lockDir()).vapidKeys();

    expect(isVapidKeys(keys)).toBe(true);
    expect(JSON.parse(secrets.values.get(PUSH_VAPID_SECRET_KEY) ?? '')).toEqual(keys);
    expect(await new PushStore(secrets).vapidKeys()).toEqual(keys);
  });

  it('is made once when two windows ask at the same moment', async () => {
    const shared = new Map<string, string>();
    const dir = lockDir();
    const generate = vi.fn(() => generateVAPIDKeys());
    const one = new PushStore(makeSecrets(shared), dir, { generateKeys: generate });
    const two = new PushStore(makeSecrets(shared), dir, { generateKeys: generate });

    const [a, b] = await Promise.all([one.vapidKeys(), two.vapidKeys()]);

    expect(a).toEqual(b);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('is made once when one window asks twice at the same moment', async () => {
    const generate = vi.fn(() => generateVAPIDKeys());
    const store = new PushStore(makeSecrets(), lockDir(), { generateKeys: generate });
    const [a, b] = await Promise.all([store.vapidKeys(), store.vapidKeys()]);
    expect(a).toEqual(b);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('does not make a new key pair over one it cannot read — the phones are subscribed to it', async () => {
    const secrets = makeSecrets(new Map([[PUSH_VAPID_SECRET_KEY, '{"publicKey":"short"}']]));
    const generate = vi.fn(() => generateVAPIDKeys());
    const store = new PushStore(secrets, lockDir(), { generateKeys: generate });

    await expect(store.vapidKeys()).rejects.toBeInstanceOf(PushStoreError);
    expect(generate).not.toHaveBeenCalled();
    expect(secrets.values.get(PUSH_VAPID_SECRET_KEY)).toBe('{"publicKey":"short"}');
  });

  it('fails, and keeps nothing, when the storage cannot be written', async () => {
    const secrets = makeSecrets();
    secrets.store = async () => {
      throw new Error('keychain locked');
    };
    const store = new PushStore(secrets, lockDir());
    await expect(store.vapidKeys()).rejects.toThrow(/could not be kept/);
    // The next ask tries again rather than serving a key that was not kept.
    secrets.store = async (key, value) => {
      secrets.values.set(key, value);
    };
    expect(isVapidKeys(await store.vapidKeys())).toBe(true);
  });

  it('reads an existing key pair without making one', async () => {
    const store = new PushStore(makeSecrets());
    expect(await store.existingVapidKeys()).toBeUndefined();
  });

  it('forgets its cached key pair when told another window changed it', async () => {
    const secrets = makeSecrets();
    const store = new PushStore(secrets);
    const first = await store.vapidKeys();
    const other = generateVAPIDKeys();
    secrets.values.set(PUSH_VAPID_SECRET_KEY, JSON.stringify(other));

    expect(await store.vapidKeys()).toEqual(first);
    store.invalidate();
    expect(await store.vapidKeys()).toEqual(other);
  });
});

describe('PushStore — the subscriptions', () => {
  it('keeps the subscription of a paired phone, for the current key', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets, undefined, { now: () => 42 });
    const { publicKey } = await store.vapidKeys();
    const sub = subscription();

    expect(await store.setSubscription(DEVICE, { ...sub, extra: 'x' }, publicKey)).toBe(true);
    const stored = await store.subscription(DEVICE);
    expect(stored).toEqual({
      deviceId: DEVICE,
      subscription: { endpoint: sub['endpoint'], keys: sub['keys'] },
      vapidPublicKey: publicKey,
      updatedAt: 42,
    });
    expect(await store.hasSubscription(DEVICE)).toBe(true);
  });

  it('refuses a phone that is not paired', async () => {
    const secrets = makeSecrets();
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    expect(await store.setSubscription(DEVICE, subscription(), publicKey)).toBe(false);
    expect(secrets.values.has(pushSubscriptionSecretKey(DEVICE))).toBe(false);
  });

  it('refuses a subscription made for another key pair', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    await store.vapidKeys();
    expect(await store.setSubscription(DEVICE, subscription(), generateVAPIDKeys().publicKey)).toBe(
      false,
    );
  });

  it('refuses an endpoint the host does not send to', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const log = vi.fn();
    const store = new PushStore(secrets, undefined, { log });
    const { publicKey } = await store.vapidKeys();
    expect(await store.setSubscription(DEVICE, subscription('https://example.com/x'), publicKey)).toBe(
      false,
    );
    expect(log.mock.calls.flat().join('\n')).toMatch(/not a known push service/);
  });

  it('takes back a subscription written while the phone was revoked', async () => {
    const values = new Map<string, string>();
    const secrets = makeSecrets(values);
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    // The revocation lands between the check and the write.
    const store0 = secrets.store;
    secrets.store = async (key, value) => {
      values.delete(deviceSecretKey(DEVICE));
      await store0(key, value);
    };

    expect(await store.setSubscription(DEVICE, subscription(), publicKey)).toBe(false);
    expect(values.has(pushSubscriptionSecretKey(DEVICE))).toBe(false);
  });

  it('drops, when it reads it, the subscription of a phone that is not paired any more', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    secrets.values.delete(deviceSecretKey(DEVICE));

    expect(await store.subscription(DEVICE)).toBeUndefined();
    expect(secrets.values.has(pushSubscriptionSecretKey(DEVICE))).toBe(false);
  });

  it('drops a subscription to a key pair that is not the current one', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    secrets.values.set(PUSH_VAPID_SECRET_KEY, JSON.stringify(generateVAPIDKeys()));
    store.invalidate();

    expect(await store.subscription(DEVICE)).toBeUndefined();
    expect(secrets.values.has(pushSubscriptionSecretKey(DEVICE))).toBe(false);
  });

  it('drops a stored subscription that does not read — or names another phone', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    paired(secrets, 'device-2');
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    secrets.values.set(pushSubscriptionSecretKey(DEVICE), 'not json');
    expect(await store.subscription(DEVICE)).toBeUndefined();

    await store.setSubscription(DEVICE, subscription(), publicKey);
    secrets.values.set(pushSubscriptionSecretKey('device-2'), secrets.values.get(pushSubscriptionSecretKey(DEVICE)) ?? '');
    expect(await store.subscription('device-2')).toBeUndefined();
  });

  it('deletes by endpoint only the subscription to that endpoint', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription('https://fcm.googleapis.com/fcm/send/new'), publicKey);

    await store.deleteSubscription(DEVICE, 'https://fcm.googleapis.com/fcm/send/old');
    expect(await store.hasSubscription(DEVICE)).toBe(true);
    await store.deleteSubscription(DEVICE, 'https://fcm.googleapis.com/fcm/send/new');
    expect(await store.hasSubscription(DEVICE)).toBe(false);
  });

  it('says no subscription when the storage cannot be read', async () => {
    const secrets = makeSecrets();
    secrets.get = async () => {
      throw new Error('keychain locked');
    };
    expect(await new PushStore(secrets).hasSubscription(DEVICE)).toBe(false);
  });
});

describe('PushStore — deleting the record that was sent to', () => {
  it('deletes it while it is unchanged, and not once it was replaced', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    let now = 1;
    const store = new PushStore(secrets, undefined, { now: () => now });
    const { publicKey } = await store.vapidKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/same';
    await store.setSubscription(DEVICE, subscription(endpoint), publicKey);
    const sent = (await store.subscription(DEVICE))!;

    // Replaced at the same endpoint, with new keys.
    now = 2;
    await store.setSubscription(DEVICE, subscription(endpoint), publicKey);
    expect(await store.deleteIfUnchanged(sent)).toBe(false);
    expect(await store.hasSubscription(DEVICE)).toBe(true);

    const current = (await store.subscription(DEVICE))!;
    expect(await store.deleteIfUnchanged(current)).toBe(true);
    expect(await store.hasSubscription(DEVICE)).toBe(false);
    expect(JSON.parse(secrets.values.get(PUSH_INDEX_SECRET_KEY) ?? '[]')).toEqual([]);
  });
});

describe('PushStore — forgetting', () => {
  it('deletes the key pair, the named subscriptions and every other one it can list', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    paired(secrets, 'device-2');
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    await store.setSubscription('device-2', subscription(), publicKey);

    await store.clear([DEVICE]);

    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
    expect(await store.existingVapidKeys()).toBeUndefined();
  });

  it('tries every delete when one fails, drops its cache, and reports the failure', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    paired(secrets, 'device-2');
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    await store.setSubscription('device-2', subscription(), publicKey);
    const delete0 = secrets.delete;
    secrets.delete = async (key) => {
      if (key === pushSubscriptionSecretKey(DEVICE)) throw new Error('keychain locked');
      await delete0(key);
    };

    await expect(store.clear([DEVICE, 'device-2'])).rejects.toThrow(/1 of the push secrets/);

    expect(secrets.values.has(pushSubscriptionSecretKey('device-2'))).toBe(false);
    expect(secrets.values.has(PUSH_VAPID_SECRET_KEY)).toBe(false);
    expect(await store.existingVapidKeys()).toBeUndefined();
  });

  it('deletes the named ones where the storage cannot list its keys', async () => {
    const secrets = makeSecrets(new Map(), false);
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);

    await store.clear([DEVICE]);

    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
  });
});

/** A gate a secret-storage call can be held at. */
function gate(): { reached: Promise<void>; open: () => void; hold: () => Promise<void> } {
  let reach!: () => void;
  let open!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    reached,
    open,
    hold: async () => {
      reach();
      await opened;
    },
  };
}

describe('PushStore — changes beside other windows', () => {
  it('an unsubscribe of the old endpoint does not delete a replacement written meanwhile', async () => {
    const shared = new Map<string, string>();
    const dir = lockDir();
    const other = makeSecrets(shared);
    paired(other);
    const writer = new PushStore(other, dir);
    const { publicKey } = await writer.vapidKeys();
    await writer.setSubscription(DEVICE, subscription('https://fcm.googleapis.com/fcm/send/old'), publicKey);

    // This window's delete is held at its first read of the record.
    const held = gate();
    const mine = makeSecrets(shared);
    const get0 = mine.get;
    let first = true;
    mine.get = async (key) => {
      if (first && key === pushSubscriptionSecretKey(DEVICE)) {
        first = false;
        await held.hold();
      }
      return get0(key);
    };
    const deleting = new PushStore(mine, dir).deleteSubscription(
      DEVICE,
      'https://fcm.googleapis.com/fcm/send/old',
    );
    await held.reached;

    // Another window replaces the subscription — it waits for the lock.
    const replacing = writer.setSubscription(
      DEVICE,
      subscription('https://fcm.googleapis.com/fcm/send/new'),
      publicKey,
    );
    held.open();
    await deleting;
    expect(await replacing).toBe(true);

    const kept = await writer.subscription(DEVICE);
    expect(kept?.subscription.endpoint).toBe('https://fcm.googleapis.com/fcm/send/new');
  });

  it('tidying away an invalid record does not delete a valid one written since the snapshot', async () => {
    const shared = new Map<string, string>();
    const dir = lockDir();
    const other = makeSecrets(shared);
    paired(other);
    const writer = new PushStore(other, dir);
    const { publicKey } = await writer.vapidKeys();
    shared.set(pushSubscriptionSecretKey(DEVICE), 'not json');

    // This window has read the broken record; before it tidies, a good one lands.
    const mine = makeSecrets(shared);
    const get0 = mine.get;
    let reads = 0;
    const held = gate();
    mine.get = async (key) => {
      const value = await get0(key);
      if (key === pushSubscriptionSecretKey(DEVICE) && ++reads === 1) await held.hold();
      return value;
    };
    const reading = new PushStore(mine, dir).subscription(DEVICE);
    await held.reached;
    expect(await writer.setSubscription(DEVICE, subscription(), publicKey)).toBe(true);
    held.open();

    expect((await reading)?.deviceId).toBe(DEVICE);
    expect(await writer.hasSubscription(DEVICE)).toBe(true);
  });

  it('Forget during the making of a key pair leaves no key pair behind', async () => {
    const secrets = makeSecrets();
    const held = gate();
    const store0 = secrets.store;
    secrets.store = async (key, value) => {
      if (key === PUSH_VAPID_SECRET_KEY) await held.hold();
      await store0(key, value);
    };
    const store = new PushStore(secrets, lockDir());

    const making = store.vapidKeys();
    await held.reached;
    const forgetting = store.clear([]);
    held.open();
    await making;
    await forgetting;

    expect(secrets.values.has(PUSH_VAPID_SECRET_KEY)).toBe(false);
    expect(await store.existingVapidKeys()).toBeUndefined();
  });

  it('a read that began before invalidate does not cache the old key pair', async () => {
    const secrets = makeSecrets();
    const old = generateVAPIDKeys();
    const fresh = generateVAPIDKeys();
    secrets.values.set(PUSH_VAPID_SECRET_KEY, JSON.stringify(old));
    const held = gate();
    const get0 = secrets.get;
    let first = true;
    secrets.get = async (key) => {
      const value = await get0(key);
      if (first && key === PUSH_VAPID_SECRET_KEY) {
        first = false;
        await held.hold();
      }
      return value;
    };
    const store = new PushStore(secrets);

    const reading = store.existingVapidKeys();
    await held.reached;
    secrets.values.set(PUSH_VAPID_SECRET_KEY, JSON.stringify(fresh));
    store.invalidate();
    held.open();

    expect(await reading).toEqual(old);
    expect(await store.existingVapidKeys()).toEqual(fresh);
  });

  it('refuses a subscription for a key pair Forget deleted', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.clear([]);

    expect(await store.setSubscription(DEVICE, subscription(), publicKey)).toBe(false);
    expect(secrets.values.has(pushSubscriptionSecretKey(DEVICE))).toBe(false);
  });
});

describe('PushStore — the index Forget finds the subscriptions by', () => {
  it('finds a subscription its phone no longer names — VS Code 1.82 cannot list secrets', async () => {
    const secrets = makeSecrets(new Map(), false);
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    // The phone was revoked, and the delete of its subscription failed.
    secrets.values.delete(deviceSecretKey(DEVICE));

    expect(await store.hasAnything()).toBe(true);
    await store.clear([]);

    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
    expect(await store.hasAnything()).toBe(false);
  });

  it('keeps the index when a delete fails, so the next Forget finds what is left', async () => {
    const secrets = makeSecrets(new Map(), false);
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    const remove = secrets.delete;
    secrets.delete = async (key) => {
      if (key === pushSubscriptionSecretKey(DEVICE)) throw new Error('keychain locked');
      await remove(key);
    };
    await expect(store.clear([])).rejects.toThrow(/could not be deleted/);
    expect(secrets.values.has(PUSH_INDEX_SECRET_KEY)).toBe(true);

    secrets.delete = remove;
    await store.clear([]);
    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
  });

  it('keeps the index on listable storage too when a subscription cannot be deleted', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    const remove = secrets.delete;
    const deleted: string[] = [];
    secrets.delete = async (key) => {
      deleted.push(key);
      if (key === pushSubscriptionSecretKey(DEVICE)) throw new Error('keychain locked');
      await remove(key);
    };

    await expect(store.clear([])).rejects.toThrow(/could not be deleted/);
    expect(deleted).not.toContain(PUSH_INDEX_SECRET_KEY);
    expect(secrets.values.has(PUSH_INDEX_SECRET_KEY)).toBe(true);
    expect(await store.hasAnything()).toBe(true);

    secrets.delete = remove;
    await store.clear([]);
    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
    expect(await store.hasAnything()).toBe(false);
  });

  it('takes a phone out of the index only once its subscription is gone', async () => {
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets);
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    expect(JSON.parse(secrets.values.get(PUSH_INDEX_SECRET_KEY) ?? '[]')).toEqual([DEVICE]);

    const remove = secrets.delete;
    secrets.delete = async () => {
      throw new Error('keychain locked');
    };
    await expect(store.deleteSubscription(DEVICE)).rejects.toThrow();
    expect(JSON.parse(secrets.values.get(PUSH_INDEX_SECRET_KEY) ?? '[]')).toEqual([DEVICE]);

    secrets.delete = remove;
    await store.deleteSubscription(DEVICE);
    expect(JSON.parse(secrets.values.get(PUSH_INDEX_SECRET_KEY) ?? '[]')).toEqual([]);
  });

  it('reports a Forget whose index the storage cannot read, keeps it, and finishes later', async () => {
    const secrets = makeSecrets(new Map(), false);
    const store = new PushStore(secrets);
    await store.vapidKeys();
    secrets.values.set(PUSH_INDEX_SECRET_KEY, JSON.stringify([DEVICE]));
    const get = secrets.get;
    secrets.get = async (key) => {
      if (key === PUSH_INDEX_SECRET_KEY) throw new Error('keychain locked');
      return get(key);
    };

    await expect(store.clear([])).rejects.toThrow(/index/);
    expect(secrets.values.has(PUSH_VAPID_SECRET_KEY)).toBe(false);
    expect(secrets.values.has(PUSH_INDEX_SECRET_KEY)).toBe(true);

    secrets.get = get;
    await store.clear([]);
    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
  });

  it('gets past an index that is not one — Forget finishes, and is not offered again', async () => {
    const log = vi.fn();
    const secrets = makeSecrets();
    paired(secrets);
    const store = new PushStore(secrets, undefined, { log });
    const { publicKey } = await store.vapidKeys();
    await store.setSubscription(DEVICE, subscription(), publicKey);
    secrets.values.set(PUSH_INDEX_SECRET_KEY, 'not json');

    // Twice: the first must already finish.
    await store.clear([]);
    await store.clear([]);

    // Listable storage: the subscription the index could not name is found too.
    expect([...secrets.values.keys()].filter(isPushSecret)).toEqual([]);
    expect(await store.hasAnything()).toBe(false);
    expect(log.mock.calls.flat().join('\n')).toMatch(/not JSON/);
  });
});

describe('isPushSecret', () => {
  it('knows the key pair and the subscriptions, and nothing else', () => {
    expect(isPushSecret(PUSH_VAPID_SECRET_KEY)).toBe(true);
    expect(isPushSecret(PUSH_INDEX_SECRET_KEY)).toBe(true);
    expect(isPushSecret(pushSubscriptionSecretKey('x'))).toBe(true);
    expect(isPushSecret(deviceSecretKey('x'))).toBe(false);
    expect(isPushSecret('sqoweWingman.remote.devices')).toBe(false);
  });
});
