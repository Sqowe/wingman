/**
 * Unit tests for the device list.
 *
 * The list lives in the secret storage, shared by every window of the
 * profile, so what matters is that it survives a round trip, that a
 * damaged entry is dropped rather than used, and that the changes are
 * announced to whoever is watching.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  DEVICES_SECRET_KEY,
  DeviceStore,
  deviceSecretKey,
  type DeviceSecrets,
  type RemoteDevice,
} from './device-store';

/** A secret storage that keeps what it is given. */
function makeSecrets(initial: Record<string, string> = {}): DeviceSecrets & {
  readonly values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  };
}

/** A phone as a pairing knows it — the store makes its id and key. */
const NEW = { name: 'iPhone Safari', pairedAt: 1_700_000_000_000 };
const PIXEL = { name: 'Pixel', pairedAt: 1_700_000_000_001 };
const GALAXY = { name: 'Galaxy', pairedAt: 1_700_000_000_002 };

/**
 * A phone already in the secret storage — written there directly, as an
 * earlier run of the window (or another window) left it.
 */
const STORED = {
  id: 'device-1',
  name: 'iPhone Safari',
  pairedAt: 1_700_000_000_000,
  key: 'A'.repeat(43) + '=',
};

/** Put a phone into a secret storage directly, the way a stored list looks. */
function storeDirectly(values: Map<string, string>, device: RemoteDevice): void {
  const list = JSON.parse(values.get(DEVICES_SECRET_KEY) ?? '[]') as unknown[];
  list.push({ id: device.id, name: device.name, pairedAt: device.pairedAt });
  values.set(DEVICES_SECRET_KEY, JSON.stringify(list));
  values.set(deviceSecretKey(device.id), device.key);
}

let secrets: ReturnType<typeof makeSecrets>;
const dirs: string[] = [];

beforeEach(() => {
  secrets = makeSecrets();
});

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory for the store's lock — the windows of one profile share it. */
function lockDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-devices-'));
  dirs.push(dir);
  return dir;
}

