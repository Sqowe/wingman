/**
 * The phone page's UI — the bundle the extension delivers to the phone.
 *
 * The phone always runs the UI of the **installed extension**, not a copy
 * that lives in the relay: a self-hosted relay lags behind the Marketplace
 * extension, and the phone must not. So the extension sends the bundle
 * through the encrypted channel, and the relay's loader only carries it.
 *
 * ## What the bundle is
 *
 * The remote build emits **one JavaScript file and one CSS file**. They
 * travel as one container — the JSON of `{js, css}` — gzip-compressed and
 * base64-encoded, because the loader has to turn them into two `blob:` URLs
 * and it must be able to check them before it runs them.
 *
 * The **hash is over the container's uncompressed bytes**: it covers
 * everything the phone is about to run, so a bundle that was changed in
 * transit, or a cache that holds something else, is refused (design doc
 * §8.1).
 *
 * The bundle holds no secrets, so compressing it before encrypting is safe
 * here — which is not true of transcript data, and nothing else is
 * compressed.
 *
 * ## The files
 *
 * The remote build writes `main.js` and `main.css` into the extension's
 * `dist/remote/`. Before that build exists there is no bundle, and the
 * provider says so: the phone is told that this build of Wingman has no
 * phone page.
 */

import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex, type RemoteCrypto } from '../shared/remote-crypto';
import { packUiContainer } from '../shared/remote-ui-container';
import type { RemoteUiBundle, RemoteUiProvider } from './device-session';

/**
 * Compress without holding the extension host up.
 *
 * The bundle is a few hundred kilobytes, and compressing it at the best
 * level takes a while: the synchronous call would stop every other window's
 * work in the extension host for that long.
 */
const gzipAsync = promisify(gzip);

/** The name of the JavaScript file the remote build writes. */
export const REMOTE_UI_JS_FILE = 'main.js';

/** The name of the CSS file the remote build writes. */
export const REMOTE_UI_CSS_FILE = 'main.css';

/** How the UI bundle is set up. */
export interface RemoteUiBundleOptions {
  /** The directory the remote build wrote to — `dist/remote`. */
  dir: string;
  /** The version of the extension the bundle belongs to. */
  version: string;
  /** The platform's WebCrypto — for the digest. */
  crypto: RemoteCrypto;
  /** Where the provider's own lines go — the extension's output channel. */
  log?: (line: string) => void;
}

/**
 * The phone page's UI, read from the extension's own build.
 *
 * The bundle is read once and kept: a phone that reconnects must get the
 * **same** bundle, and the hash the phone has cached has to match the one
 * the host sends.
 */
export class RemoteUiBundleProvider implements RemoteUiProvider {
  private readonly _options: RemoteUiBundleOptions;
  private _bundle?: RemoteUiBundle;
  /** The bundle that was read, and the failure that stopped it. */
  private _read?: Promise<RemoteUiBundle | undefined>;

  constructor(options: RemoteUiBundleOptions) {
    this._options = options;
  }

  /** The bundle of the installed extension, or none when there is none. */
  public async getBundle(): Promise<RemoteUiBundle | undefined> {
    if (this._bundle) return this._bundle;
    // One read at a time: two phones greeting at the same moment must not
    // read the build twice, and must not get two different bundles.
    this._read ??= this._readBundle();
    const bundle = await this._read;
    if (bundle) {
      this._bundle = bundle;
      return bundle;
    }
    // A failed read is **not** kept: the build may not have been made yet,
    // or the files may not have been where they should be. A phone that
    // greets later must be able to try again — the bundle it gets then is
    // the one of the build that is there now.
    this._read = undefined;
    return undefined;
  }

  private async _readBundle(): Promise<RemoteUiBundle | undefined> {
    try {
      const js = await readFile(path.join(this._options.dir, REMOTE_UI_JS_FILE), 'utf8');
      const css = await readFile(path.join(this._options.dir, REMOTE_UI_CSS_FILE), 'utf8');
      // The phone reads the container back with `readUiContainer` — one
      // module packs and reads it, so the two ends cannot drift apart.
      const container = packUiContainer({ js, css });
      const compressed = await gzipAsync(Buffer.from(container), { level: 9 });
      return {
        version: this._options.version,
        hash: await sha256Hex(this._options.crypto, container),
        bytes: container.length,
        data: compressed.toString('base64'),
      };
    } catch (err) {
      // No bundle — the remote build has not been made, or the files are
      // not where they should be. The phone is told that this build has no
      // phone page; the details are in the output channel.
      this._options.log?.(`[remote] the phone page's UI is not available: ${String(err)}`);
      return undefined;
    }
  }
}
