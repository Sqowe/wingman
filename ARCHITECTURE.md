# Architecture Overview

## 1. Purpose of This Document

This document describes the structure and runtime model of **Sqowe Wingman** — a VS Code
extension that is a graphical front-end over the pi coding agent
(`@earendil-works/pi-coding-agent`). It is the architectural source of truth: what the components
are, how they connect, and which parts are stable vs. likely to change.

> Status: **Phases 0–8 and Remote Control stages 1–7 complete** (2026-12-03). The extension host,
> webview, pi RPC transport, chat and tool cards, native diff and commands, extension-UI protocol,
> sessions, config/trust, and Remote Control are built and tested. Remote Control's physical-phone
> validation is still being completed. Phase 9 (packaging) follows
> [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md); Remote Control's design and as-built record are
> [docs/design/remote-control.md](docs/design/remote-control.md). Its app-neutral parts moved into
> the Sqowe remote kit on 2026-12-11
> ([docs/design/remote-kit-adoption.md](docs/design/remote-kit-adoption.md)). This file describes
> the code as it is, not unbuilt structure.

This document does **not** define coding rules — see §8.

## 2. High-Level System Overview

Sqowe Wingman renders pi's agent event stream inside VS Code and wires pi's `edit` tool into the
native diff editor. It contains no LLM or agent loop of its own: it is a different front-end over
the same "brain" and configuration the pi CLI uses (`~/.pi/agent/` global + project `.pi/`).

Three runtime pieces:

- **Extension host** (Node / TypeScript) — owns the session lifecycle, the transport to pi, native
  commands, the diff service, and the host↔webview bridge.
- **Webview** (React) — renders chat, tool cards, and diffs; sends user input back to the host.
- **pi RPC sidecar** — `pi --mode rpc`, a child process (`cwd` = workspace folder) that runs the
  actual agent and streams JSONL events.

Optional Remote Control adds a phone browser and a user-hosted relay. The phone is another consumer
of the host's messages over an end-to-end encrypted channel; it does not own a second pi process.

```
┌──────────────────── VS Code ────────────────────┐
│  Extension Host (Node)          Webview (React)  │
│  ┌────────────────────┐  post   ┌─────────────┐  │
│  │ AgentController     │◄═══════►│ Chat UI     │  │
│  │  • AgentTransport   │ Message │ • ToolCard  │  │
│  │  • CommandHandlers  │         │ • Composer  │  │
│  │  • DiffService      │         │ • SlashMenu │  │
│  │  • UiProtocolBridge │         └─────────────┘  │
│  └─────────┬──────────┘                           │
│            │ JSONL (stdin/stdout)                 │
└────────────┼─────────────────────────────────────┘
             ▼
       pi --mode rpc   (child process, cwd = workspace folder)
             ▼  same ~/.pi/agent + project .pi/  →  LLM providers
```

## 3. Repository Structure

Target layout (see [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) §3 for detail):

- `/src` — extension host (Node): `extension.ts`, plus `agent/`, `webview/`, `shared/`, `commands/`,
  `diff/`, `ui-protocol/`, `sessions/`, `trust/`, `remote/`, and `status-bar.ts`.
- `/webview-ui` — React app (Vite): `components/`, `store/`, `main.tsx`, plus `src/remote/` for the
  phone UI. The phone's loader and its service worker are not here: the relay builds them.
- `/media` — activity-bar icon and static assets.
- `/pi-extensions` — bundled pi extensions the host always loads via `-e` when spawning pi; one
  subfolder per extension (e.g. `pi-extensions/instruction-report/`), each with its own `README.md`.
  Coding rules: [AI_EXTENSION_HOST.md](AI_EXTENSION_HOST.md).
- `/docs` — design docs; `docs/chats/` holds prior implementation conversations.
- Root — `package.json` (manifest + `contributes.*`), `esbuild.mjs`, `IMPLEMENTATION_PLAN.md`,
  `CLAUDE.md`, the `AI_*.md` rule files, and licensing / third-party notices.

