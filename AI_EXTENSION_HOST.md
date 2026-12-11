# AI rules — Extension Host (Node / TypeScript)

Scope: `src/**` — the VS Code extension host process. This is a Node.js process (the same role
Electron's main process plays in Sqowe Pilot). See [ARCHITECTURE.md](ARCHITECTURE.md) for where it
sits; this file is the coding contract. RPC protocol rules live in [AI_PI_RPC.md](AI_PI_RPC.md).

## Language & build

- TypeScript with `strict` on. No implicit `any`; put explicit return types on exported functions.
- Bundle with **esbuild** (`esbuild.mjs`): `platform: "node"`, `format: "cjs"`,
  `external: ["vscode"]`. Never bundle the `vscode` module — the host provides it at runtime.
- Don't use Node/VS Code APIs newer than the supported range without bumping `engines.vscode` in
  `package.json` first.

## VS Code API

- Push every disposable (commands, providers, listeners, watchers, status-bar items) to
  `context.subscriptions` so it is cleaned up in `deactivate`.
- Declare contributions in `package.json` `contributes.*`; runtime ids (commands, views, view
  containers, settings keys) must match the manifest exactly.
- Never block the host event loop. All agent and I/O work is async; heavy work lives in the pi
  child process, not the host.
- Read settings from the `sqoweWingman.*` namespace via `workspace.getConfiguration`.

## Transport boundary

- All agent access goes through the `AgentTransport` interface (`src/agent/transport.ts`). The RPC
  sidecar (`rpc-transport.ts`) is the only implementation for v1; an in-process SDK adapter may be
  added later. UI and command code depend on the **interface**, never on the concrete transport.
- Spawn pi with `cwd` = the active workspace folder and **no** `--agent-dir` / `--session-dir`
  overrides (config is shared with the pi CLI by default).
- pi is **not bundled** — the user must have it installed. Resolve the executable via
  `pi-locator`: `sqoweWingman.piExecutablePath` → `pi` on `PATH` (also probe common npm-global /
  Homebrew bin dirs, because GUI-launched VS Code may not inherit the login-shell `PATH`). Run a
  `pi --version` check and **warn without blocking** when below the declared minimum; show a clear
  install prompt when nothing resolves. One pi process per active workspace folder.

### Model / thinking state across sessions

- pi's RPC **cannot persist a model or thinking selection.** `set_model` and `set_thinking_level`
  carry no `persist` field, and pi's handler calls `session.setModel(model)` with no options — so
  the `persist: true` write to `defaultModel` / `defaultThinkingLevel` that pi's own TUI performs
  is unreachable over RPC. Never assume `get_state` reflects a choice pi will re-apply later.
- `new_session` tears the runtime down and rebuilds it, re-resolving the model and thinking level
  from CLI flags and then pi's global `settings.json`. `switch_session`, `fork` and `clone` are
  **not** affected — pi restores those from the transcript
  (`getSessionContextSettings` replays `model_change` / `thinking_level_change`). So
  `restoreModelChoice()` is called from `new_session` **only**; calling it after the others would
  discard the real session's own recorded choice.
- The memory itself lives in `src/agent/model-memory.ts` (pure, no `vscode` import) and is stored
  in `context.workspaceState` under `sqoweWingman.modelMemory` — per workspace, not global, since
  pi already runs one process per workspace folder. It is written from the commands where the user
  makes an explicit choice (Set Model, Cycle Model, Set / Cycle Thinking Level) and seeded once
  from the first `get_state`, so it is only ever seeded when empty and is never overwritten by a
  session switch or by the default a new session resolves to.
- Sequence new_session + the re-apply inside `runSuppressingModelRefresh()`. `new_session` is in
  `MODEL_AFFECTING_COMMANDS`, so an unguarded send fires a `get_state` that pushes pi's default
  into the status bar and webview, only for the restore to overwrite it a moment later. The restore
  issues a single `get_state` at the end.
- **`restoreModelChoice()` must re-apply unconditionally — never skip on "already matches".**
  Because the refresh is suppressed, `_lastModelState` inside the restore is still the *previous*
  session's value, so a skip-if-matches check short-circuits in precisely the common case (the user
  is on their remembered model, presses New Session, the cache looks like a match) and the trailing
  `get_state` then publishes pi's default. The whole feature silently no-ops. Same trap for any
  future "compare against the cache" optimization here: the cache is stale by construction inside
  this window.
