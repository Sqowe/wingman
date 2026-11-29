/**
 * The phone's frame around the chat — the bar, the windows, the questions
 * they wait on.
 *
 * The chat is the panel's own app, tested on its own; here it is a stub.
 * The loader is made by hand and published before the frame is loaded, the
 * way the real one is before the UI runs.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeviceClientState, RoomInfo } from '@shared/remote-device-client';
import { LOADER_API_GLOBAL, type WingmanLoaderApi } from './loader-api';

vi.mock('../App', () => ({ default: () => <div data-testid="chat">the chat</div> }));

type HostListener = (room: string, messages: readonly Record<string, unknown>[]) => void;

function fakeLoader(options: { open?: string; rooms: RoomInfo[]; connection?: DeviceClientState }) {
  let rooms = options.rooms;
  let connection: DeviceClientState = options.connection ?? { kind: 'online' };
  const roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  const stateListeners = new Set<(state: DeviceClientState) => void>();
  const hostListeners = new Set<HostListener>();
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
    onOther: () => () => undefined,
    sendClient: async () => true,
    sendInner: async () => true,
    forget: vi.fn(async () => undefined),
  };
  return {
    api,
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
  };
}

const scope = globalThis as Record<string, unknown>;

async function renderPhone(options: Parameters<typeof fakeLoader>[0]) {
  const loader = fakeLoader(options);
  scope[LOADER_API_GLOBAL] = loader.api;
  vi.resetModules();
  const { RemoteApp } = await import('./RemoteApp');
  render(<RemoteApp />);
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

    expect(screen.getByRole('heading').textContent).toBe('wingman');
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByTestId('chat')).toBeTruthy();
  });

  it('shows the windows when none is open', async () => {
    await renderPhone({ rooms: [ready('r1', 'one'), ready('r2', 'two')] });

    expect(screen.getByRole('heading').textContent).toBe('Windows');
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
    expect(screen.getByRole('heading').textContent).toBe('one');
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
