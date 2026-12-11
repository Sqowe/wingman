# Sqowe Wingman

A standalone VS Code extension that is a graphical front-end ("skin") over the
[`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
agent ("pi"). The extension host spawns `pi --mode rpc` as a child process, renders pi's agent
event stream natively in a webview, and wires pi's `edit` tool into VS Code's diff editor.

> Status: **Phases 0–8 complete (2026-06-24)** — scaffold, pi RPC transport, core chat,
> tool cards, native diff, native commands (slash menu + built-ins + session stats), the
> native extension-UI protocol bridge, sessions (list / switch / resume, scoped to the
> workspace), and config / trust (project-trust gate + multi-root folder picker) are all
> built and tested. Phase 9 (packaging) is next.
> [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) is the authoritative design source;
> see its milestone table for per-phase as-built notes.
>
> Build & test: `npm run build` (esbuild host + Vite webview and the phone's UI),
> `npm test` (host vitest + webview vitest), `npm run typecheck`. Currently 1334 host + 495
> webview unit tests.
>
> **Remote Control** — continuing the session that is open in VS Code from a phone or another
> browser — is built (stages 1–7): the crypto and the protocol, the host's connection, the
> pairing, the phones' side of the session, the phone page, the DialogBroker — every question on
> every surface, the first answer wins — and push notifications. The checks on physical phones
> are still open. The phone's UI builds into `dist/remote/` (shipped in the VSIX). The design is
> [docs/design/remote-control.md](docs/design/remote-control.md); the relay the user runs
> themselves lives in a **separate repository**, `~/src/wingman-relay`.
>
> **The Sqowe remote kit** (2026-12-11, [docs/design/remote-kit-adoption.md](docs/design/remote-kit-adoption.md)):
> the app-neutral parts of Remote Control live in `~/src/wingman-relay` — the protocol, the
> host's side and the mock relay as the npm package `@sqowe/remote-protocol` (`/host`,
> `/testing`), and the phone's loader, **Sqowe Remote**, which the relay builds and serves
> (loader 2). Until the package's first publish it is a `file:` dependency on
> `../wingman-relay/packages/remote-protocol`, installed as a copy: after a kit change, run
> `npm run build:packages` there, then `rm -rf node_modules/@sqowe/remote-protocol && npm install`
> here. Don't push the GitHub mirror before the package is on npm.

## Read before making changes

1. [ARCHITECTURE.md](ARCHITECTURE.md) — system structure, components, stability zones.
2. The relevant `AI_*.md` file(s) for the code you are touching — coding rules (see below).
3. [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) — phased plan, settled decisions, key
   implementation notes.
4. `docs/chats/` — prior design conversations that produced the plan.

## Coding rules live in `AI_*.md` (do not duplicate them here)

| File | Scope |
| --- | --- |
| [AI_EXTENSION_HOST.md](AI_EXTENSION_HOST.md) | Extension host (Node / TypeScript): VS Code API, esbuild, transport, diff service |
| [AI_WEBVIEW.md](AI_WEBVIEW.md) | Webview UI (React + Vite + Zustand): CSP, theming, host↔webview messaging |
| [AI_PI_RPC.md](AI_PI_RPC.md) | The pi RPC contract: JSONL framing, command/event split, extension-UI sub-protocol |

`ARCHITECTURE.md` and the `AI_*.md` files must not redefine or duplicate each other's content.

## Working agreement

- **Confirm before acting.** Never create, edit, or delete files, run state-changing commands,
  or write to external systems without explicit user approval. First explain the situation,
  propose specifics (which files, what changes, what commands), then wait for a clear "yes."
  Read-only work (reading, searching, analyzing, answering) needs no confirmation.
  Exception: if the user says "just do it" / "go ahead," proceed directly.
- **Don't commit unprompted.** Run `git add` / `git commit` / `git push` only when the user
  explicitly asks for it — never as an unrequested side-effect of another task.
- **Stop and ask** if anything is unclear or contradictory.

## Tooling

- Node + npm. The extension host is bundled with **esbuild**; the webview is built with **Vite**.
- Packaging via `@vscode/vsce` — a single universal VSIX (no native binaries are bundled, because
  pi runs as an RPC sidecar and keeps its native bits in its own install).
- No Python, Docker, or backend services are part of this project.