- A rejected re-apply is **non-fatal**: pi has already created the session, so `newSession()`
  warns and still calls `onNewSession({ clearTranscript: true })` rather than reporting a
  "new session failed" that never happened and leaving a stale transcript behind. The memory is
  deliberately *not* cleared on rejection — a transient failure should not cost the user their
  choice, and the warning says why it did not stick.
- The suppress window must be **balanced by exactly one `get_state`**, so
  `restoreModelChoice()` refreshes even when the memory is empty or a re-apply throws (the
  refresh sits in a `finally`). Returning early instead leaves `onModelState` publishing the
  *previous* session's model — which also drives the webview's `supportsImages` gate — because
  the suppressed refresh was never replaced.
- `_commitMemory` **serializes** its writes through `_memoryWrite`. `cycleModel` records the
  model and the level with two back-to-back commits, and two unawaited `update()` calls on one key
  can land out of order, leaving the model-only snapshot on disk and restoring a stale level
  after a reload.
- `runSuppressingModelRefresh()` uses a **depth counter**, never a save/restore boolean. VS Code
  command handlers overlap (a command that awaits, e.g. New Session), so two *non-nested* windows
  make a boolean latch: the first to finish restores the `false` it read on entry, the second
  restores the `true` it read, and suppression is stuck on — after which **no**
  `MODEL_AFFECTING` command refreshes the model state again and the status bar goes stale for the
  rest of the session.
- `_refreshModelState` is already superseded-guarded: it takes `++this._modelStateSeq` on entry
  and bails on `seq !== this._modelStateSeq` *before* touching `_lastModelState` or firing
  `_onModelState`. A late `get_state` therefore cannot undo a newer restore. Don't add a second
  nonce; there isn't a missing one.

## Bundled pi extensions

- Each bundled pi extension lives in its own folder at the repo root: `pi-extensions/<name>/`
  (sibling to `src/`, `webview-ui/`, `media/` — not nested under any of them). One extension per
  folder.
- Every extension folder has its own `README.md` — what it does, the command/status-key names it
  uses, and why it exists.
- Plain JavaScript, not TypeScript — no build step; `esbuild.mjs` never touches `pi-extensions/`.
  `.vscodeignore` does not exclude the folder, so it ships in the VSIX unchanged.
- Always loaded via `-e <path>` when spawning `pi --mode rpc`, alongside the existing trust/session
  args — never rely on the user installing it separately. Resolve the runtime path with
  `context.asAbsolutePath('pi-extensions/<name>/index.js')` and thread it into the transport args.

## Diff service

- On `tool_execution_end` for the `edit` tool, drive VS Code's native diff from
  `result.details.patch` (a unified diff). Preview via a `TextDocumentContentProvider` + virtual
  URIs + `vscode.diff`. pi's `edit` tool has **already written the file to disk**, so the patch is
  a record (`baseContent → newContent`), not pending work: the on-disk file is the "after", and
  the "before" is reconstructed by inverting the patch (`invertPatch`). There is no apply step.
- Don't re-implement diff rendering in the host — VS Code owns it.

## Remote Control (`src/remote/**`)

The host's side of **Remote Control** — continuing the session that is open in VS Code from a phone
or another browser, through a relay the user runs themselves. The design is
[docs/design/remote-control.md](docs/design/remote-control.md); the wire contract with the relay
is described in full in the **relay repository's** `docs/protocol.md`. The app-neutral code — the
protocol, the envelope, the host's side and the mock relay — is the **Sqowe remote kit**, the
package `@sqowe/remote-protocol` built in that repository
([docs/design/remote-kit-adoption.md](docs/design/remote-kit-adoption.md)); its coding rules are
the relay repository's `AI_REMOTE_PROTOCOL.md`.

