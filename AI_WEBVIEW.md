# AI rules — Webview UI (React + Vite + Zustand)

Scope: `webview-ui/**` — the React app rendered inside the VS Code webview. See
[ARCHITECTURE.md](ARCHITECTURE.md) for placement. The webview has no Node, no `vscode` module, and
no filesystem; its only channel to the host is `postMessage`.

## Stack

- React + **Vite** build, **Zustand** for state, TypeScript `strict`.
- Mirror the Sqowe Pilot / Open Cowork renderer patterns where it eases component reuse.
- Markdown via `react-markdown` + remark/rehype. Always keep the **clean source string**
  alongside the rendered output so copy buttons copy data, not rendered pixels.

## Security (non-negotiable)

- Strict **Content-Security-Policy with a per-load nonce**. No inline `<script>`/`<style>` without
  the nonce; no remote origins.
- Load every asset (JS, CSS, fonts, images) through `webview.asWebviewUri`.
- Treat the webview as untrusted UI: never `eval`, never inject unsanitized HTML.

## Theming

- Use VS Code theme CSS variables (`--vscode-*`) for all colors, fonts, and spacing so the UI
  auto-matches the user's editor theme. Do not hardcode hex colors.

## Host ↔ webview messaging

- All messages use the typed contract in `src/shared/messages.ts` (shared by host and webview).
  Add a new message type there first; never send ad-hoc, untyped payloads.
- **Coalesce streaming `message_update` deltas per animation frame** — do not re-render on every
  delta (avoids host↔webview message storms).
- **Virtualize** the message list for long sessions.

## The pairing card

The QR code a phone scans to be paired is **drawn**, not embedded: the host computes the matrix
and the webview renders it as an SVG. A `data:` image would mean a CSP change, and injected HTML
is not allowed in the webview at all. The matrix is plain data — one string per row — and the
webview turns it into a single path.

The code itself is black on white whatever the theme: a QR code is read by contrast, and a themed
one would fail on a light phone screen. Everything *around* it uses the theme variables, as the
rest of the webview does.

## Remote Control phone builds

The phone UI is a separate Vite build; the loader it runs in is the relay's. Their design and
as-built decisions live in [docs/design/remote-control.md](docs/design/remote-control.md) and, for
what moved into the Sqowe remote kit, [docs/design/remote-kit-adoption.md](docs/design/remote-kit-adoption.md).

- **The UI is delivered by the extension.** `vite.config.remote.ts` builds exactly `main.js` and
  `main.css` into `dist/remote/`; both ship in the VSIX. The build-time channel alias replaces
  `vscodeApi.ts` with `src/remote/remoteApi.ts`, and `__WINGMAN_REMOTE__` removes controls that only
  VS Code can perform. Do not add a runtime remote branch to the VS Code bundle.
- **The loader belongs to the relay.** It is built and served by the `wingman-relay` repository
  (the kit's loader package; loader 2 is called **Sqowe Remote**), under that repository's
  `AI_LOADER.md`. It owns pairing (one per computer), non-extractable device keys in IndexedDB, a
  connection to every paired computer, UI caching and hash verification, and a service worker
  registration per computer. Nothing of it is built here or shipped in the VSIX.
- **The loader is a versioned pipe.** `loader-api` of `@sqowe/remote-protocol` is the
  `window.wingmanLoader` contract; its API version only grows, and the UI checks `apiVersion`
  before it uses what a later version added — an old loader must keep running a new UI. Unknown
  inner messages pass through to the delivered UI so a new extension feature does not require a
  loader update. The host and `remoteApi.ts` both apply the shared allow-list.
- **Push goes through this computer's own registration.** With loader API 2 or later, the kit's
  `PushController` (`remote-push-client` of `@sqowe/remote-protocol`) subscribes only through
  `pushRegistration()`, and waits — at start, never inside the tap — for its worker to be active:
  `subscribe()` refuses a registration without one. Never fall back to the page's shared
  registration or `window.pushManager`: a registration holds one subscription, and
  every paired computer has its own key, so a shared one lets one computer's subscription replace
  another's. Loader 1 has one computer and keeps the page's registration.
- **The push client's words are Wingman's.** The kit's `PushView` says what went wrong as a code
  (`PushMessage`) and why push is unavailable as a reason (`PushUnavailableReason`);
  `RemoteApp.tsx` words each one in `PUSH_MESSAGE_TEXT` and `PUSH_UNAVAILABLE_TEXT`, typed as a
  `Record` over the code, so a code a new kit version adds fails the typecheck until it is worded.
  Never show a code itself.
- **Several computers, one UI at a time.** The loader shows no controls of its own over an app's
  UI, and opens a single pairing straight into it. With loader 2, the windows list always reaches
  the loader's list of computers through `openMachine(undefined)`: as "Other computers" when there
  are others (`machines()`, `onMachines()`, with the questions waiting on them), and as "Pair
  another computer" when this is the only one. Do not hide the entry when there is one pairing:
  it is then the only way to the loader's "Pair another computer", and on iPhone and iPad a
  pairing link opened in Safari does not reach the Home Screen app, whose storage is its own.
- **The phone does not use window messages.** Host messages arrive through the loader's callbacks,
  not `window.postMessage`. Copy and link opening are local phone actions; prompts are text only,
  and messages that act on the computer are never sent.
- **The UI runs under the loader's CSP.** Scripts and styles come only from the relay or verified
  `blob:` URLs; there is no inline or third-party code, and fonts are inlined into the one CSS file.
  The loader refuses framing, and the relay sends `frame-ancestors 'none'` as a header. Do not
  solve a phone asset problem by asking the relay to weaken its CSP.
- **The phone theme is its own.** `src/remote/theme.css` defines the shared `--vscode-*` variables
  for light and dark and follows `prefers-color-scheme`; the oldest supported target is iOS 16.4.

## State & persistence

- Keep the agent event stream as data in the store and render components from it. Don't store
  pre-rendered strings.
- `retainContextWhenHidden` is set host-side for continuity; still treat webview state as
  ephemeral and rehydratable from the host.
