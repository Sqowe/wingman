/**
 * What the loader needs from the phone's browser, beyond the protocol.
 *
 * - **gunzip** — the UI arrives compressed; the browser's
 *   `DecompressionStream` unpacks it, and is stopped at a bound so that a
 *   small stream cannot unpack to gigabytes.
 * - **running the UI** — the UI's two files become `blob:` URLs: the page's
 *   security policy allows scripts and styles from the relay and from
 *   `blob:`, and nothing else (design doc §8.1).
 * - **the device's name** — a guess the user can change, shown in VS Code's
 *   approval.
 * - **where the page runs** — an iPhone's Home Screen app keeps its storage
 *   apart from Safari's, so a phone paired in a Safari tab is not paired in
 *   the app (§5.2).
 */

import type { RemoteGunzip, RemoteUiFiles } from '@shared/remote-ui-container';
import { REMOTE_MAX_DEVICE_NAME_CHARS } from '@shared/remote-messages';

/** Unpack gzip with the browser's own decompression, at most `maxBytes`. */
export const browserGunzip: RemoteGunzip = async (compressed, maxBytes) => {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new Error(`the UI unpacks to more than ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

/** Where the UI's files are put into the page. */
export interface UiTarget {
  /** Add the stylesheet. */
  addStyle(url: string): void;
  /** Add the script; resolves when it has run, rejects when it did not load. */
  addScript(url: string): Promise<void>;
  createUrl(blob: Blob): string;
}

/** The page itself. */
export const documentTarget: UiTarget = {
  addStyle(url) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = url;
    document.head.appendChild(link);
  },
  addScript(url) {
    return new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('the UI did not load'));
      document.body.appendChild(script);
    });
  },
  createUrl(blob) {
    return URL.createObjectURL(blob);
  },
};

/** Put the UI's files into the page, the style first. */
export async function runUi(files: RemoteUiFiles, target: UiTarget = documentTarget): Promise<void> {
  if (files.css.length > 0) {
    target.addStyle(target.createUrl(new Blob([files.css], { type: 'text/css' })));
  }
  await target.addScript(target.createUrl(new Blob([files.js], { type: 'text/javascript' })));
}

/**
 * Start the page again whenever its fragment changes.
 *
 * The loader reads the fragment once, when it starts: it names the room to
 * open (`#room=…`, `#rooms`) or carries a pairing link. A tapped
 * notification moves a page that is open already to its room's address —
 * and when only the fragment differs, the browser changes it without
 * loading the page, so nothing would read it. Loading the page again makes
 * the fragment the start of a new run. The loader's own changes to the
 * address (`history.replaceState`) do not fire this.
 */
export function restartOnFragmentChange(target: Window, reload: () => void): () => void {
  const listener = (): void => reload();
  target.addEventListener('hashchange', listener);
  return () => target.removeEventListener('hashchange', listener);
}

/** A name for the phone, from what the browser says it is. */
export function guessDeviceName(userAgent: string, maxTouchPoints = 0): string {
  const ua = userAgent;
  // An iPad asks for the desktop site and calls itself a Mac; a Mac has no
  // touch screen.
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)
      ? 'iPad'
      : /Android/.test(ua)
        ? /Mobile/.test(ua)
          ? 'Android phone'
          : 'Android tablet'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Phone';
  const browser = /EdgiOS|EdgA|Edg\//.test(ua)
    ? 'Edge'
    : /FxiOS|Firefox\//.test(ua)
      ? 'Firefox'
      : /CriOS|Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '';
  const name = browser ? `${device} ${browser}` : device;
  return name.slice(0, REMOTE_MAX_DEVICE_NAME_CHARS);
}

/** Where the page runs. */
export interface PageKind {
  /** An iPhone or iPad. */
  ios: boolean;
  /** Opened from the Home Screen, not in a browser tab. */
  installed: boolean;
}

export function pageKind(): PageKind {
  const nav = navigator as Navigator & { standalone?: boolean };
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const installed =
    nav.standalone === true ||
    (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
  return { ios, installed };
}