- **The modules.** From the kit's `@sqowe/remote-protocol/host`: the relay connection
  (`RelayClient`, `RemoteSession` — the room, the backoff, which failures are retried), the machine
  id, pairing and its QR code (`PairingManager`), the device list shared by all windows
  (`DeviceStore` under its store lock), one phone's encrypted session (`DeviceSession`), the phone
  page's UI bundle, and push (subscriptions, the decision to send, bounded delivery). Here, in
  `src/remote/`: `remote-manager.ts` owns the window's session, the token and the status-bar item,
  and wires the kit's parts together; `settings.ts` and `settings-host.ts` own the reading and the
  normalisation of the `sqoweWingman.remote.*` settings; `kit-options.ts` holds what Wingman hands
  the kit; `view-hub.ts` owns the **phones'** side — the fan-out, the allow-lists, the batching, the
  catch-up and the number of questions waiting; `catchup-buffer.ts` owns the events of the turn
  that is running. A module does one thing, and *policy* lives above *transport*. Dialog questions
  themselves belong to `src/ui-protocol/dialog-broker.ts`, not to a relay module.
- **Change the kit in the kit.** A change to an app-neutral module is made in `../wingman-relay`
  and reaches Wingman through the package — never by copying the module back. Wingman's own part
  goes in through the kit's options (`kit-options.ts`): its name, the words of its notifications,
  which of its messages are question cards, the names a pairing carries, the number of questions
  waiting. A new Wingman word or message type is an option, not a literal in the kit. The
  package comes from npm: a kit change reaches Wingman as a new published version, and the range
  in `package.json` is raised to take it. To try a kit change before it is published, pack it in
  the kit (`npm pack` in `packages/remote-protocol`) and install the tarball here with
  `npm install --no-save <file>.tgz`; never commit a `file:` or tarball dependency, and run
  `npm ci` afterwards to return to the published version.
- **The allow-list is shared, and it is the whole of the phone's narrowness.** What a phone may
  see and what it may say live in `src/shared/remote-allow-list.ts` — in `src/shared/`, so that
  the host and the phone use the same one. Everything that is not on the list is dropped and
  logged; a message that acts on the computer never reaches a phone.
- **The phone's stream is the phone's own.** The events are batched into one frame about every
  50 ms, and a tool's output is cut for the phone — the cut is marked in the text, and the full
  output stays in VS Code. A frame that would not fit is **split**, never truncated: a truncated
  frame is a corrupt frame.
- **The master switch is off by default, and it is absolute.** With
  `sqoweWingman.remote.enabled` off, no code in `src/remote/` runs: no connection, no command, no
  status-bar item. The settings of the feature are **application-scoped**, so a repository's
  `.vscode/settings.json` can never redirect the relay or switch the feature on.
- **Secrets stay in `SecretStorage`.** The relay token, device keys, push subscriptions and VAPID
  keys are never written to settings or logged, and the token is never put into a URL. Nothing in
  `src/remote/` logs a ciphertext. `SecretStorage` is the kit's secrets store (it satisfies
  `DeviceSecrets` as it is); device-list writes go through the kit's store lock, and revocation and
  subscription deletion must reach every window.
- **The relay connection's rules are the kit's, and Wingman relies on them:** the room id is kept
  across reconnects (§5.4) and is new only when Remote Control starts in a window; every connection
  sends `open` and then `devices`, because the relay admits phones only while a window that has
  announced the device list *on its current connection* is connected; keep-alive uses protocol
  pings, never application messages. A change to any of them is a kit change.
- **Push is narrow and confirmed.** Notifications contain only the room name and whether the agent
  needs an answer or finished; send only while the VS Code window is unfocused and no phone is
  visible. The computer's stored subscription is the record of "on": the phone shows off only after
  the host confirms deletion. Never put question, command, transcript or token text in a push.
- **The mock relay enforces exactly the real relay's rules** — neither weaker nor stricter. It is
  the kit's (`@sqowe/remote-protocol/testing`), and the relay's behaviour suite runs against it as
  against both relay targets. A Wingman test that needs it laxer is a test to fix, not a mock to
  change.
- **Loader versions.** A phone reports its loader's version in its greeting. The kit sends a loader
  only what it reads — `waiting` goes to loader 2 and later — and the pairing names and the
  `#machine=…&room=…` push links are safe for loader 1, which ignores what it does not know. So
  Wingman adds no version checks of its own for them; a feature that needs a newer loader says
  "update your relay" instead of failing.

## Security & robustness

- Honor pi's **project-trust** gate before loading project `.pi/` resources.
- No secrets in logs or the bundle. Auth lives in pi's `~/.pi/agent/auth.json`, owned by pi.
- When pi is missing or the wrong version, fail with a clear, actionable onboarding message —
  never a silent crash.
