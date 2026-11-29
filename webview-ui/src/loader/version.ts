/**
 * The loader's own version — the number it sends in `hello`, and the one the
 * host compares with what it needs (`REMOTE_LOADER_MIN_VERSION` in
 * `src/remote/device-session.ts`). The build writes it into `version.txt`,
 * which the relay's copy command records in its `VERSION` file.
 *
 * Raise it when the loader changes in a way the host has to know about; the
 * host then asks a relay with an older loader to be updated.
 */
export const LOADER_VERSION = '1';
