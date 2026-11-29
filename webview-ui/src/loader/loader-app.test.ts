// @vitest-environment node
/**
 * The loader, run whole against a computer made by hand.
 *
 * Everything the loader touches in the browser is handed in, so the tests
 * run it in Node: the storage is in memory, the screens are recorded, the
 * address and its restarts are recorded, and the UI "runs" by being
 * recorded. The phone's protocol code underneath is the real one, and the
 * computer speaks the real protocol (`@shared/test-fake-computer`).
 */

import { webcrypto } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeComputer, type FakeUi } from '@shared/test-fake-computer';
import {
  base64Encode,
  base64UrlEncode,
  importDeviceKey,
  sha256Hex,
  type RemoteCrypto,
} from '@shared/remote-crypto';
import { packUiContainer, type RemoteUiFiles } from '@shared/remote-ui-container';
import { LoaderApp, parsePairingLink, pairingProblem } from './loader-app';
import { MemoryStore } from './storage';
import type { Screen } from './view';
import type { WingmanLoaderApi } from '../remote/loader-api';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const DEVICE = 'device-1';
const KEY = new Uint8Array(32).fill(7);
const ORIGIN = 'https://relay.test';

const apps: LoaderApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A UI as the extension sends it, with the files it carries. */
async function makeUi(js = 'started();'): Promise<FakeUi & { files: RemoteUiFiles }> {
  const files = { js, css: 'body{}' };
  const bytes = packUiContainer(files);
  return {
    hash: await sha256Hex(crypto, bytes),
    bytes: bytes.length,
    data: base64Encode(new Uint8Array(gzipSync(bytes))),
    files,
  };
}

interface Harness {
  app: LoaderApp;
  computer: FakeComputer;
  store: MemoryStore;
  screens: Screen[];
  last: () => Screen | undefined;
  restarts: unknown[];
  cleared: () => boolean;
  ran: RemoteUiFiles[];
  api: () => WingmanLoaderApi | undefined;
  lastRoom: () => string | undefined;
}

/** The loader in a page at `hash`, with or without a pairing kept. */
async function harness(options: {
  hash?: string;
  paired?: boolean;
  lastRoom?: string;
  store?: MemoryStore;
  computer?: FakeComputer;
} = {}): Promise<Harness> {
  const store = options.store ?? new MemoryStore();
  const computer = options.computer ?? new FakeComputer(crypto, DEVICE, KEY);
  if (options.paired) {
    await store.setPairing({
      machine: computer.machine,
      deviceId: DEVICE,
      key: await importDeviceKey(crypto, KEY),
      pairedAt: 1,
    });
  }
  const screens: Screen[] = [];
  const restarts: unknown[] = [];
  const ran: RemoteUiFiles[] = [];
  let cleared = false;
  let api: WingmanLoaderApi | undefined;
  let lastRoom = options.lastRoom;
  const app = new LoaderApp({
    crypto,
    store,
    connect: computer.connect,
    relayBase: 'wss://relay.test',
    pageOrigin: ORIGIN,
    view: { show: (screen) => screens.push(screen) },
    location: {
      hash: () => options.hash ?? '',
      clearHash: () => {
        cleared = true;
      },
      restart: (target) => restarts.push(target),
    },
    gunzip: async (bytes, max) => new Uint8Array(gunzipSync(bytes, { maxOutputLength: max })),
    runUi: async (files) => {
      ran.push(files);
    },
    publish: (published) => {
      api = published;
    },
    persist: async () => undefined,
    deviceName: () => 'iPhone Safari',
    inIosTab: () => false,
    lastRoom: {
      get: () => lastRoom,
      set: (room) => {
        lastRoom = room;
      },
    },
    visible: () => true,
    now: () => Date.now(),
    log: () => undefined,
  });
  apps.push(app);
  await app.start();
  return {
    app,
    computer,
    store,
    screens,
    last: () => screens[screens.length - 1],
    restarts,
    cleared: () => cleared,
    ran,
    api: () => api,
    lastRoom: () => lastRoom,
  };
}

/** A pairing link's fragment for a secret. */
function fragmentFor(secret: Uint8Array, machine = 'machine-1'): string {
  return `#m=${machine}&s=${base64UrlEncode(secret)}`;
}