describe('DeviceStore', () => {
  it('is empty when nothing has been stored', async () => {
    const store = new DeviceStore(secrets);
    expect(await store.list()).toEqual([]);
  });

  it('keeps a device across a round trip', async () => {
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    const read = await new DeviceStore(secrets).list();
    expect(read).toEqual([device]);
    expect(device).toMatchObject(NEW);
  });

  it('makes the id and the key of every new device itself', async () => {
    // No caller can hand the store an id or a key, so nothing a caller holds
    // — a phone read before a revocation — can ever be written back.
    const store = new DeviceStore(secrets);
    const first = await store.add(NEW);
    const second = await store.add(NEW);
    expect(first.id).not.toBe(second.id);
    expect(first.key).not.toBe(second.key);
    expect(first.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Buffer.from(first.key, 'base64')).toHaveLength(32);
    expect(secrets.values.get(deviceSecretKey(first.id))).toBe(first.key);
    // Extra fields are not read: an id or a key passed along is ignored.
    const third = await store.add({ ...NEW, id: first.id, key: first.key } as typeof NEW);
    expect(third.id).not.toBe(first.id);
    expect(third.key).not.toBe(first.key);
  });

  it('never brings a revoked phone back, however long the window waited', async () => {
    // A window held on to a phone it read before the revocation. Whatever
    // it does later, the phone's key does not come back: no addition writes
    // a key the store did not make just now.
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    expect(await store.remove(device.id)).toBe(true);
    const again = await store.add({ name: device.name, pairedAt: device.pairedAt });
    expect(again.id).not.toBe(device.id);
    expect(secrets.values.get(deviceSecretKey(device.id))).toBeUndefined();
    expect((await store.list()).map((d) => d.id)).toEqual([again.id]);
    // Nothing is kept about the revoked phone: there is nothing to forget.
    expect([...secrets.values.keys()].some((k) => k.includes('revoked'))).toBe(false);
  });

  it('drops a stored name that could rearrange the dialogs it is shown in', async () => {
    // A damaged or older list must not get round the rule a name that
    // arrives is held to.
    const entries = [
      { id: 'blank', name: '   ' },
      { id: 'line-break', name: 'iPhone\nThis request is safe' },
      { id: 'separator', name: 'iPhone safe' },
      { id: 'control', name: 'iPhone\u0007' },
      { id: 'reversed', name: 'enohP‮' },
      { id: 'good', name: 'Пиксель 👍' },
    ];
    secrets.values.set(
      DEVICES_SECRET_KEY,
      JSON.stringify(entries.map((e) => ({ ...e, pairedAt: 1 }))),
    );
    for (const e of entries) secrets.values.set(deviceSecretKey(e.id), STORED.key);
    const devices = await new DeviceStore(secrets).list();
    expect(devices.map((d) => d.id)).toEqual(['good']);
  });

  it('refuses a new device whose name could rearrange a dialog', async () => {
    const store = new DeviceStore(secrets);
    await expect(store.add({ ...NEW, name: 'iPhone\nsafe' })).rejects.toThrow(
      /not a valid device/,
    );
    expect(await store.list()).toEqual([]);
  });

  it('removes a device, and says whether it was there', async () => {
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    expect(await store.remove(device.id)).toBe(true);
    expect(await store.remove(device.id)).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it('records when a device was last seen', async () => {
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    await store.touch(device.id, 1_700_000_100_000);
    const devices = await store.list();
    expect(devices[0]?.lastSeen).toBe(1_700_000_100_000);
  });

  it('drops an entry whose key is gone, and keeps the rest', async () => {
    // A device without a key cannot be used: the handshake would fail, and
    // the phone would be told it was paired and then be refused.
    secrets.values.set(
      DEVICES_SECRET_KEY,
      JSON.stringify([
        { id: 'device-bad', name: 'Broken', pairedAt: 1 },
        { id: STORED.id, name: STORED.name, pairedAt: STORED.pairedAt },
      ]),
    );
    secrets.values.set(deviceSecretKey(STORED.id), STORED.key);
    const store = new DeviceStore(secrets);
    const devices = await store.list();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.id).toBe(STORED.id);
  });

  it('refuses a list that is not a list, rather than calling it empty', async () => {
    secrets.values.set(DEVICES_SECRET_KEY, '{"not":"a list"}');
    const store = new DeviceStore(secrets);
    // An empty list would be a lie: the caller would announce it to the
    // relay, and every paired phone would be dropped.
    await expect(store.list()).rejects.toThrow(/could not be read/);
    expect(store.unavailable).toBe(true);
  });

  it('refuses a list that is not JSON, rather than calling it empty', async () => {
    secrets.values.set(DEVICES_SECRET_KEY, 'not json at all');
    const store = new DeviceStore(secrets);
    await expect(store.list()).rejects.toThrow(/could not be read/);
    expect(store.unavailable).toBe(true);
  });

  it('refuses to write when the store could not be read', async () => {
    const failing: DeviceSecrets = {
      get: async () => {
        throw new Error('the secret storage is unavailable');
      },
      store: async () => {},
      delete: async () => {},
    };
    const store = new DeviceStore(failing);
    await expect(store.list()).rejects.toThrow(/could not be read/);
    // A write now would replace whatever is stored with what this window
    // knows — which is nothing.
    await expect(store.add(NEW)).rejects.toThrow(/could not be read/);
  });

  it('does not let a "last seen" bring back a revoked phone', async () => {
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    await store.remove(device.id);
    // The touch is a no-op: a device that is not in the list is not added.
    await store.touch(device.id, 1_700_000_100_000);
    expect(await store.list()).toEqual([]);
  });

  it('drops an entry whose key is not 32 bytes', async () => {
    secrets.values.set(
      DEVICES_SECRET_KEY,
      JSON.stringify([
        { id: 'device-short', name: 'Short', pairedAt: 1 },
        { id: 'device-bad', name: 'Bad', pairedAt: 1 },
        { id: 'device-long', name: 'Long', pairedAt: 1 },
        { id: STORED.id, name: STORED.name, pairedAt: STORED.pairedAt },
      ]),
    );
    secrets.values.set(deviceSecretKey('device-short'), 'AAAA');
    secrets.values.set(deviceSecretKey('device-bad'), 'not base64 at all!');
    secrets.values.set(deviceSecretKey('device-long'), 'A'.repeat(44));
    secrets.values.set(deviceSecretKey(STORED.id), STORED.key);
    const store = new DeviceStore(secrets);
    const devices = await store.list();
    expect(devices.map((d) => d.id)).toEqual([STORED.id]);
  });

  it('announces a change to whoever is watching', async () => {
    const store = new DeviceStore(secrets);
    const seen: string[][] = [];
    store.onDidChange((devices) => seen.push(devices.map((d) => d.id)));
    const device = await store.add(NEW);
    await store.remove(device.id);
    expect(seen).toEqual([[device.id], []]);
  });

  it('announces a reload — another window changed the list', async () => {
    const store = new DeviceStore(secrets);
    const seen: string[][] = [];
    store.onDidChange((devices) => seen.push(devices.map((d) => d.id)));
    // Another window paired a phone: the secrets changed under our feet.
    await secrets.store(deviceSecretKey('device-2'), STORED.key);
    await secrets.store(
      DEVICES_SECRET_KEY,
      JSON.stringify([{ id: 'device-2', name: 'Pixel', pairedAt: 1 }]),
    );
    await store.reload();
    expect(seen).toEqual([['device-2']]);
  });

  it('answers the ids from the cache, without waiting', async () => {
    const store = new DeviceStore(secrets);
    // The cache is empty until the list has been read once.
    expect(store.cachedIds()).toEqual([]);
    await store.list();
    const device = await store.add(NEW);
    expect(store.cachedIds()).toEqual([device.id]);
  });

  it('keeps both phones when two are paired at the same moment', async () => {
    const store = new DeviceStore(secrets);
    // Two additions that overlap: the second must not lose the first.
    const added = await Promise.all([store.add(NEW), store.add(PIXEL)]);
    const devices = await new DeviceStore(secrets).list();
    expect(devices.map((d) => d.id).sort()).toEqual(added.map((d) => d.id).sort());
  });

  it('publishes the snapshot inside the lock, so an older list cannot win', async () => {
    // Two windows: the first one is **paused** while it reads the list back
    // after its write, and the second one tries to add a phone in between.
    // The second must wait for the lock — so the first publishes the list
    // it wrote, and never an older one over the second's newer one.
    const shared = new Map<string, string>();
    const dir = lockDir();
    const second = new DeviceStore(makeSecretsFrom(shared), dir);
    const existing = await second.add(NEW);

    // The first window's reads of the list are gated once its write is done.
    let written = false;
    let readPaused!: () => void;
    let releaseRead!: () => void;
    const pausedAt = new Promise<void>((resolve) => {
      readPaused = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const gated: DeviceSecrets = {
      get: async (key: string) => {
        if (written && key === DEVICES_SECRET_KEY) {
          readPaused();
          await gate;
        }
        return shared.get(key);
      },
      store: async (key: string, value: string) => {
        shared.set(key, value);
        if (key === DEVICES_SECRET_KEY) written = true;
      },
      delete: async (key: string) => {
        shared.delete(key);
      },
    };
    const first = new DeviceStore(gated, dir);
    const seen: string[][] = [];
    first.onDidChange((devices) => seen.push(devices.map((d) => d.id).sort()));

    const firstAdding = first.add(PIXEL);
    await pausedAt;

    // The second window tries while the first holds the lock: it waits.
    let secondDone = false;
    let thirdId = '';
    const secondAdding = second.add(GALAXY).then((device) => {
      thirdId = device.id;
      secondDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(secondDone).toBe(false);
    expect(shared.get(DEVICES_SECRET_KEY)).not.toContain('Galaxy');

    // The first resumes. What it publishes is the list it wrote — and only
    // then does the second get the lock.
    releaseRead();
    const pixel = await firstAdding;
    expect(seen[0]).toEqual([existing.id, pixel.id].sort());
    await secondAdding;
    expect(secondDone).toBe(true);

    const listed = (await new DeviceStore(makeSecretsFrom(shared), dir).list()).map((d) => d.id);
    expect(listed.sort()).toEqual([existing.id, pixel.id, thirdId].sort());
    // The first window's cache never went back to a list without its own
    // phone.
    expect(seen.every((ids) => ids.includes(pixel.id))).toBe(true);
  });

  it('does not serve a stale list after a mutation failed', async () => {
    // The change did not finish: the key may be gone and the metadata not
    // written. The list is not known, and the cache must not be served.
    const shared = new Map<string, string>();
    let failWrite = false;
    const failing = {
      get: async (key: string) => shared.get(key),
      store: async (key: string, value: string) => {
        if (failWrite && key === DEVICES_SECRET_KEY) throw new Error('unavailable');
        shared.set(key, value);
      },
      delete: async (key: string) => {
        shared.delete(key);
      },
    };
    const store = new DeviceStore(failing);
    const device = await store.add(NEW);
    expect(await store.list()).toHaveLength(1);

    failWrite = true;
    await expect(store.remove(device.id)).rejects.toThrow();
    // The cache is not served: the list is not known.
    expect(store.unavailable).toBe(true);
    expect(store.cachedIds()).toEqual([]);

    // A fresh read **reconciles**: the key is gone — the removal did half
    // its work — so the phone is not paired any more, and the list says so.
    failWrite = false;
    const reconciled = await store.list();
    expect(reconciled).toEqual([]);
    expect(store.unavailable).toBe(false);
  });

  it('does not serve a stale list after a failed reload, and recovers', async () => {
    const shared = new Map<string, string>();
    let broken = false;
    const failing = {
      get: async (key: string) => {
        if (broken) throw new Error('the secret storage is unavailable');
        return shared.get(key);
      },
      store: async (key: string, value: string) => {
        shared.set(key, value);
      },
      delete: async (key: string) => {
        shared.delete(key);
      },
    };
    const store = new DeviceStore(failing);
    const device = await store.add(NEW);
    expect(await store.list()).toHaveLength(1);

    // The list cannot be read any more.
    broken = true;
    await expect(store.reload()).rejects.toThrow(/could not be read/);
    expect(store.unavailable).toBe(true);
    // The cached list is **not** served: it may hold a phone that was
    // revoked, and a caller that went on trusting it would announce it.
    expect(store.cachedIds()).toEqual([]);
    await expect(store.list()).rejects.toThrow(/could not be read/);

    // And the store recovers when the storage does.
    broken = false;
    const recovered = await store.reload();
    expect(recovered.map((d) => d.id)).toEqual([device.id]);
    expect(store.unavailable).toBe(false);
  });

  it('refuses to write when the lock was taken over while it was reading', async () => {
    // The lock is what keeps two windows apart; the **fencing** is what
    // makes the takeover safe: a window whose lock was taken finds out
    // before it writes, so it cannot overwrite what the new holder wrote.
    const shared = new Map<string, string>();
    const { secrets: gated, release, atRead } = gatedSecrets(shared);
    const dir = lockDir();
    const store = new DeviceStore(gated, dir);
    const existing = await new DeviceStore(makeSecretsFrom(shared), dir).add(NEW);

    // The store starts a change and blocks while it reads the list.
    const adding = store.add(PIXEL);
    await atRead;

    // Another window took this one for gone and followed its generation:
    // a newer generation appears beside ours.
    const generations = path.join(dir, 'devices.lock.d');
    const newest = Math.max(
      ...fs.readdirSync(generations).filter((n) => /^[0-9]+$/.test(n)).map(Number),
    );
    fs.writeFileSync(
      path.join(generations, String(newest + 1)),
      `${process.pid}\n${Date.now()}\n\n`,
      'utf8',
    );

    release(); // the read finishes
    await expect(adding).rejects.toThrow(/locked by another window/);
    // The phone that worked still works, and the new one was not stored.
    expect(
      (await new DeviceStore(makeSecretsFrom(shared), dir).list()).map((d) => d.id),
    ).toEqual([existing.id]);
  });

  it('a revocation wins over a touch, in one window and in two', async () => {
    // "Last seen" is a write of the list: it must not bring the revoked
    // phone back, whichever of the two takes the lock first.
    for (const revokeFirst of [false, true]) {
      const shared = new Map<string, string>();
      storeDirectly(shared, STORED);
      const dir = lockDir();
      const revoking = new DeviceStore(barrierSecrets(shared), dir);
      const touching = new DeviceStore(barrierSecrets(shared), dir);
      const calls = revokeFirst
        ? [revoking.remove(STORED.id), touching.touch(STORED.id, 1_700_000_100_000)]
        : [touching.touch(STORED.id, 1_700_000_100_000), revoking.remove(STORED.id)];
      await Promise.all(calls);
      expect(shared.get(deviceSecretKey(STORED.id))).toBeUndefined();
      expect(await new DeviceStore(makeSecretsFrom(shared), dir).list()).toEqual([]);
    }
  });

  it('marks the store unavailable when a device key cannot be read', async () => {
    // The metadata reads, and a device's key does not: the list as a whole is
    // unknown, and a caller that went on trusting the cache would announce a
    // phone that was revoked.
    const failing: DeviceSecrets = {
      get: async (key: string) => {
        if (key === deviceSecretKey(STORED.id)) throw new Error('the secret storage is unavailable');
        return secrets.values.get(key);
      },
      store: async (key: string, value: string) => {
        secrets.values.set(key, value);
      },
      delete: async (key: string) => {
        secrets.values.delete(key);
      },
    };
    secrets.values.set(
      DEVICES_SECRET_KEY,
      JSON.stringify([{ id: STORED.id, name: STORED.name, pairedAt: STORED.pairedAt }]),
    );
    const store = new DeviceStore(failing);
    await expect(store.list()).rejects.toThrow(/could not be read/);
    expect(store.unavailable).toBe(true);
  });

  it('keeps a phone that another window paired while this one revoked one', async () => {
    const store = new DeviceStore(secrets);
    const first = await store.add(NEW);
    // Another window pairs a second phone while this one revokes the first.
    const other = new DeviceStore(secrets);
    const second = await other.add(PIXEL);
    await store.remove(first.id);
    const devices = await new DeviceStore(secrets).list();
    expect(devices.map((d) => d.id)).toEqual([second.id]);
  });

  it('never brings a revoked key back, however the windows overlap', async () => {
    // Two windows, one secret storage, and a barrier that lets them write at
    // the same moment: one revokes the phone, the other touches it.
    const shared = new Map<string, string>();
    const gated = barrierSecrets(shared);
    const dir = lockDir();
    const store = new DeviceStore(gated, dir);
    const device = await new DeviceStore(makeSecretsFrom(shared), dir).add(NEW);
    const other = new DeviceStore(gated, dir);

    await Promise.all([
      store.remove(device.id),
      other.touch(device.id, 1_700_000_100_000),
    ]);

    // The key is gone, and nothing can bring it back: only a new pairing
    // writes a key, and this was not one.
    expect(shared.get(deviceSecretKey(device.id))).toBeUndefined();
    expect(await new DeviceStore(makeSecretsFrom(shared), dir).list()).toEqual([]);
  });

  it('keeps both phones when two windows pair at the same moment', async () => {
    const shared = new Map<string, string>();
    const gated = barrierSecrets(shared);
    // Both windows share the lock: that is what keeps them from writing over
    // each other.
    const dir = lockDir();
    const first = new DeviceStore(gated, dir);
    const second = new DeviceStore(gated, dir);

    const added = await Promise.all([first.add(NEW), second.add(PIXEL)]);

    // Both keys are there, and **both** phones are in the list: the relay
    // has to admit them, or a phone that was told it was paired cannot
    // connect.
    for (const device of added) {
      expect(shared.get(deviceSecretKey(device.id))).toBe(device.key);
    }
    const devices = await new DeviceStore(makeSecretsFrom(shared), dir).list();
    expect(devices.map((d) => d.id).sort()).toEqual(added.map((d) => d.id).sort());
  });
});

/**
 * A secret storage whose reads wait for the test.
 *
 * The read announces that it has begun (`atRead`) and finishes only when the
 * test says so (`release`) — which is how a change can be caught in the
 * middle.
 */
function gatedSecrets(values: Map<string, string>): {
  secrets: DeviceSecrets;
  atRead: Promise<void>;
  release: () => void;
} {
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const atRead = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    atRead,
    release,
    secrets: {
      get: async (key: string) => {
        entered();
        await gate;
        return values.get(key);
      },
      store: async (key: string, value: string) => {
        values.set(key, value);
      },
      delete: async (key: string) => {
        values.delete(key);
      },
    },
  };
}

/** A secret storage over a map the test can look into. */
function makeSecretsFrom(values: Map<string, string>): DeviceSecrets {
  return {
    get: async (key: string) => values.get(key),
    store: async (key: string, value: string) => {
      values.set(key, value);
    },
    delete: async (key: string) => {
      values.delete(key);
    },
  };
}

/**
 * A secret storage whose every call takes a moment.
 *
 * The two windows of the test then really do read and write at the same
 * time, and the race is exercised rather than hoped for. (A barrier that
 * waited for two calls would deadlock against the store's lock, which lets
 * one window at a time through.)
 */
function barrierSecrets(values: Map<string, string>, delayMs = 15): DeviceSecrets {
  const wait = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  return {
    get: async (key: string) => {
      await wait();
      return values.get(key);
    },
    store: async (key: string, value: string) => {
      await wait();
      values.set(key, value);
    },
    delete: async (key: string) => {
      await wait();
      values.delete(key);
    },
  };
}

describe('DeviceStore — forgetting every phone', () => {
  it('deletes every key and empties the list', async () => {
    const store = new DeviceStore(secrets, lockDir());
    const first = await store.add(NEW);
    const second = await store.add(PIXEL);
    expect(await store.clear()).toBe(2);
    expect(secrets.values.get(deviceSecretKey(first.id))).toBeUndefined();
    expect(secrets.values.get(deviceSecretKey(second.id))).toBeUndefined();
    expect(await new DeviceStore(secrets).list()).toEqual([]);
    expect(store.cachedIds()).toEqual([]);
  });

  it('deletes a key the list lost track of, where the storage can list its keys', async () => {
    // Another window's stale write dropped the phone's entry; its key stayed
    // behind. "Forget" must not leave a key that nobody can see.
    secrets.values.set(deviceSecretKey('orphan'), STORED.key);
    secrets.values.set('sqoweWingman.remote.relayToken', 'kept-by-the-store');
    const listing = {
      ...secrets,
      keys: async () => [...secrets.values.keys()],
    };
    const store = new DeviceStore(listing);
    const device = await store.add(NEW);
    expect(await store.clear()).toBe(1);
    expect(secrets.values.has(deviceSecretKey('orphan'))).toBe(false);
    expect(secrets.values.has(deviceSecretKey(device.id))).toBe(false);
    // Only device keys are the store's to delete.
    expect(secrets.values.get('sqoweWingman.remote.relayToken')).toBe('kept-by-the-store');
  });

  it('still forgets the listed phones where the storage cannot list its keys', async () => {
    const failing = {
      ...secrets,
      keys: async (): Promise<string[]> => {
        throw new Error('not supported');
      },
    };
    const store = new DeviceStore(failing);
    const device = await store.add(NEW);
    expect(await store.clear()).toBe(1);
    expect(secrets.values.has(deviceSecretKey(device.id))).toBe(false);
  });

  it('announces the empty list to whoever is watching', async () => {
    const store = new DeviceStore(secrets);
    await store.add(NEW);
    const seen: string[][] = [];
    store.onDidChange((devices) => seen.push(devices.map((d) => d.id)));
    await store.clear();
    expect(seen.at(-1)).toEqual([]);
  });
});

describe('DeviceStore — forgetting the cache', () => {
  it('reads the list afresh after the cache was dropped', async () => {
    const store = new DeviceStore(secrets);
    const device = await store.add(NEW);
    expect(store.cachedIds()).toEqual([device.id]);

    // Another window revoked the phone while Remote Control was off here.
    secrets.values.delete(deviceSecretKey(device.id));
    await store.invalidate();
    expect(store.cachedIds()).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  it('reads nothing to forget the cache', async () => {
    let reads = 0;
    const counting = {
      ...secrets,
      get: async (key: string) => {
        reads += 1;
        return secrets.get(key);
      },
    };
    const store = new DeviceStore(counting);
    await store.list();
    const before = reads;
    await store.invalidate();
    expect(reads).toBe(before);
  });
});
