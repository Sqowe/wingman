# Sqowe Wingman

A VS Code client for the [pi coding agent](https://github.com/earendil-works/pi) — pi's full
agent loop, rendered natively in your editor.

Sqowe Wingman is a graphical front-end ("skin") over
[`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)
("pi"). The extension host spawns `pi --mode rpc` as a child process, renders pi's agent event
stream natively in a webview, and wires pi's `edit` tool into VS Code's diff editor. Crucially,
it **reuses pi's own configuration** — the same `~/.pi/agent/` global config and per-project
`.pi/` resources the pi CLI uses. Wingman is a different front-end over the same brain, not a
separate tool with its own settings.

> **Status — `0.5.5` preview.** Phases 0–8 and Remote Control stages 1–7 are complete: native
> chat, tool cards, native diff, commands, sessions, config/trust, and phone/browser Remote Control
> are built and tested. Physical-phone validation is still being completed. Phase 9 (packaging /
> Marketplace) is in progress, so for now you install from source (see below). See
> [CHANGELOG.md](CHANGELOG.md) for what's new and the [user docs](docs/wiki/index.md) for guides.

## Features

- **Native chat** — streaming assistant text and thinking, mid-turn abort, markdown rendering
  with safe link handling.
- **Tool cards** — a collapsible card for every tool call, with live output and copy buttons
  that yield clean source text (not a screen scrape).
- **Native diff** — `edit` results open in VS Code's real diff editor (*View Diff*) as a read-only
  before↔after preview, with syntax highlighting and side-by-side toggle for free. (pi's `edit`
  tool has already written the change to disk, so there's no separate apply step.)
- **Slash + native commands** — pi's user slash commands appear as `/` autocomplete in the
  composer (with argument hints for prompt templates that declare them, e.g. `<PR-URL>`);
  selecting one inserts `/name ` so you can add arguments before sending. pi's built-ins (model,
  thinking level, compact, new / fork / clone, export, session stats) are surfaced as native VS
  Code commands, menu items, and an always-visible status bar item.
- **Model-aware thinking levels** — **Set Thinking Level** asks pi which levels your *current
  model* actually supports and offers exactly those, ticking the one in force (the same one the
  status bar shows). pi's levels are `off, minimal, low, medium, high, xhigh, max`, but which of
  them a given model honours depends on the model — so the list follows the model and updates when
  you switch. A model with no extended thinking offers just `off`. If pi cannot be asked, the menu
  says so in a footer instead of passing its full list off as the model's.
- **Model and level survive a new session** — pressing **New Session** no longer drops the model
  and thinking level you had picked. pi rebuilds its whole agent runtime on a new session and
  re-derives both from its own global settings; Wingman remembers your pair per workspace and puts
  it straight back. Sessions you *switch to* are untouched — they restore what that conversation
  recorded.
- **Context-window indicator** — the session-stats status bar item shows live context usage as
  `tokens used / window · percent · message count` (e.g. `12.4k / 200k tok · 6% · 85 msg`).
  Hover for a tooltip; click to open the Show Stats popup.
- **Native dialogs, readable questions** — pi's permission prompts and inputs render as VS Code
  quick-picks, modals, and input boxes instead of terminal selectors. When an extension asks a
  *real* question — several options, each with a paragraph explaining it, sometimes a code
  preview — it appears as a card in the chat instead, where the whole thing wraps: every option and
  explanation in full, previews as expandable code blocks, multiple choice as real checkboxes
  rather than typing `1,3` into a box, and a "type something" escape as a text field you can write
  an answer in. Short prompts (allow / deny) stay on the faster quick-pick.
  Configurable with `sqoweWingman.dialogStyle`. **Question cards are built and tested with one
  extension only:**
  [`npm:@juicesharp/rpiv-ask-user-question`](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question)
  (`pi install npm:@juicesharp/rpiv-ask-user-question`). Other ask-user-question extensions have
  not been tested.
- **Sessions** — an activity-bar tree of your pi sessions for the open workspace, with switch /
  resume and full-fidelity transcript restore.
- **Project trust & multi-root** — honors pi's project-trust gate before loading project `.pi/`
  resources, with a folder picker for multi-root workspaces.
- **Instruction file visibility** — the status banner shows how many instruction files pi loaded
  for the session and opens a popover listing each file with its scope and role (e.g.
  `AGENTS.md (global)`, `CLAUDE.md (project)`). Data comes from pi itself via a bundled pi
  extension (`pi-extensions/instruction-report/`) — not a filesystem guess.
- **Reload pi Agent** — restarts the pi sidecar in place from the chat view-title `⋯` menu or
  Command Palette. Re-resolves the pi binary on every reload and preserves the current
  conversation by resuming the saved session file.
- **Remote Control** — continue the current session from a phone or another browser through your
  own end-to-end-encrypted relay: read and send prompts, stop the agent, answer every question and
  permission prompt, and receive Web Push notifications. Pairing is per phone, and devices can be
  revoked from VS Code. See [Remote Control](#remote-control).
- **Collapsible long prompts** — long user messages in the transcript collapse to a bounded
  height with a soft fade and a *Show more / Show less* toggle, so a wall-of-text prompt no
  longer pushes the assistant's reply out of view. Short messages are unaffected.

## Prerequisites

pi is **not bundled** — install it yourself (it keeps its native bits in its own install, which
lets Wingman ship as a single universal VSIX):

```sh
npm install -g @earendil-works/pi-coding-agent
```

Then authenticate **once** with the pi CLI — Wingman reuses the saved credentials:

```sh
pi          # then run /login in the pi TUI and follow the prompts
```

Tested against pi **0.84.x**; versions below **0.80.0** warn but are not blocked. Requires **Node ≥ 20**.

## Configuration

> **Configure pi, not the extension.** Wingman is a thin GUI over pi and shares pi's
> configuration files. Almost everything you'd want to change — your login / credentials, model
> providers and defaults, skills, extensions, themes, system prompts, and trust defaults — lives
> in **pi's** configuration, not in VS Code settings. Set it up once with pi (CLI or config
> files) and it applies to both the CLI and Wingman.

### VS Code settings (intentionally minimal)

The extension exposes only Wingman-side GUI settings; everything else belongs to pi:

| Setting | Default | Description |
| --- | --- | --- |
| `sqoweWingman.piExecutablePath` | `""` | Path to the `pi` executable (a leading `~` is expanded). Empty = auto-detect from `PATH`, npm-global, Homebrew, and Volta. |
| `sqoweWingman.showViewDiffButton` | `true` | Show the *View Diff* button on completed `edit` tool cards (read-only before↔after preview). Set to `false` to hide it. Changes apply to the running chat immediately. |
| `sqoweWingman.shareClaudeMemory` | `true` | Share Claude Code's project memory (read-only) with pi — injects the facts Claude Code recorded for the project into pi's prompt and lists them in the status banner (click a memory to open it). Only active when a Claude Code memory folder exists for the project. Toggling reloads the agent. |
| `sqoweWingman.shareCodexMemory` | `true` | Share OpenAI Codex's local memories (read-only) with pi — the store Codex CLI, its VS Code extension and the ChatGPT desktop app share per machine (`~/.codex/memories[_v2]/`). Artifacts are listed in the status banner. Inert when the machine has no Codex memory store (Codex memories are off by default in Codex). Toggling reloads the agent. |
| `sqoweWingman.codexMemoryScope` | `"summary"` | What the shared Codex memory injects beyond `memory_summary.md` (always included whole): `"summary"` — nothing else; `"project"` — `MEMORY.md` task-group blocks tagged with this workspace's `cwd`; `"all"` — every block. Changing reloads the agent. |
| `sqoweWingman.codexMemoryMaxChars` | `12000` | Char budget for eagerly inlined Codex `MEMORY.md` task-group blocks; the remainder is listed by name for the agent to read on demand. Kill switch: `WINGMAN_CODEX_MEMORY=off`. Changing reloads the agent. |
| `sqoweWingman.dialogStyle` | `auto` | Where an extension's question appears when it asks you to choose. `auto` puts it in the chat when its options are too long for a quick pick row — they wrap in full there, previews render as code blocks, and multiple choice gets checkboxes — and keeps short prompts (allow/deny) on the faster quick pick. `quickPick` always uses the native widget; `chat` always uses the card. Applies to the next question asked. |

### pi's configuration (shared with the CLI)

Wingman spawns pi with its working directory set to your workspace folder and **no** config
overrides, so pi reads exactly the same files as your terminal `pi`:

| What you want to change | Where it lives | How to change it |
| --- | --- | --- |
| Login / credentials | `~/.pi/agent/` (e.g. `auth.json`) | `pi` → `/login` |
| Model providers & defaults | `~/.pi/agent/settings.json`, `models.json` | pi config — see pi's `models.md` / `providers.md` |
| Global skills, extensions, prompt templates, themes | `~/.pi/agent/` | pi config — see pi's `skills.md` / `extensions.md` / `themes.md`. Community pi extensions: [github.com/Sqowe/wingman](https://github.com/Sqowe/wingman) |
| Global agent instructions | `~/.pi/agent/AGENTS.md` | edit the file |
| Project-local settings & resources | `<project>/.pi/`, `<project>/AGENTS.md` | edit per project (loaded only once the project is trusted) |
| Default project-trust behavior | `defaultProjectTrust` in `~/.pi/agent/settings.json` (`"ask"` / `"always"` / `"never"`) | pi config, or `/settings` in the pi TUI |
| Sessions | `~/.pi/agent/sessions/` | shared automatically |
| Thinking level | `modelThinkingLevels` (per model) / `defaultThinkingLevel` in `~/.pi/agent/settings.json` | pi TUI → `/thinking`, then `Ctrl+S` to pin the level for the current model |

Because the configuration is shared, a session you start in the CLI shows up in Wingman (and
vice versa), and you only have to log in once. For the authoritative reference, see pi's own
`docs/` directory (`settings.md`, `models.md`, `providers.md`, `skills.md`, `extensions.md`,
`security.md`), which ships inside the npm package.

The in-editor commands (**Set Model**, **Set Thinking Level**, **Compact**, …) drive the
*running* pi session over RPC — convenient for the current conversation — but persistent
defaults still come from pi's configuration above.

### Thinking levels, and what happens when you switch model

**Set Thinking Level** shows the levels your current model supports, not a fixed list: pi exposes
them per model, and they differ. It ticks the level actually in force, which is the level in the
status bar — a menu that just highlighted its first row told you nothing.

Changing the model changes the level. This is pi's behaviour, not Wingman's: pi recomputes the
level from scratch on every model switch, resolving it in this order —

1. `modelThinkingLevels["<provider>/<model>"]` from `~/.pi/agent/settings.json`
2. `defaultThinkingLevel` from the same file
3. the level you were on

— so with nothing pinned, **switching model returns you to `defaultThinkingLevel`**, discarding
whatever you had set. **Cycle Model** used to make this permanent by writing that recomputed
value into Wingman's memory, so the level you had chosen stayed lost even after a new session; it
now records only the model.

To keep a level across model switches, pin it per model — pi's TUI writes this for you via
`/thinking` then `Ctrl+S`, or you can edit `~/.pi/agent/settings.json`:

```json
{
  "modelThinkingLevels": {
    "local-claude/claude-opus-5": "xhigh",
    "minimax/MiniMax-M2.7": "medium"
  }
}
```

Keys are the exact `provider/modelId`. Some shortlist entries are `-latest` aliases, which must be
spelled exactly as pi reports them.

### Recommended: a tool-call size limit in `AGENTS.md`

Not every connection to a model can carry an arbitrarily large tool call. If you reach the
model through a local gateway or proxy instead of the provider's own endpoint, a big `write`
or `edit` can arrive with its arguments cut off: pi rejects the incomplete call, the tool
never runs, and repeating the same call unchanged fails in exactly the same way. This looks
like a Wingman fault but is not one — a call that arrives truncated cannot be repaired further
down the chain. What does help is telling the agent to keep each call small.

Add this to your global instructions (`~/.pi/agent/AGENTS.md`), or to a project's `AGENTS.md`
if only one project is affected:

```markdown
## Tool call size limit

The transport that carries tool calls silently drops any single call whose
arguments exceed roughly 15 KB. The call is lost in full — no error is returned,
the tool never runs, and the arguments arrive empty. Retrying the same call
unchanged fails in exactly the same way.

Keep every `write` and `edit` call under that size, counting the whole argument
payload: for `write` that is the `content` field, for `edit` it is all
`oldText`/`newText` pairs together. To create a file larger than the limit, make
the first `write` with the opening section and append each further section with
its own `edit` call. Split a large `edit` into several smaller ones the same way.

This is a limit on one call, not on the file — a file of any size is fine, it
just has to arrive in several calls.
```

Set the figure to whatever your connection actually tolerates; ~15 KB is a safe starting
point. Once pi loads the file, it appears in Wingman's instruction-file popover in the status
banner, so you can confirm the rule is in effect for the session.

### Project trust

When a project contains trust-gated `.pi/` resources (settings, extensions, skills, prompt
templates, themes, or system-prompt files) and has no saved decision, Wingman shows a native
**Trust / Don't Trust** prompt and saves your choice to pi's shared `~/.pi/agent/trust.json`.
Trusting loads the project's `.pi/` resources; declining skips them. Re-run the decision any
time with **Sqowe Wingman: Trust Project** from the command palette. In a multi-root workspace,
use **Sqowe Wingman: Select Workspace Folder** to choose which folder the agent runs in.

## Install from source

Wingman isn't on the Marketplace yet, so install it from this repo. You need **Node ≥ 20**,
**npm**, and [pi installed](#prerequisites).

```sh
git clone https://github.com/sqowe/wingman.git
cd sqowe-wingman
npm run install:all   # install host + webview dependencies
npm run build         # bundle host (esbuild) + webview (Vite) into dist/
```

Then pick one:

### Option A — Run in an Extension Development Host (recommended for trying it out)

Open the folder in VS Code and press **F5** (or *Run ▸ Run Extension*). The bundled
`.vscode/launch.json` builds the project and opens a second VS Code window with Wingman loaded;
its icon appears in the activity bar. This is the fastest way to test changes — edit code, then
reload the dev-host window with **Cmd/Ctrl+R**.

The dev host opens the `sample-workspace/` scratch folder so pi has a working directory (the
agent needs an open workspace folder to spawn). To test against the extension's own source
instead, point the trailing arg in `.vscode/launch.json` at `${workspaceFolder}`.

### Option B — Package a VSIX and install it into your daily VS Code

```sh
npm run vsce:package                       # produces sqowe-wingman-0.5.5.vsix
code --install-extension sqowe-wingman-0.5.5.vsix
```

Or in VS Code: **Extensions** view ▸ **⋯** menu ▸ *Install from VSIX…* ▸ pick the file, then
reload when prompted.

## Usage

Open a workspace folder and click the **Sqowe Wingman** icon in the activity bar. Two views
appear: **Chat** (composer + transcript) and **Sessions** (your pi sessions for this workspace).
Type a prompt and press **Enter** (**Shift+Enter** for a newline); type `/` to browse commands.
When pi changes a file, use **View Diff** on the tool card to see a read-only before↔after
preview (pi has already written the change to disk).

### Attaching images

When the active model supports image input (e.g. Claude claude-sonnet-4-5, GPT-4o), you can send
images alongside your prompt:

- **＋ button** — opens a file picker (PNG, JPEG, GIF, WebP).
- **Paste** — paste an image from the clipboard directly into the composer.
- **Drag and drop** — drag image files onto the composer textarea.

Attached images appear as thumbnail chips above the input; click **×** to remove one before
sending. Sending is allowed with images and no text (image-only prompts).

If the active model does not accept images the ＋ button is disabled and pasted/dropped images
are ignored with a brief note naming the model.

**Limits** (enforced on both the webview and the extension host):

| Limit | Value |
| --- | --- |
| Max size per image | 20 MB decoded |
| Max total image payload per prompt | 40 MB decoded |
| Max images per prompt | 10 |
| Accepted formats | PNG, JPEG, GIF, WebP |
| Max prompt text size | 32 KB (UTF-8) |

> pi shrinks every image itself before the model sees it (auto-resize to ≤2000×2000 and
> ≤4.5 MB), so a large screenshot is safe to attach — the limit above only guards the
> channel between the webview and pi.

> Tip: drag the Wingman view to the **secondary (right) side bar** so Source Control stays
> visible on the left.

## Remote Control

**Remote Control** continues the session that is open in VS Code from a phone or any other
browser: read the live transcript, send a text prompt, stop the agent, and answer every question
and permission prompt pi raises. The first answer on VS Code or a paired phone wins. Optional Web
Push notifications tell you when the agent needs an answer or finishes. The agent keeps running on
the computer; the phone is a second window onto it.

It is **off by default**, and every user deploys their own relay. There is no default or shared
one: the relay serves the phone's page and has to be trusted. The relay is the separate
**`wingman-relay`** project; its `docs/self-hosting.md` guide covers Cloudflare Workers and
Node/Docker. It routes end-to-end-encrypted frames and never sends push notifications itself. The
page it serves is called **Sqowe Remote**: one relay serves every computer you pair, and other
Sqowe apps too, and a phone paired with more than one opens on a list of them. The chat itself
comes from the extension, through the encrypted connection.

Set it up in this order:

1. Turn on **`sqoweWingman.remote.enabled`** in **User settings**. Remote Control settings are
   application-scoped, and its commands stay hidden in the Command Palette and Chat **`⋯`** menu
   until this switch is on.
2. Set **`sqoweWingman.remote.relayUrl`** to your relay's `https://` address. Plain `http://` is
   accepted only for a relay on this computer, because the token must not travel in the clear.
3. Run **Sqowe Wingman: Set Remote Relay Token…**. The token is kept in secret storage, never in
   settings.
4. Run **Sqowe Wingman: Start Remote Control**. The extension opens an outbound connection — no
   port is opened on this computer. `sqoweWingman.remote.autoStart` can do this in every window.
5. Run **Sqowe Wingman: Pair a Phone** and approve the phone in VS Code. Start alone does not show
   a QR code.

On Android, pair in Chrome or its installed app. On iOS/iPadOS 16.4+, add the page to the Home
Screen and pair **inside the installed app**, whose storage is separate from Safari. iPhone push
requires the Home Screen app; Android Chrome can notify without installation. Turn notifications
on from the phone's **Windows** list. They contain no question or command text, and are sent only
while the VS Code window is unfocused and no phone has the page visible.

**Manage Remote Devices** lists and revokes phones. `sqoweWingman.remote.toolOutputLimit` bounds
tool output sent to a phone, and `sqoweWingman.remote.notifyOnFinish` controls finished-run
notifications. See the [full Remote Control guide](docs/wiki/features/remote-control.md) for
pairing, phone controls, limitations, and troubleshooting.

## Development

```sh
npm run install:all     # install host + webview dependencies
npm run build           # bundle the extension host (esbuild) + webview (Vite)
npm run typecheck       # type-check the extension host
npm test                # unit tests (host vitest + webview vitest)
npm run test:integration # integration tests in a real VS Code host (@vscode/test-cli)
```

Iterate with `npm run watch:host` and `npm run watch:webview` in separate terminals, then launch
the **Run Extension** debug target.

The repo builds the host and two web targets:

- `src/` — the extension host (Node / TypeScript), bundled with **esbuild** into
  `dist/extension.js`.
- `webview-ui/` — the VS Code React + Vite + Zustand webview, built into `dist/webview/`.
- `webview-ui/src/remote/` — the phone UI, built as one JS and one CSS file into `dist/remote/`
  and shipped in the VSIX for encrypted delivery by the extension.

Remote Control's protocol and its app-neutral host side come from the package
`@sqowe/remote-protocol`, built in the `wingman-relay` repository, which also builds the phone's
page. Until the package is published to npm, it is taken from a checkout of `wingman-relay` next to
this one: run `npm run build:packages` there before installing here.

See [ARCHITECTURE.md](ARCHITECTURE.md) and the `AI_*.md` files for the coding contracts.

## Credits & license

Sqowe Wingman is released under the [MIT License](LICENSE). It is a client for pi, which is an
independent MIT-licensed project by Mario Zechner; see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for pi's copyright and license notice. "Sqowe
Wingman" is a Sqowe product name and is not affiliated with or endorsed by the pi project.