## 4. Core Components

### 4.1 Extension Host
Activation, the `AgentController` (session lifecycle; fans pi events to the webview), the
`AgentTransport` interface, native command handlers, the diff service, and the UI-protocol bridge.
Coding rules: [AI_EXTENSION_HOST.md](AI_EXTENSION_HOST.md).

### 4.2 Webview UI
The React + Zustand chat surface: message list, tool cards, composer, slash-command menu. Hosted in
a `WebviewView` inside an activity-bar view container, dockable to the secondary (right) side bar or
the bottom panel. Coding rules: [AI_WEBVIEW.md](AI_WEBVIEW.md).

### 4.3 Agent Transport / pi Sidecar
The RPC client that spawns `pi --mode rpc`, frames JSONL, correlates commands with responses, and
emits the render event stream. Implemented in Phase 1 as `RpcTransport` (id-correlated
request/response, an `onEvent` render stream, and an `onClose` signal for unexpected exits); the only
`AgentTransport` implementation for v1. Coding rules: [AI_PI_RPC.md](AI_PI_RPC.md).

### 4.4 External Integrations
- **pi** (`@earendil-works/pi-coding-agent`, MIT) — the agent engine, run as an RPC sidecar.
- **LLM providers** — reached by pi, not by the extension. Auth and model config live in
  `~/.pi/agent/` and are shared with the pi CLI.
- **`wingman-relay`** — a separate, user-deployed repository that routes encrypted frames and serves
  the phone's page. Wingman opens outbound WebSockets to it; this repository contains no relay
  deployment or backend service. It is also the home of the **Sqowe remote kit**, shared by every
  Sqowe app that is continued from a phone: the npm package **`@sqowe/remote-protocol`** — the
  protocol (`.`), the host's side (`/host`) and the mock relay for tests (`/testing`) — which
  esbuild and Vite bundle into Wingman at build time, and the phone's page, **Sqowe Remote**
  (loader 3), which the relay builds and serves. Wingman takes the package from npm, as a
  development dependency: it is bundled, so the VSIX carries no `node_modules`.
- **Browser push services** — reached directly by the extension host when a paired phone subscribes;
  the relay does not send Web Push notifications.

### 4.5 Remote Control
`RemoteManager` owns a window's Remote Control lifecycle and settings. The app-neutral machinery comes
from the kit's `@sqowe/remote-protocol/host`: `RemoteSession` and `RelayClient` own the relay
connection, `PairingManager` and `DeviceStore` the pairing and the device list shared by the windows
of a VS Code profile, `DeviceSession` each phone's encrypted session, and the push modules Web Push
subscriptions and sending. Wingman supplies its own parts as options (`kit-options.ts`): its name,
the words of its notifications, which of its messages are question cards, and the names a pairing
carries. `ViewHub` fans the host's allow-listed messages out to connected phones and handles
catch-up; `DialogBroker` keeps every blocking question on every surface, accepts the first answer,
and gives the phones' loader the number of questions waiting. The host also owns device revocation
and encrypted UI delivery.

The phone page has two parts. The UI, in `dist/remote/`, is shipped in the VSIX and delivered by the
extension through the encrypted channel; it reuses the React chat through its remote channel, and
takes the phone's push client from the kit's main entry, giving its codes Wingman's words. The
loader — **Sqowe Remote** — is built and served by the relay. It owns pairing (one per computer, so a
phone can be paired with several computers and Sqowe apps on one relay), browser storage, a
connection to every paired computer, a service worker registration per computer for push, and the
versioned `window.wingmanLoader` API; it runs one computer's UI at a time. Remote Control is off by
default and is an optional path around the existing host and webview, not a second agent runtime.
Coding rules: [AI_EXTENSION_HOST.md](AI_EXTENSION_HOST.md) and [AI_WEBVIEW.md](AI_WEBVIEW.md).

