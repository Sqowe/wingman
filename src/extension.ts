/**
 * Extension entry point.
 *
 * Phase 5 additions:
 *  - WingmanStatusBar (always-visible session stats).
 *  - registerCommands() wires all Phase 5 native commands.
 *  - getCommands() fetched after transport starts.
 *  - onSessionStats callback links controller → status bar.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { webcrypto } from 'node:crypto';
import { WingmanViewProvider } from './webview/provider';
import { AgentController } from './agent/controller';
import { locatePi } from './agent/pi-locator';
import { DiffService, DIFF_SCHEME } from './diff/diff-service';
import { WingmanStatusBar, ModelStatusBar } from './status-bar';
import { registerCommands } from './commands/index';
import { reloadAgent } from './commands/reload';
import { registerSessions } from './sessions';
import { promptForTrust, registerTrustCommands } from './trust/trust-commands';
import { RemoteManager } from './remote/remote-manager';
import { readRemoteSettings } from './remote/settings-host';
import { RemoteUiBundleProvider } from '@sqowe/remote-protocol/host';
import type { RemoteCrypto } from '@sqowe/remote-protocol';
import { setRemoteRelayToken, startRemoteControl, stopRemoteControl, pairPhone, manageRemoteDevices } from './commands/remote';
import type { DialogStyle } from './ui-protocol/bridge';
import type { PiStatus } from './shared/messages';

// Module-level controller and piStatus so deactivate() and trust commands can reach them.
let _controller: AgentController | undefined;
let _piStatus: PiStatus | undefined;

/**
 * Apply a freshly located pi status: cache it, push it to the webview provider,
 * and show the appropriate not-found / version-warning message.
 * Extracted so both activation and the reload handler share the same logic.
 */
function applyPiStatus(status: PiStatus, prov: WingmanViewProvider): void {
  _piStatus = status;
  prov.setPiStatus(status);

  if (status.kind === 'not-found') {
    void vscode.window
      .showErrorMessage(
        'Sqowe Wingman: pi coding agent not found. ' +
          'Install it with: npm install -g @earendil-works/pi-coding-agent',
        'Open Docs',
      )
      .then((selection) => {
        if (selection === 'Open Docs') {
          void vscode.env.openExternal(
            vscode.Uri.parse('https://github.com/earendil-works/pi'),
          );
        }
      });
    return;
  }

  if (status.kind === 'version-warning') {
    void vscode.window.showWarningMessage(
      `Sqowe Wingman: pi ${status.version} is below the tested minimum ` +
        `(${status.minimum}). Update pi to avoid compatibility issues.`,
    );
  }
}

/**
 * Read the `sqoweWingman.showViewDiffButton` setting (defaults to `true`).
 * Drives whether the "View Diff" button appears on completed `edit` cards.
 */
function readShowViewDiffButton(): boolean {
  return vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<boolean>('showViewDiffButton', true);
}

/**
 * Read the `sqoweWingman.shareClaudeMemory` setting (defaults to `true`).
 * Gates whether the bundled `claude-memory` pi extension is loaded (`-e`), which
 * shares Claude Code's project memory (read-only) with pi.
 */
function readShareClaudeMemory(): boolean {
  return vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<boolean>('shareClaudeMemory', true);
}

/**
 * Read the `sqoweWingman.shareCodexMemory` setting (defaults to `true`).
 * Gates whether the bundled `codex-memory` pi extension is loaded (`-e`), which
 * shares Codex's local memories (read-only) with pi. Inert by construction
 * when the machine has no Codex memory store.
 */
function readShareCodexMemory(): boolean {
  return vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<boolean>('shareCodexMemory', true);
}

/** What beyond `memory_summary.md` the codex-memory extension injects. */
type CodexMemoryScope = 'summary' | 'project' | 'all';

/**
 * Read the `sqoweWingman.codexMemoryScope` setting (defaults to `summary`).
 * An unrecognized value (hand-edited settings.json) falls back to `summary`
 * rather than disabling sharing.
 */
function readCodexMemoryScope(): CodexMemoryScope {
  const raw = vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<string>('codexMemoryScope', 'summary');
  return raw === 'project' || raw === 'all' ? raw : 'summary';
}

/**
 * Read the `sqoweWingman.codexMemoryMaxChars` setting (defaults to `12000`).
 * Bounds the eagerly inlined MEMORY.md task-group blocks; anything beyond is
 * listed by name for the agent to read on demand. Clamped to the same
 * [1000, 200000] range the setting declares, so the host and the extension
 * agree regardless of hand-edited values.
 */