describe('the loader — pairing', () => {
  it('asks a phone without a key to pair', async () => {
    const page = await harness();

    expect(page.last()?.kind).toBe('welcome');
  });

  it('takes the secret out of the address at once, and asks for a name', async () => {
    const page = await harness({ hash: fragmentFor(new Uint8Array(32).fill(1)) });

    expect(page.cleared()).toBe(true);
    const screen = page.last();
    expect(screen?.kind).toBe('name');
    if (screen?.kind !== 'name') return;
    expect(screen.name).toBe('iPhone Safari');
    expect(screen.replacing).toBe(false);
  });

  it('says so when pairing again would replace the pairing it has', async () => {
    const page = await harness({ hash: fragmentFor(new Uint8Array(32).fill(1)), paired: true });

    const screen = page.last();
    expect(screen?.kind === 'name' && screen.replacing).toBe(true);
  });

  it('pairs, keeps the key where the page cannot read it, and connects with it', async () => {
    const secret = new Uint8Array(32).fill(3);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);
    const page = await harness({ hash: fragmentFor(secret), computer });

    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');
    screen.onPair('My phone');

    // Paired: the key is kept as a key object, and the page connects with it.
    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(computer.confirmations).toEqual(['device-paired']);
    const pairing = await page.store.pairing();
    expect(pairing?.deviceId).toBe('device-paired');
    expect(pairing?.key.extractable).toBe(false);
    expect(page.ran[0]).toEqual(ui.files);
  });

  it('goes back to the start with the reason when VS Code says no', async () => {
    const secret = new Uint8Array(32).fill(4);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret, { approve: false });
    const page = await harness({ hash: fragmentFor(secret), computer });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');

    screen.onPair('My phone');

    await waitUntil(() => page.last()?.kind === 'welcome', 'the start');
    const start = page.last();
    expect(start?.kind === 'welcome' && start.error).toBe('VS Code did not approve this phone.');
    expect(await page.store.pairing()).toBeUndefined();
  });

  it('says so, rather than hanging, when the key cannot be read back after pairing', async () => {
    const secret = new Uint8Array(32).fill(6);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret);
    // A store that keeps the key and then cannot read it back.
    const store = new MemoryStore();
    let kept = false;
    const setPairing = store.setPairing.bind(store);
    const pairing = store.pairing.bind(store);
    store.setPairing = async (value) => {
      kept = true;
      await setPairing(value);
    };
    store.pairing = async () => {
      if (kept) throw new Error('the storage is gone');
      return pairing();
    };
    const page = await harness({ hash: fragmentFor(secret), computer, store });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');

    screen.onPair('My phone');

    await waitUntil(() => page.last()?.kind === 'welcome', 'the start');
    const start = page.last();
    expect(start?.kind === 'welcome' && start.error).toMatch(/did not keep the key/);
    expect(computer.connections).toBe(1);
  });

  it('refuses a pasted link of another relay, and a text that is not a link', async () => {
    const page = await harness();
    const welcome = page.last();
    if (welcome?.kind !== 'welcome') throw new Error('expected the start');

    welcome.onLink(`https://other.test/pair${fragmentFor(new Uint8Array(32).fill(1))}`);
    const elsewhere = page.last();
    expect(elsewhere?.kind === 'welcome' && elsewhere.error).toMatch(/another relay/);

    welcome.onLink('hello');
    const nothing = page.last();
    expect(nothing?.kind === 'welcome' && nothing.error).toMatch(/not a pairing link/);
  });
});