## 5. Data Flow & Runtime Model

1. User types in the webview composer → `postMessage` → host.
2. Host sends a `prompt` (or other command) as JSONL to the pi child process.
3. pi streams events (`message_update`, `tool_execution_*`, …) back over stdout.
4. Host forwards events to the webview, which renders them; `edit` patches are routed to the diff
   service for a read-only native diff preview (pi has already written the file to disk).
5. Blocking `extension_ui_request` events become native quick-picks / inputs; the reply goes back as
   `extension_ui_response`.
6. With Remote Control running, the same host messages are filtered and encrypted for connected
   phones. Phone prompts, stops, and dialog answers return through the same host validation path;
   the first dialog answer on any surface produces the single pi response.

Config is shared with the CLI by default (no dir overrides); sessions are written to pi's shared
`sessions/`. One pi process per active workspace folder.

## 6. Configuration & Environment Assumptions

- pi must be user-installed (not bundled); resolved via `sqoweWingman.piExecutablePath`, else the
  user's login-shell `PATH` + `which` + common/nvm bin dirs, choosing the highest version found, with
  a non-blocking version-check warning below the declared minimum.
- Extension settings under the `sqoweWingman.*` namespace.
- Shared config roots: `~/.pi/agent/` (global) and `<workspace>/.pi/` (project, gated by pi's
  project-trust flow).
- A single universal VSIX; no native binaries bundled (the sidecar keeps pi's native bits in pi's
  own install). This repository contains no Python, Docker deployment, or backend service; the
  optional relay is deployed separately by the user from `wingman-relay`.

## 7. Stability Zones

- **Stable** — the host↔webview message contract (`src/shared/messages.ts`) and the
  `AgentTransport` interface. Change these deliberately; many call sites depend on them. The Sqowe
  remote kit (`@sqowe/remote-protocol`) is shared with other Sqowe apps: it changes in its own
  repository and reaches Wingman as a new version, never as a module copied back here.
- **Semi-stable** — webview components and native command wiring; expected to evolve with the UX.
- **Experimental** — anything depending on pi's pre-1.0 surface. The RPC protocol is treated as the
  stabler contract; pin a tested pi version and isolate churn behind `AgentTransport`.

## 8. AI Coding Rules and Behavioral Contracts

AI-assisted development in this project is governed by dedicated rule files.

**This document (ARCHITECTURE.md) does NOT redefine coding rules.**

All AI coders MUST:

- Locate and read the relevant rule files before making any changes.
- Apply those rules strictly and consistently.
- Resolve conflicts conservatively, or stop and escalate as an open question.

### Authoritative rule files

- [CLAUDE.md](CLAUDE.md) — project-global behavioral rules (confirm-before-action, never
  stage/commit, what to read first). *Fills the "global `AI.md`" role for this repo.*
- [AI_EXTENSION_HOST.md](AI_EXTENSION_HOST.md) — extension host (Node / TypeScript).
- [AI_WEBVIEW.md](AI_WEBVIEW.md) — webview UI (React + Vite + Zustand).
- [AI_PI_RPC.md](AI_PI_RPC.md) — the pi RPC contract.
- The kit's own rules — `AI_REMOTE_PROTOCOL.md` (the package) and `AI_LOADER.md` (the phone's
  loader) — live in the `wingman-relay` repository and govern changes made there.

### Rule precedence (highest → lowest)

1. Explicit instructions from the user in the current task.
2. Stack-specific `AI_*.md` (host / webview / pi-rpc) for the code being touched.
3. Project-global behavioral rules ([CLAUDE.md](CLAUDE.md)).
4. This `ARCHITECTURE.md` (architecture constraints only).
5. Implicit conventions inferred from the codebase.

If any rule conflicts or ambiguity is detected, **stop and ask for clarification.**