function readCodexMemoryMaxChars(): number {
  const raw = vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<number>('codexMemoryMaxChars', 12000);
  if (!Number.isFinite(raw)) return 12000;
  return Math.min(200000, Math.max(1000, Math.floor(raw)));
}

/**
 * Read the `sqoweWingman.currentDateTemplate` setting (default = the shipped
 * template in package.json). Forwarded to the bundled current-date pi
 * extension through the child env; a blank value makes the extension fall
 * back to its built-in default.
 */
function readCurrentDateTemplate(): string {
  return vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<string>('currentDateTemplate', '');
}

/**
 * Build the deliberate extra env for the pi child: the current-date template
 * from settings, plus the WINGMAN_CURRENT_DATE kill switch forwarded from the
 * environment VS Code itself started from (the child env is allowlisted, so
 * without this explicit forwarding the switch would never reach pi).
 *
 * Keys must stay inside Wingman's own `WINGMAN_*` namespace — the controller
 * and the transport both drop anything else, so this seam cannot be used to
 * override spawn-critical variables.
 */
function buildPiExtraEnv(): Record<string, string> {
  const env: Record<string, string> = {
    WINGMAN_CURRENT_DATE_TEMPLATE: readCurrentDateTemplate(),
    WINGMAN_CODEX_MEMORY_SCOPE: readCodexMemoryScope(),
    WINGMAN_CODEX_MEMORY_MAX_CHARS: String(readCodexMemoryMaxChars()),
  };
  if (process.env['WINGMAN_CURRENT_DATE']) {
    env['WINGMAN_CURRENT_DATE'] = process.env['WINGMAN_CURRENT_DATE'];
  }
  if (process.env['WINGMAN_CODEX_MEMORY']) {
    env['WINGMAN_CODEX_MEMORY'] = process.env['WINGMAN_CODEX_MEMORY'];
  }
  return env;
}

/**
 * Read the `sqoweWingman.dialogStyle` setting (defaults to `auto`).
 * Chooses the surface a blocking `select` / `input` dialog is drawn on — an
 * in-chat question card or a native quick pick. An unrecognised value (hand-edited
 * settings.json) falls back to `auto` rather than disabling either surface.
 */
function readDialogStyle(): DialogStyle {
  const raw = vscode.workspace
    .getConfiguration('sqoweWingman')
    .get<string>('dialogStyle', 'auto');
  return raw === 'quickPick' || raw === 'chat' ? raw : 'auto';
}