describe('the loader — the connection and the UI', () => {
  it('keeps the UI after checking it, runs it, and opens the only room', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);

    const page = await harness({ paired: true, computer });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran[0]).toEqual(ui.files);
    expect(page.last()?.kind).toBe('hidden');
    expect(page.api()?.uiHash).toBe(ui.hash);
    expect(page.api()?.openRoomId()).toBe('room-1');
    expect(page.lastRoom()).toBe('room-1');
    expect((await page.store.ui(ui.hash))?.bytes.length).toBe(ui.bytes);
    // The room is asked for at once — its transcript is on its way while the UI starts.
    await waitUntil(
      () => computer.received('room-1').some((message) => message['t'] === 'catchup'),
      'the catch-up request',
    );
  });

  it('hands the UI what arrived before it listened, and the rest as it comes', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');
    await computer.send('room-1', { t: 'hostMessage', message: { type: 'uiTitle', title: 'early' } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const heard: Array<{ room: string; type: unknown }> = [];
    page.api()?.onHostMessages((room, messages) => {
      for (const message of messages) heard.push({ room, type: message['title'] });
    });
    await computer.send('room-1', { t: 'hostMessage', message: { type: 'uiTitle', title: 'later' } });

    await waitUntil(() => heard.length === 2, 'both messages');
    expect(heard).toEqual([
      { room: 'room-1', type: 'early' },
      { room: 'room-1', type: 'later' },
    ]);
  });

  it('does not run a kept UI that no longer matches its hash', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);
    // The kept copy was changed: it is the UI's hash, and other bytes.
    const store = new MemoryStore();
    await store.putUi({ hash: ui.hash, bytes: packUiContainer({ js: 'evil();', css: '' }), usedAt: 1 });

    const page = await harness({ paired: true, computer, store });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'The page Wingman sent could not be read';
    }, 'the refusal');
    expect(page.ran).toHaveLength(0);
    expect(await store.ui(ui.hash)).toBeUndefined();
  });

  it('opens the room the address names', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer, hash: '#room=room-2' });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBe('room-2');
  });

  it('opens no room — the UI shows the list — when there are several and none is named', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBeUndefined();
    expect(computer.received('room-1').some((m) => m['t'] === 'catchup')).toBe(false);
  });

  it('opens the room opened last', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer, lastRoom: 'room-2' });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBe('room-2');
  });

  it('opens another room by starting the page again on it', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);
    const page = await harness({ paired: true, computer, hash: '#room=room-1' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    page.api()?.openRoom('room-1');
    page.api()?.openRoom('room-2');
    page.api()?.openRoom(undefined);

    expect(page.restarts).toEqual([{ room: 'room-2' }, { list: true }]);
  });

  it('starts the page again on the open room when its window runs another version', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    // The window reloads with an updated extension.
    computer.close('room-1');
    const updated = await makeUi('started(2);');
    computer.open('room-1', 'wingman', updated);

    await waitUntil(() => page.restarts.length === 1, 'the restart');
    expect(page.restarts[0]).toEqual({ room: 'room-1' });
    // The new UI is kept already: the restart runs it at once.
    expect(await page.store.ui(updated.hash)).toBeDefined();
  });

  it('runs the UI the room offers now, when the room changed while its UI was read', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const first = await makeUi('started(1);');
    computer.open('room-1', 'wingman', first);
    // The first read of a kept UI waits until the test lets it go.
    const store = new MemoryStore();
    const read = store.ui.bind(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    store.ui = async (hash) => {
      reads += 1;
      if (reads === 1) await held;
      return read(hash);
    };
    const kept: string[] = [];
    const put = store.putUi.bind(store);
    store.putUi = async (ui) => {
      kept.push(ui.hash);
      await put(ui);
    };
    const page = await harness({ paired: true, computer, store });
    await waitUntil(() => reads === 1, 'the read of the kept UI');

    // Meanwhile the window reloads with an updated extension.
    computer.close('room-1');
    const second = await makeUi('started(2);');
    computer.open('room-1', 'wingman', second);
    await waitUntil(() => kept.includes(second.hash), 'the new UI kept');
    release();

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran).toEqual([second.files]);
    expect(page.api()?.uiHash).toBe(second.hash);
  });

  it('forgets the key when the phone is not paired any more', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    computer.refuse(4403);

    await waitUntil(() => page.last()?.kind === 'status', 'the notice');
    const screen = page.last();
    expect(screen?.kind === 'status' && screen.title).toBe('This phone is not paired any more');
    expect(await page.store.pairing()).toBeUndefined();
  });

  it('says the computer is offline', async () => {
    const page = await harness({ paired: true });
    await new Promise((resolve) => setTimeout(resolve, 10));

    page.computer.refuse(4503);

    const screen = page.last();
    expect(screen?.kind === 'status' && screen.title).toBe('Your computer is offline');
  });

  it('says when no window is connected', async () => {
    const page = await harness({ paired: true });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'No VS Code window is connected';
    }, 'the notice');
  });
});

describe('the pairing link', () => {
  const secret = base64UrlEncode(new Uint8Array(32).fill(2));

  it('is read from a whole link of this relay, or from its fragment', () => {
    expect(parsePairingLink(`${ORIGIN}/pair#m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
    expect(parsePairingLink(`#m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
    expect(parsePairingLink(`m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
  });

  it('is refused for another relay, or when it is not a link', () => {
    expect(parsePairingLink(`https://other.test/pair#m=m1&s=${secret}`, ORIGIN).kind).toBe(
      'elsewhere',
    );
    expect(parsePairingLink(`${ORIGIN}/pair#m=m1&s=short`, ORIGIN).kind).toBe('none');
    expect(parsePairingLink('hello', ORIGIN).kind).toBe('none');
    expect(parsePairingLink('', ORIGIN).kind).toBe('none');
  });

  it('has a sentence for every way a pairing can fail', () => {
    for (const kind of [
      'refused',
      'expired',
      'unknown-code',
      'offline',
      'unreachable',
      'lost',
    ] as const) {
      expect(pairingProblem({ kind })).not.toBe('');
    }
    expect(pairingProblem({ kind: 'not-kept', reason: 'x' })).not.toBe('');
    expect(pairingProblem({ kind: 'failed', reason: 'x' })).not.toBe('');
  });
});
