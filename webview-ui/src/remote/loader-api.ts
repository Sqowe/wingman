/**
 * The loader's interface to the phone page's UI.
 *
 * Two builds meet on the phone, and they come from different places:
 *
 * - the **loader** is served by the user's relay and is updated rarely —
 *   whenever the relay's owner copies a new one in;
 * - the **UI** is delivered by the extension through the encrypted channel,
 *   so it always matches the extension in the window (design doc §8.1).
 *
 * The loader holds the key, the connection and the sessions; the UI shows
 * the rooms and the conversation. This interface is everything that passes
 * between them, published by the loader as `window.wingmanLoader` before the
 * UI runs. It is **versioned and only ever grows**: a UI checks
 * `apiVersion` before it uses what a later version added, and a loader never
 * takes away what an earlier one offered — an old loader must keep running
 * every newer UI it is sent.
 *
 * The loader is a pipe for the host's messages: it passes them on as they
 * arrive, and the UI applies the allow-list (`remote-allow-list.ts`), which
 * belongs to the extension and changes with it.
 */

import type { DeviceClientState, RoomInfo } from '@shared/remote-device-client';

/** The name the loader publishes its interface under. */
export const LOADER_API_GLOBAL = 'wingmanLoader';

/** The version of the interface this file describes. */
export const LOADER_API_VERSION = 1;

/** Stop listening. */
export type Unsubscribe = () => void;

/** The interface, version 1. */
export interface WingmanLoaderApi {
  /** Which version of this interface the loader offers. */
  readonly apiVersion: number;
  /** The loader's own version — the one the host checks. */
  readonly loaderVersion: string;
  /** The hash of the UI that is running — the one this page was started with. */
  readonly uiHash: string;

  /** The connection to the relay. */
  connection(): DeviceClientState;
  onConnection(listener: (state: DeviceClientState) => void): Unsubscribe;

  /** The windows of the computer. */
  rooms(): RoomInfo[];
  onRooms(listener: (rooms: readonly RoomInfo[]) => void): Unsubscribe;

  /** The room the page has open. */
  openRoomId(): string | undefined;
  /**
   * Open another room — or none, to show the list. A room whose UI is not
   * the one running is opened by starting the page again with that room.
   */
  openRoom(room: string | undefined): void;

  /**
   * The host's messages, room by room, in the order they came. The first
   * listener is given what arrived before the UI was running.
   */
  onHostMessages(
    listener: (room: string, messages: readonly Record<string, unknown>[]) => void,
  ): Unsubscribe;
  /** Inner messages the loader does not handle itself — a later extension's. */
  onOther(listener: (room: string, message: Record<string, unknown>) => void): Unsubscribe;

  /** Send a message of the UI to a room's host — a `WebviewMessage`. */
  sendClient(room: string, message: Record<string, unknown>): Promise<boolean>;
  /** Send an inner message of the UI's own (a push subscription, say). */
  sendInner(room: string, message: Record<string, unknown>): Promise<boolean>;

  /** Forget the computer: delete the key and go back to pairing. */
  forget(): Promise<void>;
}

/** The loader's interface, if the page has one. */
export function loaderApi(): WingmanLoaderApi | undefined {
  const value = (globalThis as Record<string, unknown>)[LOADER_API_GLOBAL];
  if (!value || typeof value !== 'object') return undefined;
  const api = value as Partial<WingmanLoaderApi>;
  return typeof api.apiVersion === 'number' && api.apiVersion >= 1
    ? (value as WingmanLoaderApi)
    : undefined;
}
