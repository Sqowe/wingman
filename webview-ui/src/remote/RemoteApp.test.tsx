/**
 * The phone's frame around the chat — the bar, the windows, the questions
 * they wait on.
 *
 * The chat is the panel's own app, tested on its own; here it is a stub.
 * The loader is made by hand and published before the frame is loaded, the
 * way the real one is before the UI runs.
 */

import { StrictMode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOADER_API_GLOBAL,
  base64UrlEncode,
  type DeviceClientState,
  type LoaderMachine,
  type PushController,
  type PushMessage,
  type PushPlatform,
  type PushUnavailableReason,
  type RoomInfo,
  type WingmanLoaderApi,
} from '@sqowe/remote-protocol';

vi.mock('../App', () => ({ default: () => <div data-testid="chat">the chat</div> }));

type HostListener = (room: string, messages: readonly Record<string, unknown>[]) => void;

function fakeLoader(options: {
  open?: string;
  rooms: RoomInfo[];
  connection?: DeviceClientState;
  /** The computers a loader of version 2 is paired with; without them, a loader of version 1. */
  machines?: LoaderMachine[];
  /** A loader of version 2 without the way to its list of computers. */
  withoutOpenMachine?: boolean;
}) {
  let rooms = options.rooms;
  let machines = options.machines;
  const machineListeners = new Set<(machines: readonly LoaderMachine[]) => void>();
  let connection: DeviceClientState = options.connection ?? { kind: 'online' };
  const roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  const stateListeners = new Set<(state: DeviceClientState) => void>();
  const hostListeners = new Set<HostListener>();
  const otherListeners = new Set<(room: string, message: Record<string, unknown>) => void>();
  /** The number of the latest request of each kind — the host echoes it. */
  const lastRef = new Map<string, number>();
  const api: WingmanLoaderApi = {
    apiVersion: 1,
    loaderVersion: '1',
    uiHash: 'hash',
    connection: () => connection,
    onConnection: (listener) => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    rooms: () => rooms,
    onRooms: (listener) => {
      roomListeners.add(listener);
      return () => roomListeners.delete(listener);
    },
    openRoomId: () => options.open,
    openRoom: vi.fn(),
    onHostMessages: (listener) => {
      hostListeners.add(listener);
      return () => hostListeners.delete(listener);
    },
    onOther: (listener) => {
      otherListeners.add(listener);
      return () => otherListeners.delete(listener);
    },
    sendClient: async () => true,
    sendInner: vi.fn(async (_room: string, message: Record<string, unknown>) => {
      if (typeof message['ref'] === 'number') lastRef.set(String(message['t']), message['ref']);
      return true;
    }),
    forget: vi.fn(async () => undefined),
    ...(machines
      ? {
          apiVersion: 2,
          loaderVersion: '2',
          machines: () => machines ?? [],
          onMachines: (listener: (machines: readonly LoaderMachine[]) => void) => {
            machineListeners.add(listener);
            return () => machineListeners.delete(listener);
          },
          ...(options.withoutOpenMachine ? {} : { openMachine: vi.fn() }),
        }
      : {}),
  };
  return {
    api,
    setMachines: (next: LoaderMachine[]) => {
      machines = next;
      for (const listener of machineListeners) listener(next);
    },
    setRooms: (next: RoomInfo[]) => {
      rooms = next;
      for (const listener of roomListeners) listener(next);
    },
    setConnection: (next: DeviceClientState) => {
      connection = next;
      for (const listener of stateListeners) listener(next);
    },
    deliver: (room: string, messages: Record<string, unknown>[]) => {
      for (const listener of hostListeners) listener(room, messages);
    },
    /** The computer answers the latest request of a kind, with its number — as the host does. */
    other: (room: string, message: Record<string, unknown>, to = 'pushQuery') => {
      const ref = lastRef.get(to);
      const answer = ref === undefined ? message : { ...message, ref };
      for (const listener of otherListeners) listener(room, answer);
    },
  };
}

const scope = globalThis as Record<string, unknown>;

