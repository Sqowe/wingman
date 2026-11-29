/**
 * Wraps VS Code's acquireVsCodeApi() — which may be called exactly once per webview load.
 *
 * Import `vscode` from this module wherever the webview needs to post messages
 * to the host or read/write persisted state.
 *
 * The phone page is a second build of the same app, and its build swaps this
 * module for `remote/remoteApi.ts`, which has the same exports (design doc
 * §8). So what the two surfaces do differently goes through here.
 */
import type { HostMessage, WebviewMessage } from '@shared/messages';

// VS Code injects this function into the webview's global scope at runtime.
declare function acquireVsCodeApi(): {
  /** Send a typed message to the extension host. */
  postMessage(message: WebviewMessage): void;
  /** Retrieve the state previously saved with setState(). */
  getState<T = unknown>(): T | undefined;
  /** Persist state across webview hide/show cycles. */
  setState<T>(newState: T): T;
};

export const vscode = acquireVsCodeApi();

/**
 * Listen to the host's messages — VS Code posts them to the webview's window.
 *
 * The phone's build hears its host through the loader instead, where nothing
 * else on the page can post a message.
 */
export function onHostMessage(handler: (message: HostMessage) => void): () => void {
  const listener = (event: MessageEvent<HostMessage>): void => handler(event.data);
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}