export function activate(context: vscode.ExtensionContext): void {
  // ── Controller ────────────────────────────────────────────────────────────
  // Bundled pi extensions loaded via `-e`. `gate` (optional) makes an extension
  // conditional on a setting: instruction-report and current-date are always on;
  // claude-memory is gated by `sqoweWingman.shareClaudeMemory`;
  // codex-memory by `sqoweWingman.shareCodexMemory`.
  const bundledExtensionDefs: Array<{ rel: string; label: string; gate?: () => boolean }> = [
    { rel: 'pi-extensions/instruction-report/index.js', label: 'instruction file visibility' },
    { rel: 'pi-extensions/claude-memory/index.js', label: 'Claude Code memory sharing', gate: readShareClaudeMemory },
    { rel: 'pi-extensions/codex-memory/index.js', label: 'Codex memory sharing', gate: readShareCodexMemory },
    { rel: 'pi-extensions/current-date/index.js', label: 'current date in the system prompt' },
  ];
  const bundledExtensions = bundledExtensionDefs.map((e) => {
    const absPath = context.asAbsolutePath(e.rel);
    return { ...e, path: absPath, exists: isFile(absPath) };
  });
  // Pass -e only for bundled extensions that resolve to a regular file (guards
  // against packaging errors and dev environments where a file may be absent)
  // AND pass their config gate (guards against a toggled-off extension).
  // Recomputed and re-applied when a gating setting changes.
  const enabledBundledExtensionPaths = (): string[] =>
    bundledExtensions.filter((e) => e.exists && (e.gate ? e.gate() : true)).map((e) => e.path);
  const controller = new AgentController(enabledBundledExtensionPaths());
  controller.setExtraEnv(buildPiExtraEnv());
  _controller = controller;
  // Back the per-workspace model + thinking memory (pi's RPC cannot persist a
  // selection itself, so a new_session would otherwise revert to its global
  // default). See src/agent/model-memory.ts.
  controller.setStateStorage(context.workspaceState);
  for (const e of bundledExtensions) {
    if (!e.exists) {
      // Log to the output channel so users can diagnose the missing feature.
      controller.outputChannel.appendLine(
        `[extension] bundled pi extension not found at ${e.path} — ${e.label} unavailable`,
      );
    }
  }
  // Push into subscriptions so VS Code cleans it up if deactivate() is not
  // called (e.g., reload, test harness). AgentController.dispose() is
  // idempotent, so the explicit deactivate() call is safe too.
  context.subscriptions.push(controller);

  // ── Status bar ────────────────────────────────────────────────────────────
  const statusBar = new WingmanStatusBar();
  const modelStatusBar = new ModelStatusBar();
  context.subscriptions.push(statusBar, modelStatusBar);
  // Route model + thinking level from the controller → model status bar
  // (null = unknown / pi down). Also forwarded to the webview so the composer
  // can gate image-attachment affordances on the active model's modality.
  context.subscriptions.push(
    controller.onModelState((state) => {
      modelStatusBar.update(state);
      provider.postModelState(state);
    }),
  );

  // ── Diff service ──────────────────────────────────────────────────────────
  const diffService = new DiffService();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, diffService),
    diffService,
  );

  // ── WebviewView provider ──────────────────────────────────────────────────
  const provider = new WingmanViewProvider(context.extensionUri);
  provider.setController(controller);
  provider.setDiffService(diffService);
  // Route session stats from the controller → status bar (null = session reset).
  provider.onSessionStats((stats) => {
    if (stats === null) {
      statusBar.reset();
    } else {
      statusBar.update(stats);
    }
  });
  controller.setProvider(provider);

  // ── Remote Control ─────────────────────────────────────────────────────────
  // The manager owns this window's connection: the machine id, the relay
  // token, the paired devices and the session itself. With
  // `sqoweWingman.remote.enabled` off it does nothing at all — no connection
  // to any relay, no remote command, and no status-bar item.
  const remoteManager = new RemoteManager({
    storageDir: context.globalStorageUri.fsPath,
    secrets: context.secrets,
    log: (line) => controller.outputChannel.appendLine(line),
    showPairingCode: (card) => provider.postPairingCode(card),
    // The provider is the host's half of the phone's channel: it answers a
    // phone's messages, and it knows the session's status, its transcript
    // and the questions that are still open (§6.2, §6.3).
    bridge: provider,
    // The phone page's UI — the bundle the extension delivers to the phone
    // through the encrypted channel (§8.1).
    ui: new RemoteUiBundleProvider({
      dir: path.join(context.extensionUri.fsPath, 'dist', 'remote'),
      version: String(context.extension.packageJSON?.version ?? ''),
      crypto: webcrypto as unknown as RemoteCrypto,
      log: (line) => controller.outputChannel.appendLine(line),
    }),
    version: String(context.extension.packageJSON?.version ?? ''),
    activeFolder: () => controller.activeFolderPath,
  });
  context.subscriptions.push(remoteManager);

  // Seed the webview with whatever model state the controller already has
  // (e.g. restored from a previous session). If it's null the webview
  // defaults supportsImages=false which is the safe/correct initial state.
  provider.postModelState(controller.lastModelState);

  // Seed the webview with the chat UI config (whether to show the View Diff
  // button on completed `edit` tool cards) and keep it in sync if the user
  // changes the setting while the extension is running.
  provider.postChatConfig(readShowViewDiffButton());
  // Tell the bridge which surface to draw blocking dialogs on.
  controller.setDialogStyle(readDialogStyle());
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('sqoweWingman.remote.enabled') ||
        e.affectsConfiguration('sqoweWingman.remote.relayUrl') ||
        e.affectsConfiguration('sqoweWingman.remote.autoStart')
      ) {
        // Turning the master switch off stops Remote Control in every open
        // window at once — each window watches the setting itself, and
        // closing its own connection is its own business.
        void remoteManager.applySettings(readRemoteSettings());
      }
      if (e.affectsConfiguration('sqoweWingman.remote.toolOutputLimit')) {
        // The cap reaches the phones that are connected, without a
        // reconnect — and without starting anything that is not running.
        remoteManager.setToolOutputLimit(readRemoteSettings().toolOutputLimit);
      }
      if (e.affectsConfiguration('sqoweWingman.remote.notifyOnFinish')) {
        // Read at every notice: the running session follows at once.
        remoteManager.setNotifyOnFinish(readRemoteSettings().notifyOnFinish);
      }
      if (e.affectsConfiguration('sqoweWingman.showViewDiffButton')) {
        provider.postChatConfig(readShowViewDiffButton());
      }
      if (e.affectsConfiguration('sqoweWingman.dialogStyle')) {
        // Applies to the next dialog; one already on screen is left alone.
        controller.setDialogStyle(readDialogStyle());
      }
      if (e.affectsConfiguration('sqoweWingman.shareClaudeMemory')) {
        // Recompute the -e set and respawn pi so the gate takes effect. When the
        // toggle goes off, the now-unloaded extension can't emit its own
        // clearing report, so clear the banner group here.
        controller.setBundledExtensionPaths(enabledBundledExtensionPaths());
        if (!readShareClaudeMemory()) {
          provider.postClaudeMemory(null);
        }
        void reloadAgent(
          controller,
          () => locatePi((m) => controller.outputChannel.appendLine(m)),
          (s) => applyPiStatus(s, provider),
        );
      }
      if (e.affectsConfiguration('sqoweWingman.shareCodexMemory')) {
        // Mirror of shareClaudeMemory: recompute the -e set and respawn pi;
        // clear the banner group when the toggle goes off.
        controller.setBundledExtensionPaths(enabledBundledExtensionPaths());
        if (!readShareCodexMemory()) {
          provider.postCodexMemory(null);
        }
        void reloadAgent(
          controller,
          () => locatePi((m) => controller.outputChannel.appendLine(m)),
          (s) => applyPiStatus(s, provider),
        );
      }
      if (
        e.affectsConfiguration('sqoweWingman.codexMemoryScope') ||
        e.affectsConfiguration('sqoweWingman.codexMemoryMaxChars')
      ) {
        // Both reach the codex-memory extension through the child env, which is
        // fixed at spawn — respawn pi to apply.
        controller.setExtraEnv(buildPiExtraEnv());
        void reloadAgent(
          controller,
          () => locatePi((m) => controller.outputChannel.appendLine(m)),
          (s) => applyPiStatus(s, provider),
        );
      }
      if (e.affectsConfiguration('sqoweWingman.currentDateTemplate')) {
        // The template reaches the bundled current-date extension through the
        // child env, which is fixed at spawn — respawn pi to apply it.
        controller.setExtraEnv(buildPiExtraEnv());
        void reloadAgent(
          controller,
          () => locatePi((m) => controller.outputChannel.appendLine(m)),
          (s) => applyPiStatus(s, provider),
        );
      }
    }),
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      WingmanViewProvider.viewType,
      provider,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // ── Commands (Phase 5) ────────────────────────────────────────────────────
  registerCommands(context, controller);

  // ── Remote Control commands ───────────────────────────────────────────────
  // Hidden from the Command Palette while the master switch is off — the
  // `when` clause on each of them in package.json.
  context.subscriptions.push(
    vscode.commands.registerCommand('sqoweWingman.remoteStart', () =>
      startRemoteControl(remoteManager),
    ),
    vscode.commands.registerCommand('sqoweWingman.remoteStop', () =>
      stopRemoteControl(remoteManager),
    ),
    vscode.commands.registerCommand('sqoweWingman.remoteSetToken', () =>
      setRemoteRelayToken(remoteManager),
    ),
    vscode.commands.registerCommand('sqoweWingman.remotePair', () =>
      pairPhone(remoteManager),
    ),
    vscode.commands.registerCommand('sqoweWingman.remoteDevices', () =>
      manageRemoteDevices(remoteManager),
    ),
  );

  // With the auto-start on, Remote Control begins in this window; with it
  // off, this does nothing.
  void remoteManager.applySettings(readRemoteSettings());

  // ── Sessions view (Phase 7) ───────────────────────────────────────────────
  registerSessions(context, controller);

  // ── Trust + folder commands (Phase 8) ────────────────────────────────────
  registerTrustCommands(context, controller, () => _piStatus);

  // ── Reload pi agent ───────────────────────────────────────────────────────
  // Initialise the agentBusy context key immediately so the menu enablement
  // expression has a defined value before any event fires.
  controller.initBusyContextKey();
  context.subscriptions.push(
    vscode.commands.registerCommand('sqoweWingman.reloadAgent', () =>
      reloadAgent(
        controller,
        () => locatePi((m) => controller.outputChannel.appendLine(m)),
        (s) => applyPiStatus(s, provider),
      ),
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('sqoweWingman.focusChat', () => {
      void vscode.commands.executeCommand('sqoweWingman.chat.focus');
    }),
  );

  // ── Locate pi and start transport (non-blocking) ──────────────────────────
  // Wrapped in an async IIFE so any rejection from locatePi() is caught and
  // surfaced as a user-visible error rather than an unhandled rejection.
  void (async () => {
    let status;
    try {
      status = await locatePi((m) => controller.outputChannel.appendLine(m));
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Sqowe Wingman: failed to locate pi — ${String(err)}`,
      );
      return;
    }

    applyPiStatus(status, provider);

    // Stop here if pi is not runnable — trust gate, folder restore, and
    // transport start must not proceed for non-runnable statuses.
    // Mirrors the runnable-kind check in AgentController.reload().
    if (status.kind !== 'found' && status.kind !== 'version-warning') return;

    // Phase 8: restore active folder + run trust gate.
    // 1. Restore the user's last-chosen folder from workspace state (multi-root).
    //    Validates it is still among the open folders before applying.
    // 2. Evaluate project trust for the active folder and, if needed, show the
    //    native trust prompt.  The trust arg is passed to the controller so it
    //    reaches the transport constructor before start() is called.

    const savedFolder = context.workspaceState.get<string>('sqoweWingman.activeFolder');
    const folders = vscode.workspace.workspaceFolders;
    const activeFolderPath =
      savedFolder && folders?.some((f) => f.uri.fsPath === savedFolder)
        ? savedFolder
        : folders?.[0]?.uri.fsPath;

    if (activeFolderPath) {
      // Persist the (potentially corrected) active folder.
      if (activeFolderPath !== savedFolder) {
        await context.workspaceState.update('sqoweWingman.activeFolder', activeFolderPath);
      }

      // Set folder on controller before trust via the supported API so
      // _resolveCwd() is accurate when start() is called below, without
      // triggering a premature transport restart.
      controller.initActiveFolderPath(activeFolderPath);

      // Run the trust gate for the active folder.
      // promptForTrust handles all three cases: no-resources, saved decision,
      // and needs-prompt (shows modal). It returns a structured result so we
      // can distinguish a persisted decision from a one-run-only dismissal.
      try {
        const trustResult = await promptForTrust(activeFolderPath);
        if (trustResult.arg === undefined) {
          controller.setTrustDecision({ kind: 'no-resources' });
        } else {
          // Use 'saved' only when the decision was actually persisted;
          // use 'temporary' for dismissals so no phantom denial is recorded.
          controller.setTrustDecision({
            kind: trustResult.persisted ? 'saved' : 'temporary',
            trusted: trustResult.arg === '--approve',
          });
        }
      } catch (err) {
        controller.outputChannel.appendLine(
          `[extension] trust gate error: ${String(err)} — defaulting to --no-approve`,
        );
        controller.setTrustDecision({ kind: 'temporary', trusted: false });
      }
    }

    await controller.start(status);
    // Fetch slash commands once transport is live.
    void controller.getCommands();

    // Restore last session if available (Phase 7 session persistence).
    const savedSessionPath = context.workspaceState.get<string>('sqoweWingman.lastSessionPath');
    if (savedSessionPath) {
      try {
        const success = await controller.switchSession(savedSessionPath);
        if (!success) {
          // Session switch was cancelled (not an error) - don't clear the saved path
          console.log('Sqowe Wingman: session restore was cancelled');
        }
      } catch {
        // Session might have been deleted; clear the saved path.
        context.workspaceState.update('sqoweWingman.lastSessionPath', undefined);
      }
    }
  })().catch((err: unknown) => {
    // Catch any unexpected rejection from the activation IIFE so it is always
    // surfaced to the output channel rather than silently swallowed.
    controller.outputChannel.appendLine(
      `[extension] activation error: ${String(err)}`,
    );
  });
}

export function deactivate(): void {
  _controller?.dispose();
  _controller = undefined;
}

/** True only if `p` exists and is a regular file (not a directory/other entry). */
function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