/** A browser with no push — what the frame tests run in unless they say otherwise. */
const NO_PUSH: PushPlatform = {
  support: () => 'unsupported',
  permission: () => 'default',
  pushManager: async () => undefined,
};

async function renderPhone(
  options: Parameters<typeof fakeLoader>[0],
  pushPlatform: PushPlatform = NO_PUSH,
) {
  const loader = fakeLoader(options);
  scope[LOADER_API_GLOBAL] = loader.api;
  vi.resetModules();
  const { RemoteApp } = await import('./RemoteApp');
  render(<RemoteApp pushPlatform={pushPlatform} />);
  return loader;
}

const ready = (room: string, name: string): RoomInfo => ({ room, name, state: 'ready' });

afterEach(() => {
  delete scope[LOADER_API_GLOBAL];
  vi.restoreAllMocks();
});

describe("the phone's frame", () => {
  it("shows the open window's chat, its name and the connection", async () => {
    await renderPhone({ open: 'r1', rooms: [ready('r1', 'wingman')] });

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('wingman');
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByTestId('chat')).toBeTruthy();
  });

  it('shows the windows when none is open', async () => {
    await renderPhone({ rooms: [ready('r1', 'one'), ready('r2', 'two')] });

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Windows');
    expect(screen.getByText('one')).toBeTruthy();
    expect(screen.getByText('two')).toBeTruthy();
    expect(screen.queryByTestId('chat')).toBeNull();
  });

  it('shows how many questions the other windows wait on, and opens one', async () => {
    const loader = await renderPhone({
      open: 'r1',
      rooms: [ready('r1', 'one'), ready('r2', 'two')],
    });

    act(() => loader.deliver('r2', [{ type: 'uiDialog', id: 'q1' }]));
    expect(screen.getByLabelText('1 questions in other windows')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Windows' }));
    expect(screen.getByLabelText('1 questions waiting')).toBeTruthy();
    fireEvent.click(screen.getByText('two'));

    expect(loader.api.openRoom).toHaveBeenCalledWith('r2');
  });

  it('does not count the questions of a window that is no longer listed', async () => {
    const loader = await renderPhone({
      open: 'r1',
      rooms: [ready('r1', 'one'), ready('r2', 'two')],
    });
    act(() => loader.deliver('r2', [{ type: 'uiDialog', id: 'q1' }]));
    expect(screen.getByLabelText('1 questions in other windows')).toBeTruthy();

    act(() => loader.setRooms([ready('r1', 'one')]));

    expect(screen.queryByLabelText(/questions in other windows/)).toBeNull();
  });

  it('goes back to the chat when the open window is chosen from the list', async () => {
    const loader = await renderPhone({ open: 'r1', rooms: [ready('r1', 'one')] });
    fireEvent.click(screen.getByRole('button', { name: 'Windows' }));

    fireEvent.click(screen.getByText('one'));

    expect(loader.api.openRoom).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('one');
  });

  it('does not open a window that cannot be reached, and says why', async () => {
    const loader = await renderPhone({
      rooms: [
        {
          room: 'r1',
          name: 'old',
          state: 'failed',
          problem: { code: 'update-relay', message: 'Update your relay.' },
        },
      ],
    });

    const item = screen.getByText('old').closest('button') as HTMLButtonElement;
    expect(item.disabled).toBe(true);
    expect(screen.getByText('Update your relay.')).toBeTruthy();
    fireEvent.click(item);
    expect(loader.api.openRoom).not.toHaveBeenCalled();
  });

  it('says when the open window has closed', async () => {
    const loader = await renderPhone({ open: 'r1', rooms: [ready('r1', 'one')] });

    act(() => loader.setRooms([]));

    expect(screen.getByText(/This VS Code window has closed/)).toBeTruthy();
  });

  it('follows the connection', async () => {
    const loader = await renderPhone({ open: 'r1', rooms: [ready('r1', 'one')] });

    act(() => loader.setConnection({ kind: 'offline', retryInMs: 5000 }));

    expect(screen.getByText('Computer offline')).toBeTruthy();
  });

  it('asks before it forgets the computer', async () => {
    const loader = await renderPhone({ rooms: [ready('r1', 'one'), ready('r2', 'two')] });
    const confirm = vi.spyOn(window, 'confirm');

    confirm.mockReturnValueOnce(false);
    fireEvent.click(screen.getByText('Forget this computer'));
    expect(loader.api.forget).not.toHaveBeenCalled();

    confirm.mockReturnValueOnce(true);
    fireEvent.click(screen.getByText('Forget this computer'));
    expect(loader.api.forget).toHaveBeenCalledTimes(1);
  });

  it('says so when it runs without its loader', async () => {
    vi.resetModules();
    const { RemoteApp } = await import('./RemoteApp');

    render(<RemoteApp />);

    expect(screen.getByText(/runs inside the Wingman page/)).toBeTruthy();
  });
});

