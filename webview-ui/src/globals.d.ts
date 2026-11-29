/**
 * Whether this is the phone page's build of the app (design doc §8).
 *
 * Set at build time — `false` in `vite.config.ts` (VS Code) and in the
 * tests, `true` in `vite.config.remote.ts` (the phone) — so the VS Code
 * bundle carries none of the phone's branches: the minifier drops them.
 * It hides what only VS Code can do; what the two surfaces do differently
 * at run time goes through `vscodeApi.ts`, which the phone build swaps.
 */
declare const __WINGMAN_REMOTE__: boolean;