describe('the other computers — a loader of version 2', () => {
  /** A computer as loader 2 lists it. */
  function machine(id: string, over: Partial<LoaderMachine> = {}): LoaderMachine {
    return { machine: id, connection: 'online', rooms: 1, waiting: 0, open: false, ...over };
  }

  const THIS = machine('m-this', { appName: 'Sqowe Wingman', computerName: 'MacBook', open: true });

  it('offers the other computer by its names, and opens the list of computers', async () => {
    const loader = await renderPhone({
      rooms: [ready('r1', 'one')],
      machines: [THIS, machine('m-pilot', { appName: 'Sqowe Pilot', computerName: 'MacBook' })],
    });

    const item = screen.getByText('Other computers').closest('button') as HTMLButtonElement;
    expect(item.textContent).toContain('Sqowe Pilot — MacBook');
    fireEvent.click(item);
    expect(loader.api.openMachine).toHaveBeenCalledWith(undefined);
  });

  it('names a pairing made before the names as Wingman, and counts several computers', async () => {
    const loader = await renderPhone({
      rooms: [ready('r1', 'one')],
      machines: [THIS, machine('m-old')],
    });
    expect(screen.getByText('Sqowe Wingman')).toBeTruthy();

    act(() => loader.setMachines([THIS, machine('m-old'), machine('m-pilot', { appName: 'Sqowe Pilot' })]));
    expect(screen.getByText('2 paired')).toBeTruthy();
  });

  it('shows the questions waiting on the other computers — in the list and on the bar', async () => {
    const loader = await renderPhone({
      open: 'r1',
      rooms: [ready('r1', 'one'), ready('r2', 'two')],
      machines: [THIS, machine('m-pilot', { appName: 'Sqowe Pilot', waiting: 2 })],
    });
    expect(screen.getByLabelText('2 questions on other computers')).toBeTruthy();

    act(() => loader.deliver('r2', [{ type: 'uiDialog', id: 'q1' }]));
    expect(screen.getByLabelText('3 questions in other windows and on other computers')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Windows' }));
    const item = screen.getByText('Other computers').closest('button') as HTMLButtonElement;
    expect(item.querySelector('[aria-label="2 questions on other computers"]')).toBeTruthy();

    // The other computer's question was answered.
    act(() => loader.setMachines([THIS, machine('m-pilot', { appName: 'Sqowe Pilot' })]));
    expect(screen.queryByLabelText(/on other computers/)).toBeNull();
  });

  it('offers to pair another computer when this is the only one, through the list of computers', async () => {
    // The loader opens a single pairing straight into its window.
    const loader = await renderPhone({ open: 'r1', rooms: [ready('r1', 'one')], machines: [THIS] });

    fireEvent.click(screen.getByRole('button', { name: 'Windows' }));
    expect(screen.queryByText('Other computers')).toBeNull();
    const item = screen.getByText('Pair another computer').closest('button') as HTMLButtonElement;
    expect(item.textContent).toContain('Opens the list of your computers');
    fireEvent.click(item);
    expect(loader.api.openMachine).toHaveBeenCalledWith(undefined);
  });

  it('follows the computers: "Other computers" once there is another, pairing again when it is gone', async () => {
    const loader = await renderPhone({ rooms: [ready('r1', 'one')], machines: [THIS] });

    act(() => loader.setMachines([THIS, machine('m-pilot', { appName: 'Sqowe Pilot' })]));
    expect(screen.getByText('Other computers')).toBeTruthy();
    expect(screen.queryByText('Pair another computer')).toBeNull();

    act(() => loader.setMachines([THIS]));
    expect(screen.getByText('Pair another computer')).toBeTruthy();
    expect(screen.queryByText('Other computers')).toBeNull();
  });

  it('offers nothing to a loader of version 1', async () => {
    await renderPhone({ rooms: [ready('r1', 'one')] });
    expect(screen.queryByText('Other computers')).toBeNull();
    expect(screen.queryByText('Pair another computer')).toBeNull();
  });

  it('offers nothing when the loader has no way to its list of computers', async () => {
    await renderPhone({
      rooms: [ready('r1', 'one')],
      machines: [THIS, machine('m-pilot')],
      withoutOpenMachine: true,
    });
    expect(screen.queryByText('Other computers')).toBeNull();
    expect(screen.queryByText('Pair another computer')).toBeNull();
  });
});

describe("the phone's notifications", () => {
  // A VAPID public key: 65 bytes, an uncompressed point.
  const KEY = (() => {
    const bytes = new Uint8Array(65).fill(1);
    bytes[0] = 0x04;
    return base64UrlEncode(bytes);
  })();

  function browser(permission: 'default' | 'granted' = 'default'): PushPlatform & {
    subscribe: { mock: { calls: unknown[][] } };
  } {
    const subscribe = vi.fn(async (_options: unknown) => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/1',
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/1' }),
      unsubscribe: async () => true,
    }));
    return {
      support: () => 'available',
      permission: () => permission,
      pushManager: async () => ({ getSubscription: async () => null, subscribe }),
          subscribe,
    };
  }

  it('are offered with the windows, and turned on with a tap', async () => {
    const platform = browser();
    const loader = await renderPhone({ rooms: [ready('r1', 'one')] }, platform);
    expect(screen.getByText('Checking notifications…')).toBeTruthy();
    expect(loader.api.sendInner).toHaveBeenCalledWith('r1', { t: 'pushQuery', ref: expect.any(Number) });

    await act(async () => {
      // The push manager is ready first, then the computer answers.
      await new Promise((resolve) => setTimeout(resolve, 0));
      loader.other('r1', { t: 'pushStatus', publicKey: KEY, subscribed: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Turn on notifications' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(platform.subscribe).toHaveBeenCalledTimes(1);
    expect(loader.api.sendInner).toHaveBeenCalledWith(
      'r1',
      expect.objectContaining({ t: 'pushSubscribe', vapidPublicKey: KEY }),
    );
    await act(async () => {
      loader.other('r1', { t: 'pushStatus', publicKey: KEY, subscribed: true }, 'pushSubscribe');
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByRole('button', { name: 'Turn off notifications' })).toBeTruthy();
  });

  it('send an iPhone in a Safari tab to the Home Screen app', async () => {
    await renderPhone(
      { rooms: [ready('r1', 'one')] },
      { ...NO_PUSH, support: () => 'needs-home-screen' },
    );
    expect(screen.getByText(/notifications reach only the Home Screen app/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /notifications/ })).toBeNull();
  });

  it('say what the computer cannot do', async () => {
    const loader = await renderPhone({ rooms: [ready('r1', 'one')] }, browser());
    await act(async () => {
      loader.other('r1', { t: 'pushStatus', subscribed: false, problem: 'unavailable' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText('The computer cannot send notifications right now.')).toBeTruthy();
  });

  it("say that the computer did not take the phone's subscription", async () => {
    const loader = await renderPhone({ rooms: [ready('r1', 'one')] }, browser());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      loader.other('r1', { t: 'pushStatus', publicKey: KEY, subscribed: false, problem: 'refused' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByRole('alert').textContent).toBe(
      'The computer did not take this phone\u2019s subscription.',
    );
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
  });

  it("say that the browser's push service is not one Wingman sends to", async () => {
    const loader = await renderPhone({ rooms: [ready('r1', 'one')] }, browser());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      loader.other('r1', {
        t: 'pushStatus',
        publicKey: KEY,
        subscribed: false,
        problem: 'unsupported-service',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText("This browser's push service is not one Wingman sends to.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: /notifications/ })).toBeNull();
  });
});

/**
 * The push client says what went wrong as a code, and why push is
 * unavailable as a reason; the words are Wingman's. Every code the kit can
 * give is listed here with the sentence the phone shows for it.
 */
describe("the words of the phone's notifications", () => {
  const MESSAGES: ReadonlyArray<[PushMessage, string]> = [
    ['not-ready', 'Not ready yet — try again in a moment.'],
    ['on-not-sent', 'Not sent — the phone is not connected to the computer.'],
    ['not-allowed', 'Notifications were not allowed.'],
    ['on-failed', 'Notifications could not be turned on.'],
    ['off-not-sent', 'Not sent — the phone is not connected to the computer. Try again.'],
    ['off-no-answer', 'The computer did not answer. Try again.'],
    ['off-failed', 'The computer could not turn notifications off. Try again.'],
    ['refused', 'The computer did not take this phone\u2019s subscription.'],
  ];
  const REASONS: ReadonlyArray<[PushUnavailableReason, string]> = [
    ['browser', 'This browser did not offer notifications to the page. Reload it to try again.'],
    ['computer', 'The computer cannot send notifications right now.'],
    ['unsupported-service', "This browser's push service is not one Wingman sends to."],
  ];
  /** The section only calls turnOn and turnOff, and only on a tap. */
  const controller = { turnOn: vi.fn(), turnOff: vi.fn() } as unknown as PushController;

  async function section() {
    vi.resetModules();
    return import('./RemoteApp');
  }

  it('word every code and every reason', async () => {
    const { PUSH_MESSAGE_TEXT, PUSH_UNAVAILABLE_TEXT } = await section();
    expect(Object.keys(PUSH_MESSAGE_TEXT).sort()).toEqual(MESSAGES.map(([code]) => code).sort());
    expect(Object.keys(PUSH_UNAVAILABLE_TEXT).sort()).toEqual(
      REASONS.map(([reason]) => reason).sort(),
    );
  });

  it.each(MESSAGES)('show %s beside off and beside on', async (code, text) => {
    const { PushSection } = await section();
    const { unmount } = render(
      <PushSection view={{ kind: 'off', message: code }} controller={controller} />,
    );
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
    unmount();

    render(<PushSection view={{ kind: 'on', message: code }} controller={controller} />);
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(screen.getByRole('button', { name: 'Turn off notifications' })).toBeTruthy();
  });

  it('show no alert when there is no message', async () => {
    const { PushSection } = await section();
    render(<PushSection view={{ kind: 'off' }} controller={controller} />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(REASONS)('say why notifications are unavailable: %s', async (reason, text) => {
    const { PushSection } = await section();
    render(<PushSection view={{ kind: 'unavailable', reason }} controller={controller} />);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe("the phone's notifications, in StrictMode", () => {
  it('ask the computer and become usable when React runs the effect twice', async () => {
    const loader = fakeLoader({ rooms: [ready('r1', 'one')] });
    scope[LOADER_API_GLOBAL] = loader.api;
    vi.resetModules();
    const { RemoteApp } = await import('./RemoteApp');
    const platform: PushPlatform = {
      support: () => 'available',
      permission: () => 'default',
      pushManager: async () => ({ getSubscription: async () => null, subscribe: vi.fn() }),
        };
    render(
      <StrictMode>
        <RemoteApp pushPlatform={platform} />
      </StrictMode>,
    );
    expect(loader.api.sendInner).toHaveBeenCalledWith('r1', { t: 'pushQuery', ref: expect.any(Number) });
    const key = new Uint8Array(65).fill(1);
    key[0] = 0x04;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      loader.other('r1', { t: 'pushStatus', publicKey: base64UrlEncode(key), subscribed: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByRole('button', { name: 'Turn on notifications' })).toBeTruthy();
  });
});
