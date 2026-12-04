/**
 * AgentController — owns the session lifecycle for one workspace folder.
 *
 * Phase 1 additions vs scaffold:
 *  - Holds a single RpcTransport; disposes it cleanly on restart or deactivation.
 *  - Guards concurrent start() calls with an in-flight promise (_starting).
 *  - Creates and owns a VS Code OutputChannel for transport diagnostics.
 *  - Retries start when a workspace folder becomes available.
 */

import * as vscode from 'vscode';
import { isAllowedExtraEnvKey, RpcTransport } from './rpc-transport';
import type { AgentTransport, RpcEvent } from './transport';
import type { WingmanViewProvider } from '../webview/provider';
import type { PiStatus, PiCommand, SessionStats, ModelState, AttachedImage, InstructionFilesInfo, AgentMemoryInfo } from '../shared/messages';
import { isPiCommandSource } from '../shared/messages';
import { UiProtocolBridge } from '../ui-protocol/bridge';
import type { DialogStyle } from '../ui-protocol/bridge';
import { normalizeBundledExtensionPaths, buildExtraArgs } from './spawn-args';
import {
  readModelMemory, writeModelMemory, mergeModelMemory, hasModelRef, normalizeModelMemory,
} from './model-memory';
import type { MementoLike, ModelMemory } from './model-memory';
import type { TrustDecision } from '../trust/project-trust';

/**
 * Commands that change the active model or thinking level (directly, or by
 * switching/branching the session). A successful one triggers a get_state
 * refresh so the model status bar reflects the new value.
 */
/**
 * Pending resolver for _reportInstructionFiles(), with a nonce for
 * correlation. Defined as a named interface (not an inline object type)
 * to prevent TypeScript's control-flow analysis from narrowing the
 * private field to 'never' after assignments across await boundaries.
 */
interface InstructionFilesWaiter {
  resolve: (info: InstructionFilesInfo | null) => void;
  nonce: number;
}

const MODEL_AFFECTING_COMMANDS = new Set<string>([
  'set_model',
  'cycle_model',
  'set_thinking_level',
  'cycle_thinking_level',
  'switch_session',
  'new_session',
  'fork',
  'clone',
]);

/**
 * Coerce the raw `data.tokens` sub-object from pi's `get_session_stats` response into
 * the typed `SessionStats['tokens']` shape (the four per-bucket counters:
 * `input` / `output` / `cacheRead` / `cacheWrite`). Returns `undefined` when the
 * field is absent (e.g. no model response yet). Bucket names follow pi-ai's
 * `Usage` type, which is camelCase on the wire — there is no snake_case variant
 * to accept. A bucket that is missing / null / non-numeric parses to `null`,
 * not 0, so the footer formatter can skip it instead of printing `↻0k`.
 *
 * Exported for unit testing — the controller-side integration is exercised via
 * `_fetchSessionStats` in the existing controller.test.ts stats block.
 */
export function parseTokenBuckets(raw: unknown): SessionStats['tokens'] {
  if (raw === null || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const r = (k: string): number | null => {
    const v = o[k];
    if (v === null || v === undefined) return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  return {
    input: r('input'),
    output: r('output'),
    cacheRead: r('cacheRead'),
    cacheWrite: r('cacheWrite'),
  };
}

/**
 * Shared parser for the `data` payload of `get_session_stats`. Used by both
 * the status-bar fetch path (`_fetchSessionStats`) and the footer-card path
 * (`_fetchSettledStats`) so both code paths stay structurally identical
 * even though their fetch race-windows are independent.
 *
 * Numeric-string coercion throughout; `totalMessages` also accepts a
 * snake_case `total_messages` alias as a defensive parity with pi's RPC
 * conventions. Treats null/undefined/'' as absent (null) rather than zero. The `startedAt`
 * parameter is the host-side session-start timestamp (not part of pi's
 * response) — passed through for the formatter to fall back on when
 * `elapsedMs` hasn't been stamped yet.
 */
export function parseStatsPayload(
  data: Record<string, unknown>,
  startedAt: number | undefined,
): SessionStats {
  const toFiniteOrNull = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const tokensRaw = data['tokens'];
  return {
    // FIX: pi returns totals nested under `tokens`, not as top-level `totalTokens`.
    totalTokens:   toFiniteOrNull((tokensRaw as Record<string, unknown> | undefined)?.['total']),
    // FIX: pi returns cost at top-level `cost`, not `totalCost`.
    totalCost:     toFiniteOrNull(data['cost']),
    totalMessages: toFiniteOrNull(data['totalMessages'] ?? data['total_messages']),
    contextUsage:  parseContextUsage(data['contextUsage'], toFiniteOrNull),
    // Per-bucket usage (input/output/cacheRead/cacheWrite) for the chat footer.
    tokens:        parseTokenBuckets(tokensRaw),
    // Wall-clock origin so the footer can render elapsed time without a
    // separate round-trip. `elapsedMs` is stamped separately by the
    // settled-path caller with the frozen turn duration.
    startedAt,
  };
}

/**
 * Subtract the previous settled snapshot from the current one, field by
 * field, to surface per-turn deltas for the chat footer card. pi's
 * get_session_stats accumulates across the session (assistant + tools +
 * compactions / branch summaries — see docs/json.md § get_session_stats),
 * so without this diff a footer would mix an honest per-turn elapsed time
 * with cumulative-pretending-to-be-per-turn numbers.
 *
 * On the FIRST settled snapshot (previous is null), the snapshot is
 * returned as-is. The very first turn in a session cannot have a delta.
 * Negative deltas (provider counter resets, race conditions) are clamped
 * to 0 and turned into `null` so the formatter skips them — a token
 * bucket showing a negative "usage" makes no sense.
 *
 * Fields that are not part of the delta (totalTokens, totalMessages,
 * contextUsage, startedAt) are dropped from the diffed snapshot so the
 * footer only ever carries per-turn numbers. `elapsedMs`, when present
 * in `current`, is preserved.
 */
export function diffSettledStats(
  current: SessionStats,
  previous: SessionStats | null,
): SessionStats {
  if (!previous) return { ...current };
  const delta = (a: number | null | undefined, b: number | null | undefined): number | null => {
    const av = typeof a === 'number' && Number.isFinite(a) ? a : 0;
    const bv = typeof b === 'number' && Number.isFinite(b) ? b : 0;
    const d = av - bv;
    return d > 0 ? d : null;
  };
  const tk = current.tokens;
  const pk = previous.tokens;
  const diffedTokens = tk ? {
    input:      delta(tk.input,      pk?.input),
    output:     delta(tk.output,     pk?.output),
    cacheRead:  delta(tk.cacheRead,  pk?.cacheRead),
    cacheWrite: delta(tk.cacheWrite, pk?.cacheWrite),
  } : undefined;
  return {
    totalTokens: null,           // cumulative — not meaningful per-turn
    totalCost:   delta(current.totalCost, previous.totalCost),
    totalMessages: null,         // cumulative — not meaningful per-turn
    tokens:      diffedTokens,
    elapsedMs:   current.elapsedMs,
    startedAt:   undefined,      // session-level — not meaningful per-turn
  };
}

/**
 * Coerce the raw `data.contextUsage` sub-object from pi's `get_session_stats` response into
 * the typed `SessionStats['contextUsage']` shape. Returns `undefined` when the field is
 * absent (no model / no context window), preserving the documented transient state where
 * `tokens` / `percent` may be `null` (post-compaction). Accepts both camelCase and
 * snake_case sub-field names as a defensive parity with the rest of the parser.
 *
 * Exported for unit testing — the controller-side integration is exercised via
 * `_fetchSessionStats` in the existing controller.test.ts stats block.
 */
export function parseContextUsage(
  raw: unknown,
  toFiniteOrNull: (v: unknown) => number | null,
): SessionStats['contextUsage'] {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  // Tolerate the entire object being null (some RPC wrappers return
  // `contextUsage: null` instead of omitting the key entirely).
  return {
    tokens:        toFiniteOrNull(obj['tokens']        ?? obj['tokens_used']),
    contextWindow: toFiniteOrNull(obj['contextWindow'] ?? obj['context_window']),
    percent:       toFiniteOrNull(obj['percent']       ?? obj['percent_used']),
  };
}

export class AgentController implements vscode.Disposable {
  private _transport: AgentTransport | undefined;
  private _eventDisposable: vscode.Disposable | undefined;
  private _closeDisposable: vscode.Disposable | undefined;
  private _folderWatcher: vscode.Disposable | undefined;
  /** Persistent listener for active-folder removal in running multi-root sessions. */
  private _activeFolderWatcher: vscode.Disposable | undefined;
  private _provider: WingmanViewProvider | undefined;
  private _piStatus: PiStatus | undefined;
  /**
   * The workspace folder path the user has explicitly selected (multi-root).
   * `undefined` means "use the first workspace folder" (default).
   */
  private _activeFolderPath: string | undefined;
  /**
   * The cwd the currently running transport was spawned with. Set in _doStart
   * after a successful transport.start(); cleared on teardown. Used as the
   * stable "previous cwd" reference in the folder-change watcher so we never
   * call _resolveCwd() (which mutates _activeFolderPath) for comparisons.
   */
  private _currentCwd: string | undefined;
  /**
   * The trust flag to pass when spawning pi for the current active folder.
   * `'--approve'` / `'--no-approve'` / `undefined` (no flag).
   */
  private _trustArg: string | undefined;
  /** True while pi is mid-turn (between agent_start and agent_end). */
  private _isStreaming = false;
  /** True once the agentBusy context key has been initialised (avoids a
   * setContext call before the extension is fully activated). */
  private _busyKeyInitialised = false;
  /** Most-recent session stats (updated after every agent_end). */
  private _lastSessionStats: SessionStats | null = null;
  /** True while a get_session_stats fetch is in flight — prevents races. */
  private _statsFetchSeq = 0;
  /** Independent seq counter for the chat-footer-card fetch path. The
   *  status-bar path and the footer path share pi-side but have separate
   *  race windows: a status-bar refresh triggered between agent_end and
   *  agent_settled must not seq-guard the footer out of pushing.
   *  Bumped from three places: each settled fetch at issue time, an
   *  accepted prompt (kills the previous turn's in-flight footer by
   *  design — a stale footer must not re-appear above the new prompt),
   *  and `_resetSessionGenerationState`. Under the `_settledFooterChain`
   *  serialization two settled fetches can no longer overlap, so the
   *  in-fetch superseded branch is defence-in-depth only. */
  private _settledFetchSeq = 0;
  /** Wall-clock start of the active session, ms epoch. Set on successful
   *  transport start in `_doStart`; cleared on `onNewSession` so the
   *  footer-card elapsed timer doesn't carry across sessions. */
  private _sessionStartedAt: number | undefined;
  /** Prompts accepted by the host whose run has not yet reached
   *  `agent_settled`, in acceptance order. `sendPrompt` — the ONLY
   *  user-turn boundary (`agent_start` is a pure streaming toggle) —
   *  pushes an entry; the `agent_settled` handler dequeues the OLDEST
   *  one, because pi settles runs in prompt order. Binding the elapsed
   *  origin and the fetch's turn guard to the dequeued entry (never to
   *  live fields) closes the race where a prompt accepted in the
   *  `agent_end` → `agent_settled` window would otherwise let the
   *  finished run's footer (a) report ~0 elapsed from the NEW prompt's
   *  stamp, (b) wipe the new turn's origin, (c) post under the NEW
   *  turn's id, and (d) store `_lastSettledStats` as if it belonged to
   *  the new turn. Cleared by `onNewSession` / `_doStart`. */
  private _pendingRuns: Array<{ turnId: number; startedAt: number }> = [];
  /** Last successful settled-fresh snapshot. pi's get_session_stats is
   *  cumulative across the session (docs/json.md § get_session_stats),
   *  so the footer card needs to diff against this to surface per-turn
   *  token buckets and cost — otherwise an honest per-turn elapsed
   *  number would mix with cumulative-pretending-to-be-per-turn
   *  counters and mislead the user. Cleared on session reset; seeded
   *  by `_seedBaseline` on session resume so a reconnected transport
   *  doesn't render the entire session's tokens as one turn. */
  private _lastSettledStats: SessionStats | null = null;
  /** Session-generation-scoped marker that the next successful settled
   *  snapshot must be posted as-is (first-turn semantics) instead of
   *  diffed against `_lastSettledStats`. Raised when a settled fetch
   *  fails or its post is superseded — the lost turn's usage window can
   *  no longer be attributed, and silently merging it into the next
   *  footer would overstate that turn. Scoped to the `_sessionGen`
   *  value it was raised in so a stale fetch from a previous session /
   *  transport cannot flag the new one. */
  private _pendingBaselineReset: number | null = null;
  /** Bumped on every session-generation change (`onNewSession`,
   *  `_doStart`) — NOT on prompts. Settled fetches capture it at issue
   *  time so a late resolution knows whether its recovery still applies
   *  to the live session. */
  private _sessionGen = 0;
  /** In-flight `_seedBaseline()` promise (session resume only). The
   *  first post-resume `agent_settled` awaits it so the footer diffs
   *  against the pre-disconnect baseline instead of racing the seed and
   *  rendering the entire session as one turn. */
  private _seedBaselinePromise: Promise<void> | undefined;
  /** Serialization chain for settled-footer tails. Settles are rare, but
   *  their async tails overlap — a previous turn's stats fetch can still
   *  be in flight when the next turn settles — and the tails mutate
   *  shared footer state (`_lastSettledStats`, `_pendingBaselineReset`).
   *  Running them strictly one-after-another means a superseded turn's
   *  miss raises the recovery flag BEFORE the next turn's tail consumes
   *  it (honest cumulative footer), never AFTER — which would poison a
   *  baseline the newer turn had already written and make the following
   *  turn render the whole session as one delta. The chain is just
   *  ordering; a tail whose generation died is still dropped by its own
   *  turn-id/gen guards. Reset by `_resetSessionGenerationState`: a tail
   *  can hang forever on an RPC that never resolves (pi respawned
   *  mid-request — transport RPCs settle only when a response arrives),
   *  and a fresh generation must not queue behind that dead promise. */
  private _settledFooterChain: Promise<void> = Promise.resolve();
  /** Wall-clock cap for the RPCs a settled-footer tail blocks on (the
   *  resume-seed await and the get_session_stats fetch). Transport RPCs
   *  settle only when a correlated response arrives, so a request lost
   *  to a pi respawn would otherwise hang the tail — and via the chain,
   *  every future footer with it. On timeout the tail proceeds: a seed
   *  that lands late is still guarded, and a timed-out fetch counts as
   *  a miss (recovery flag), not as data. Instance field so tests can
   *  shrink it. */
  private _settleRpcTimeoutMs = 10_000;
  /** Turn-id counter incremented at every user-turn boundary
   *  (`sendPrompt`) and at session-generation boundaries
   *  (`onNewSession`, `_doStart`). `agent_start` never touches it.
   *  Settled fetches capture the id from their dequeued `_pendingRuns`
   *  entry (or live, when the queue is empty) so a fetch that resolves
   *  after a newer prompt or session reset is dropped before it can
   *  corrupt `_lastSettledStats` or re-append a stale footer
   *  mid-transcript. */
  private _currentTurnId = 0;
  /** Cached list of user slash commands for the current session. */
  private _commands: PiCommand[] = [];
  /** In-flight getCommands promise — coalesces concurrent fetches into one RPC call. */
  private _commandsFetch: Promise<void> | undefined;
  /** Raw (unfiltered) command names from the last successful get_commands response.
   * Stored so _reportInstructionFiles() can check for internal commands without
   * issuing a second RPC round-trip. */
  private _rawCommandNames: Set<string> = new Set();
  /** In-flight start promise — prevents concurrent spawns. */
  private _starting: Promise<void> | undefined;
  private _disposed = false;
  /** Incremented on every _doStart call; used to detect stale completions. */
  private _startSeq = 0;
  /** Bundled pi extension paths passed as `-e` args on spawn (de-duplicated). */
  private _bundledExtensionPaths: readonly string[];
  /** Wingman-specific env vars handed to the pi child on spawn (see RpcTransport). */
  private _extraEnv: Record<string, string> = {};
  /** Owned output channel — disposed with the controller. */
  private readonly _outputChannel: vscode.OutputChannel;
  /** Handles extension_ui_request events from pi. */
  private readonly _uiBridge: UiProtocolBridge;
  /** Fires when a session is created or branched (new / fork / clone) so the
   * sessions view can refresh without the user hitting Refresh manually. */
  private readonly _onSessionsChanged = new vscode.EventEmitter<void>();
  public readonly onSessionsChanged: vscode.Event<void> = this._onSessionsChanged.event;
  /** Fires when the active workspace folder changes (multi-root). */
  private readonly _onActiveFolderChanged = new vscode.EventEmitter<string>();
  public readonly onActiveFolderChanged: vscode.Event<string> = this._onActiveFolderChanged.event;
  /** Fires with the active model + thinking level (null = unknown / pi down). */
  private readonly _onModelState = new vscode.EventEmitter<ModelState | null>();
  public readonly onModelState: vscode.Event<ModelState | null> = this._onModelState.event;
  /** Most-recent model state. */
  private _lastModelState: ModelState | null = null;
  /** Sequence guard for concurrent get_state fetches. */
  private _modelStateSeq = 0;
  /** Fires after session (re)start with resolved instruction file info (null = unavailable). */
  private readonly _onInstructionFiles = new vscode.EventEmitter<InstructionFilesInfo | null>();
  public readonly onInstructionFiles: vscode.Event<InstructionFilesInfo | null> = this._onInstructionFiles.event;
  /**
   * Holds the pending _reportInstructionFiles() resolver + its nonce.
   * Using a named interface (not an inline object literal) prevents TypeScript's
   * control-flow narrowing from inferring 'never' across await boundaries.
   * The nonce guards against stale callbacks from superseded requests.
   */
  private _instructionFilesWaiter: InstructionFilesWaiter | undefined;
  private _instructionFilesNonce = 0;
  /**
   * `context.workspaceState`, injected after construction (mirrors setProvider).
   * Backs the model/thinking memory — see agent/model-memory.ts for why pi
   * cannot be asked to remember the choice itself.
   */
  private _stateStorage: MementoLike | undefined;
  /** In-memory cache of the remembered pair, kept in sync with _stateStorage. */
  private _modelMemory: ModelMemory | undefined;
  /**
   * Nesting depth of the active runSuppressingModelRefresh() windows, which is
   * what keeps the status bar from briefly flashing pi's default mid-sequence.
   * A counter,
   * not a boolean: two *overlapping* (non-nested) windows would make a
   * save/restore boolean latch on. A finishes first and restores the false it
   * read on entry, then B finishes and restores the true it read on entry —
   * leaving suppression stuck on, after which no MODEL_AFFECTING command would
   * ever refresh the model state again. VS Code command handlers can overlap
   * because newSession awaits. A counter cannot latch: it only reaches zero
   * when every window has closed.
   */
  private _suppressModelRefreshDepth = 0;
  /**
   * Tail of the serialized model-memory write chain (see _commitMemory). Never
   * rejects, so a failed write cannot poison the next one.
   */
  private _memoryWrite: Promise<void> = Promise.resolve();

  constructor(bundledExtensionPaths: readonly string[] = []) {
    // Normalize + de-duplicate so bad/duplicate entries never yield `-e ''` or
    // repeated `-e` pairs (which could double-load an extension on the pi side).
    this._bundledExtensionPaths = normalizeBundledExtensionPaths(bundledExtensionPaths);
    this._outputChannel = vscode.window.createOutputChannel('Sqowe Wingman');
    this._uiBridge = new UiProtocolBridge(
      this._outputChannel,
      (info) => {
        // Bridge callback: resolve the pending _reportInstructionFiles() promise
        // only if the nonce still matches (prevents stale cross-call delivery).
        const waiter = this._instructionFilesWaiter as InstructionFilesWaiter | undefined;
        if (waiter && waiter.nonce === this._instructionFilesNonce) {
          this._instructionFilesWaiter = undefined;
          waiter.resolve(info);
        }
      },
      (info: AgentMemoryInfo | null) => {
        // Bridge callback: the claude-memory extension reports unsolicited from
        // session_start, so there's no command/nonce dance — just forward to the
        // webview (the provider queues it until the webview is ready).
        this._provider?.postClaudeMemory(info);
      },
      (info: AgentMemoryInfo | null) => {
        // Bridge callback: same contract for the codex-memory extension.
        this._provider?.postCodexMemory(info);
      },
    );
  }

  /**
   * Replace the bundled `-e` extension paths used on the next spawn. Backs the
   * `sqoweWingman.shareClaudeMemory` toggle (which gates the claude-memory
   * extension); call `reload()` afterwards to respawn pi with the new set.
   * De-duplicated like the constructor.
   */
  public setBundledExtensionPaths(paths: readonly string[]): void {
    this._bundledExtensionPaths = normalizeBundledExtensionPaths(paths);
  }

  /**
   * Replace the deliberate extra env for the pi child; call `reload()`
   * afterwards to respawn pi so the new values take effect.
   *
   * Only Wingman's own `WINGMAN_*` namespace is accepted. The child env is
   * allowlisted at spawn (see `buildChildEnv` in rpc-transport), and this seam
   * is for passing Wingman's variables through it — not for overriding PATH,
   * HOME or TZ. Out-of-namespace keys are dropped and logged rather than
   * silently honoured; the transport enforces the same rule at spawn.
   */
  public setExtraEnv(env: Record<string, string>): void {
    const accepted: Record<string, string> = {};
    const rejected: string[] = [];
    for (const [key, value] of Object.entries(env)) {
      if (isAllowedExtraEnvKey(key)) accepted[key] = value;
      else rejected.push(key);
    }
    if (rejected.length > 0) {
      this._outputChannel.appendLine(
        `[AgentController] setExtraEnv: ignored non-WINGMAN_* key(s): ${rejected.join(', ')}`,
      );
    }
    this._extraEnv = accepted;
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /** The shared diagnostics channel (also used by the pi locator at startup). */
  public get outputChannel(): vscode.OutputChannel {
    return this._outputChannel;
  }

  /**
   * True while pi is processing a turn. A prompt sent now would be rejected by
   * pi unless it carries a streamingBehavior, so callers should gate on this
   * (Phase 2 will add steer / follow-up queueing instead of plain rejection).
   */
  public get isStreaming(): boolean {
    return this._isStreaming;
  }

  /** The most recently fetched session statistics, or null before the first turn. */
  public get lastSessionStats(): SessionStats | null {
    return this._lastSessionStats;
  }

  /** The most recently fetched slash command list. */
  public get commands(): PiCommand[] {
    return this._commands;
  }

  public setProvider(provider: WingmanViewProvider): void {
    this._provider = provider;
    this._uiBridge.setProvider(provider);
  }

  /**
   * Choose the surface blocking `select` / `input` dialogs are drawn on — an
   * in-chat question card or a native quick pick. Backs the
   * `sqoweWingman.dialogStyle` setting; the bridge owns the decision, so this is
   * a pass-through (the bridge is not exposed directly).
   */
  public setDialogStyle(style: DialogStyle): void {
    this._uiBridge.setDialogStyle(style);
  }

  /**
   * Set the trust flag derived from the project-trust gate result.
   * Must be called before `start()` for the flag to take effect.
   *
   * - `{ kind: 'no-resources' }` → no flag
   * - `{ kind: 'saved', trusted: true }` → `--approve`
   * - `{ kind: 'saved', trusted: false }` → `--no-approve`
   * - `{ kind: 'needs-prompt' }` → clears any previous flag (safe default: no
   *   project resources loaded) so a stale decision from a prior folder never
   *   leaks into a new spawn.
   */
  public setTrustDecision(decision: TrustDecision): void {
    if (decision.kind === 'no-resources') {
      this._trustArg = undefined;
    } else if (decision.kind === 'saved' || decision.kind === 'temporary') {
      this._trustArg = decision.trusted ? '--approve' : '--no-approve';
    } else {
      // needs-prompt — caller has not resolved trust yet; clear any stale arg.
      this._trustArg = undefined;
    }
  }

  /**
   * Initialise the active folder path without triggering a transport restart.
   * Used by extension.ts during activation to restore the persisted folder
   * before `start()` is called for the first time.
   *
   * Unlike `setActiveFolderPath`, this method:
   *  - Does NOT restart the transport.
   *  - DOES fire `onActiveFolderChanged` so any listeners initialise correctly.
   *  - Validates that the path is still among the open workspace folders;
   *    silently ignores the call if it is not.
   */
  public initActiveFolderPath(folderPath: string): void {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.some((f) => f.uri.fsPath === folderPath)) return;
    this._activeFolderPath = folderPath;
    this._onActiveFolderChanged.fire(folderPath);
  }

  /** Serialises all start/restart operations. Every call to _serializedStart
   * chains onto this promise, so concurrent restarts queue up rather than
   * racing to spawn multiple pi processes. */
  private _restartChain: Promise<void> = Promise.resolve();

  /**
   * Force a transport restart for the current active folder, even if the
   * folder path has not changed. Used by `trustProject` to apply a new trust
   * decision immediately without requiring a folder switch.
   * Serialized against concurrent restarts and start() calls.
   * Only restarts when piStatus is 'found' or 'version-warning' (has a valid
   * executable path); returns immediately for all other statuses.
   */
  public forceRestart(piStatus: PiStatus): Promise<void> {
    if (this._disposed) return Promise.resolve();
    if (piStatus.kind !== 'found' && piStatus.kind !== 'version-warning') {
      return Promise.resolve();
    }
    return this._serializedStart(piStatus, { tearDownFirst: true });
  }

  /**
   * Reload the pi sidecar in place.
   *
   * Re-spawns the pi process with a freshly located binary (picks up system
   * updates and reinstalls) while preserving the current conversation by
   * capturing the session file and resuming it via `--session <path>`.
   *
   * This method owns all user-facing notifications and never throws — the
   * command handler does not need a try/catch around it.
   *
   * Sequence:
   *  1. Update the cached pi status.
   *  2. If `not-found`, tear down cleanly and return (caller shows the error).
   *  3. Capture `sessionFile` from `get_state` (best-effort; undefined if pi down).
   *  4. Attempt a serialized restart, optionally with `--session <path>`.
   *  5. If the transport is not running after the attempt and a session was
   *     captured, retry once without `--session` (fresh session fallback).
   *  6. Perform post-start refresh (transcript repaint or reset, commands, model).
   */
  public async reload(status: PiStatus): Promise<void> {
    // Authoritative busy guard — refuse reload mid-turn regardless of how the
    // method is invoked (command, palette, or future callers).
    if (this._isStreaming) {
      this._outputChannel.appendLine('[AgentController] reload: refused — agent is mid-turn');
      void vscode.window.showInformationMessage(
        'Sqowe Wingman: cannot reload while the agent is working.',
      );
      return;
    }

    this._piStatus = status;

    if (status.kind !== 'found' && status.kind !== 'version-warning') {
      // Not runnable (not-found or any future non-runnable kind) — tear down.
      this._tearDownTransport();
      return;
    }

    const runnableStatus = status;

    // Step 1: capture the current session file (best-effort).
    let sessionFile: string | undefined;
    try {
      if (this._transport?.isRunning) {
        const resp = await this.sendCommand({ type: 'get_state' });
        if (resp.success && typeof resp.data === 'object' && resp.data !== null) {
          const sf = (resp.data as Record<string, unknown>)['sessionFile'];
          if (typeof sf === 'string' && sf !== '') {
            sessionFile = sf;
          }
        }
      }
    } catch {
      // Best-effort — continue without resume if get_state fails.
    }

    // Step 2: attempt start (with resume if we have a session file).
    // Re-check streaming immediately before teardown — a turn may have started
    // while get_state was in flight.
    if (this._isStreaming) {
      this._outputChannel.appendLine('[AgentController] reload: aborted — agent became busy after guard');
      void vscode.window.showInformationMessage(
        'Sqowe Wingman: cannot reload while the agent is working.',
      );
      return;
    }
    await this._serializedStart(runnableStatus, {
      tearDownFirst: true,
      resumeSessionPath: sessionFile,
      quiet: true,
    });

    // Step 3: if the transport is not running and we tried to resume,
    // fall back to a fresh session.
    let usedFreshFallback = false;
    if (sessionFile && !this._transport?.isRunning) {
      this._outputChannel.appendLine(
        '[AgentController] reload: resume failed — retrying with fresh session',
      );
      await this._serializedStart(runnableStatus, { tearDownFirst: true, quiet: true });
      usedFreshFallback = true;
    }

    // Step 4: if the transport is still not running after all attempts, bail.
    if (!this._transport?.isRunning) {
      this._outputChannel.appendLine('[AgentController] reload: failed to start pi');
      void vscode.window.showErrorMessage(
        'Sqowe Wingman: reload failed — pi could not be started.',
      );
      return;
    }

    // Step 5: post-start refresh (best-effort — never throws).
    try {
      if (usedFreshFallback) {
        this._provider?.postSessionReset();
        void vscode.window.showInformationMessage(
          'Sqowe Wingman: started a fresh session (previous one could not be resumed).',
        );
        // Repaint transcript to match the new (empty) session state.
        await this.loadSessionMessages();
      } else {
        // Always sync the transcript — covers both resume (repaint from session)
        // and fresh start (pi was down; new empty session replaces old stale UI).
        await this.loadSessionMessages();
      }
      void this.getCommands();
      void this._refreshModelState();
      // Report resolved instruction files after reload (non-blocking).
      void this._reportInstructionFiles();
    } catch (err) {
      this._outputChannel.appendLine(
        `[AgentController] reload: post-start refresh failed: ${String(err)}`,
      );
      void vscode.window.showErrorMessage(
        'Sqowe Wingman: agent reloaded but failed to refresh the session view.',
      );
    }
  }

  /**
   * Initialise the `sqoweWingman.agentBusy` context key to `false`.
   * Must be called once from `extension.ts` after the controller is created,
   * so the key exists before any menu `enablement` expression is evaluated.
   */
  public initBusyContextKey(): void {
    if (this._busyKeyInitialised) return;
    this._busyKeyInitialised = true;
    // Publish the *current* streaming state so the menu enablement expression
    // is immediately correct, even if initBusyContextKey is called mid-turn.
    void vscode.commands.executeCommand('setContext', 'sqoweWingman.agentBusy', this._isStreaming);
  }

  /**
   * Set the active workspace folder (multi-root support).
   * If the path is not among the current workspace folders it is ignored.
   * Restarts the transport if the folder actually changed and pi is running.
   * Serialized against concurrent restarts.
   */
  public async setActiveFolderPath(
    folderPath: string,
    piStatus?: PiStatus,
  ): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.some((f) => f.uri.fsPath === folderPath)) return;
    if (this._activeFolderPath === folderPath) return;

    this._activeFolderPath = folderPath;
    this._onActiveFolderChanged.fire(folderPath);

    // Only restart the transport when we have a runnable pi status.
    const status = piStatus ?? this._piStatus;
    if (status?.kind === 'found' || status?.kind === 'version-warning') {
      await this._serializedStart(status, { tearDownFirst: true });
    }
  }

  /**
   * Send an arbitrary RPC command and return the response.
   * All command code must go through this — never touch the concrete transport.
   */
  public async sendCommand(command: import('./transport').RpcCommand): Promise<import('./transport').RpcResponse> {
    if (!this._transport?.isRunning) {
      throw new Error('Sqowe Wingman: agent transport is not running');
    }
    const response = await this._transport.send(command);
    // After a command that may have changed the model/thinking level, refresh
    // the cached state (non-blocking) so the status bar stays accurate. get_state
    // is not in the set, so this never recurses.
    if (response.success && MODEL_AFFECTING_COMMANDS.has(command.type) && this._suppressModelRefreshDepth === 0) {
      void this._refreshModelState();
    }
    return response;
  }

  /**
   * Run `fn` with the automatic post-command `get_state` refresh suppressed.
   *
   * Used by the new_session + model-re-apply sequence: without it, `new_session`
   * fires a refresh that pushes pi's freshly-resolved *default* model into the
   * status bar and webview, only for `restoreModelChoice` to overwrite it a
   * moment later. The restore issues its own single refresh at the end, so the
   * net number of `get_state` round-trips is one instead of three.
   */
  public async runSuppressingModelRefresh<T>(fn: () => Promise<T>): Promise<T> {
    this._suppressModelRefreshDepth++;
    try {
      return await fn();
    } finally {
      this._suppressModelRefreshDepth--;
    }
  }

  // ─── Model / thinking memory ───────────────────────────────────────────────

  /**
   * Inject the workspace-scoped memento that backs the model memory. Called
   * from activate() right after construction, like setProvider.
   */
  public setStateStorage(memento: MementoLike | undefined): void {
    this._stateStorage = memento;
    this._modelMemory = readModelMemory(memento);
  }

  /** The remembered model + thinking choice for this workspace, if any. */
  public get modelMemory(): ModelMemory | undefined {
    return this._modelMemory;
  }

  /**
   * Record a model the user explicitly picked (Set Model, Cycle Model), so a
   * later `new_session` can restore it.
   *
   * Also backfills `thinkingLevel` from the live session when nothing is
   * remembered yet: pi re-resolves the two halves independently, so storing
   * only the model would leave the thinking level to fall back to the default
   * on the next new session. The live value is the right backfill here — the
   * user is looking at it and has not changed it.
   */
  public rememberModelChoice(provider: string, modelId: string): void {
    if (!provider || !modelId) return;
    const patch: ModelMemory = { provider, modelId };
    if (!this._modelMemory?.thinkingLevel) {
      const live = this._lastModelState?.thinkingLevel;
      if (live) patch.thinkingLevel = live;
    }
    this._commitMemory(mergeModelMemory(this._modelMemory, patch));
  }

  /** Record an explicitly chosen thinking level (Set / Cycle Thinking Level). */
  public rememberThinkingLevel(level: string): void {
    if (!level) return;
    this._commitMemory(mergeModelMemory(this._modelMemory, { thinkingLevel: level }));
  }

  /**
   * Re-apply the remembered model + thinking level to the live pi session.
   *
   * Only ever called after `new_session`, which is the one command that loses
   * the selection: pi builds a fresh runtime and re-resolves both halves from
   * CLI flags / global settings. `switch_session`, `fork` and `clone` must NOT
   * come through here — pi restores those from the transcript
   * (`getSessionContextSettings` replays `model_change` / `thinking_level_change`),
   * and overriding them would discard the real session's own choice.
   *
   * No-op when nothing is remembered. Otherwise **both** halves are always
   * re-sent: `new_session` runs with the refresh suppressed, so `_lastModelState`
   * is still the *previous* session's value here and says nothing about what pi
   * just resolved to. Comparing against it would skip the re-apply in precisely
   * the common case — the user is on their remembered model, presses New Session,
   * and the cache looks like a match — and the trailing refresh would then
   * publish pi's default. One `get_state` fires at the end either way, so the
   * status bar and webview settle on what pi actually accepted.
   *
   * Always ends with exactly one `get_state`, whatever the memory holds. That
   * matters because the caller suppresses the automatic refresh around the
   * `new_session` send: if this returned early, the suppressed refresh would
   * never be replaced and `onModelState` would keep publishing the *previous*
   * session's model — which also gates the webview's image affordances on
   * `supportsImages`.
   *
   * Throws when a re-apply is rejected or the transport fails. The caller is
   * expected to treat that as non-fatal: pi has already created the session.
   */
  public async restoreModelChoice(): Promise<void> {
    const memory = this._modelMemory;
    if (!memory) {
      // Nothing to re-apply, but the refresh is still owed to the caller.
      await this._refreshModelState();
      return;
    }

    const failures: string[] = [];
    try {
      await this.runSuppressingModelRefresh(async () => {
        if (hasModelRef(memory)) {
          const res = await this.sendCommand({
            type: 'set_model',
            provider: memory.provider,
            modelId: memory.modelId,
          });
          if (!res.success) {
            failures.push(`model ${memory.provider}/${memory.modelId} — ${res.error ?? 'unknown error'}`);
          }
        }
        // Only follow with the level when the remembered model is actually
        // active: pi clamps the level to the active model's capabilities, so
        // sending it after a rejected model would report a success that does not
        // describe the pair the user chose.
        if (memory.thinkingLevel && failures.length === 0) {
          const res = await this.sendCommand({ type: 'set_thinking_level', level: memory.thinkingLevel });
          if (!res.success) {
            failures.push(`thinking level ${memory.thinkingLevel} — ${res.error ?? 'unknown error'}`);
          }
        }
      });
    } finally {
      // Publish what pi actually settled on in every case: the success:false
      // path records into `failures`, a throw propagates after this runs.
      // Skipping it on the throw path would leave the status bar and webview
      // showing stale values. _refreshModelState swallows its own errors, so it
      // cannot mask the original throw.
      await this._refreshModelState();
    }

    if (failures.length > 0) {
      // The memory is deliberately kept. A rejected re-apply is usually
      // transient (pi not fully ready, auth flapping) or a model that has since
      // been removed from the catalog; silently discarding the user's choice is
      // worse than retrying it on the next new session, and the warning below
      // tells them why it did not stick.
      this._outputChannel.appendLine(
        `[model-memory] could not restore ${failures.join('; ')} — keeping the remembered choice for the next new session`,
      );
      throw new Error(failures.join('; '));
    }
  }

  /** Merge into the cache and persist. Storage failures are swallowed. */
  private _commitMemory(memory: ModelMemory | undefined): void {
    // Normalize on the way in as well as on read, so the cache, the memento and
    // the restore path can never disagree — a padded or partially-empty value
    // must not be sent to set_model / set_thinking_level until the next reload.
    const canonical = normalizeModelMemory(memory);
    this._modelMemory = canonical;
    // Serialize the writes. `cycleModel` records the model and the level with
    // two back-to-back commits; two unawaited update() calls on one key can land
    // out of order and leave the older snapshot on disk, which would restore the
    // wrong thinking level after a reload. Chaining also collapses a burst into
    // the final state.
    this._memoryWrite = this._memoryWrite
      .then(() => writeModelMemory(this._stateStorage, canonical))
      .catch(() => { /* writeModelMemory already swallows; belt and braces */ });
  }

  /** The most recently fetched model + thinking level, or null before the first fetch. */
  public get lastModelState(): ModelState | null {
    return this._lastModelState;
  }

  /**
   * Fetch the active model + thinking level via get_state and fire onModelState.
   * Best-effort: sequence-guarded against concurrent fetches, errors swallowed.
   */
  private async _refreshModelState(): Promise<void> {
    if (!this._transport?.isRunning) return;
    const seq = ++this._modelStateSeq;
    try {
      const response = await this.sendCommand({ type: 'get_state' });
      if (seq !== this._modelStateSeq) return; // superseded
      if (!response.success) return;
      const data = (typeof response.data === 'object' && response.data !== null)
        ? response.data as Record<string, unknown>
        : {};
      const model = (typeof data['model'] === 'object' && data['model'] !== null)
        ? data['model'] as Record<string, unknown>
        : null;
      const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
      const inputArr = Array.isArray(model?.['input']) ? (model!['input'] as unknown[]) : [];
      const state: ModelState = {
        modelId: model ? str(model['id']) : null,
        modelName: model ? str(model['name']) : null,
        provider: model ? str(model['provider']) : null,
        thinkingLevel: str(data['thinkingLevel']),
        supportsImages: inputArr.includes('image'),
      };
      this._lastModelState = state;
      // Seed the memory from the first state we see in this workspace, so a
      // first-run new_session still lands on the model the user was already
      // looking at rather than pi's default. Only ever seeds an *empty* memory:
      // once a choice is recorded it is the user's, and neither a
      // switch_session nor the default that new_session just resolved to may
      // overwrite it.
      if (!this._modelMemory && state.provider && state.modelId) {
        this._commitMemory({
          provider: state.provider,
          modelId: state.modelId,
          thinkingLevel: state.thinkingLevel ?? undefined,
        });
      }
      this._onModelState.fire(state);
      // The active model's contextWindow is part of contextUsage (not exposed
      // on get_state directly). Re-fetch session stats so the status-bar
      // denominator updates to the new model without waiting for the next
      // agent_end. Sequence-guard inside _fetchSessionStats keeps this safe
      // against concurrent fetches.
      void this._fetchSessionStats();
    } catch {
      // Best-effort — leave the last known state in place.
    }
  }

  /**
   * Fetch and cache the user slash command list from pi.
   * Pushes the result to the webview automatically.
   *
   * Concurrent callers (extension activation pre-warm + the webview `ready`
   * replay) share a single in-flight fetch so pi sees only one RPC round-trip.
   */
  public getCommands(): Promise<void> {
    if (this._commandsFetch) return this._commandsFetch;
    this._commandsFetch = this._doGetCommands().finally(() => {
      this._commandsFetch = undefined;
    });
    return this._commandsFetch;
  }

  private async _doGetCommands(): Promise<void> {
    if (!this._transport?.isRunning) return;
    try {
      const response = await this.sendCommand({ type: 'get_commands' });
      if (!response.success) {
        this._outputChannel.appendLine(
          `[AgentController] get_commands failed: ${response.error ?? 'unknown'}`,
        );
        return;
      }
      const data = response.data as { commands?: unknown[] } | null;
      const raw = Array.isArray(data?.commands) ? data!.commands : [];
      // Validate each entry — skip malformed ones defensively.
      const valid = raw.filter(
        (c): c is { name: string; description?: unknown; 'argument-hint'?: unknown; source?: unknown } =>
          !!c && typeof c === 'object' && typeof (c as Record<string, unknown>)['name'] === 'string',
      );
      // Cache raw (unfiltered) normalized names so _reportInstructionFiles() can
      // check for internal commands without a second RPC round-trip.
      this._rawCommandNames = new Set(
        valid.map((c) => c.name.replace(/^\//, '')),
      );
      // Filter out built-in TUI commands that are inert over RPC.
      const BUILTIN_INERT = new Set([
        'settings', 'model', 'new', 'resume', 'fork', 'clone',
        'export', 'thinking', 'login', 'logout', 'compact',
      ]);
      const filtered: string[] = [];
      // Internal Wingman command — never shown in the autocomplete.
      const INTERNAL_WINGMAN = new Set(['wingman-instruction-report']);
      this._commands = valid
        .filter((c) => {
          const stripped = c.name.replace(/^\//, '');
          if (BUILTIN_INERT.has(stripped)) {
            filtered.push(c.name);
            return false;
          }
          if (INTERNAL_WINGMAN.has(stripped)) {
            return false; // silently excluded — never user-facing
          }
          return true;
        })
        .map((c) => ({
          // Normalise: ensure every command name starts with '/'
          name: c.name.startsWith('/') ? c.name : `/${c.name}`,
          description: typeof c.description === 'string' ? c.description : '',
          // argument-hint is an optional frontmatter field in prompt templates.
          ...(typeof c['argument-hint'] === 'string' && c['argument-hint'].length > 0
            ? { argumentHint: c['argument-hint'] }
            : {}),
          // Which kind of command this is. The webview needs it to decide
          // whether an attached image can travel with the prompt: only an
          // `extension` command swallows the prompt entirely, while a prompt
          // template (`/footprint`) or a skill (`/skill:…`) is expanded into
          // an ordinary prompt that still carries its images.
          ...(isPiCommandSource(c.source) ? { source: c.source } : {}),
        }));
      if (filtered.length > 0) {
        this._outputChannel.appendLine(
          `[AgentController] filtered out ${filtered.length} inert built-in command(s): ${filtered.join(', ')}`,
        );
      }
      this._provider?.postCommandsList(this._commands);
    } catch (err) {
      this._outputChannel.appendLine(`[AgentController] get_commands error: ${String(err)}`);
    }
  }

  /**
   * Query pi's bundled extension for the resolved instruction files and push
   * the result to the webview banner.
   *
   * Flow:
   *   1. Check get_commands result for 'wingman-instruction-report'.
   *      - Absent (extension not loaded / old pi) → fire null immediately.
   *   2. Send '/wingman-instruction-report' as a prompt (silent — no chat bubble).
   *   3. Await the reserved setStatus callback from UiProtocolBridge (3s timeout).
   *   4. Fire the result via _onInstructionFiles and push to the provider.
   *
   * Never throws; never blocks the caller; all failures degrade to null.
   */
  private async _reportInstructionFiles(): Promise<void> {
    const COMMAND = 'wingman-instruction-report';
    const TIMEOUT_MS = 3_000;

    // Concurrency guard: cancel any in-flight report before starting a new one.
    if (this._instructionFilesWaiter) {
      this._instructionFilesWaiter.resolve(null);
      this._instructionFilesWaiter = undefined;
    }

    // Assign a nonce so a stale bridge callback from a superseded call is ignored.
    const nonce = ++this._instructionFilesNonce;

    if (!this._transport?.isRunning) {
      this._onInstructionFiles.fire(null);
      this._provider?.postInstructionFiles(null);
      return;
    }

    // Check whether our command is present using the cached raw command list
    // populated by the most recent getCommands() call. This avoids a second
    // RPC round-trip and ensures we see the same response as getCommands().
    // Fall back to a live RPC call only when the cache is empty (e.g. report
    // fires before getCommands() has completed on a fresh session).
    let commandPresent = this._rawCommandNames.has(COMMAND);

    if (!commandPresent && this._rawCommandNames.size === 0) {
      // Cache not yet populated — fetch once.
      try {
        const response = await this.sendCommand({ type: 'get_commands' });
        if (response.success) {
          const data = response.data as { commands?: unknown[] } | null;
          const raw = Array.isArray(data?.commands) ? data!.commands : [];
          commandPresent = raw.some(
            (c) => {
              if (!c || typeof c !== 'object') return false;
              const name = String((c as Record<string, unknown>)['name'] ?? '');
              return name.replace(/^\//, '') === COMMAND;
            },
          );
        }
      } catch {
        // Best-effort — treat as absent.
      }
    }

    // Guard: if superseded while awaiting get_commands fallback, bail out.
    if (nonce !== this._instructionFilesNonce) return;

    if (!commandPresent) {
      this._outputChannel.appendLine(
        `[AgentController] ${COMMAND} not found in get_commands — no instruction-file info available (extension not loaded or pi too old)`,
      );
      this._onInstructionFiles.fire(null);
      this._provider?.postInstructionFiles(null);
      return;
    }

    // Set up the promise that will be resolved by the bridge callback.
    const infoPromise = new Promise<InstructionFilesInfo | null>((resolve) => {
      this._instructionFilesWaiter = { resolve, nonce };
    });

    // Send the command silently (it is a /prompt, not an LLM turn).
    try {
      await this.sendCommand({ type: 'prompt', message: `/${COMMAND}` });
    } catch (err) {
      this._outputChannel.appendLine(
        `[AgentController] _reportInstructionFiles: sendCommand error: ${String(err)}`,
      );
      const w = this._instructionFilesWaiter as InstructionFilesWaiter | undefined;
      if (w?.nonce === nonce) {
        w.resolve(null);
        this._instructionFilesWaiter = undefined;
      }
    }

    // Guard: if superseded while awaiting sendCommand, bail out.
    if (nonce !== this._instructionFilesNonce) return;

    // Race the bridge callback against a defensive timeout.
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<null>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(null), TIMEOUT_MS);
    });
    const info = await Promise.race([infoPromise, timeoutPromise]);

    // Clear the timeout if the bridge callback won the race.
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);

    // Guard: if superseded while awaiting the race, bail out.
    if (nonce !== this._instructionFilesNonce) return;

    // Clean up any still-pending waiter (timeout path).
    const w2 = this._instructionFilesWaiter as InstructionFilesWaiter | undefined;
    if (w2?.nonce === nonce) {
      this._instructionFilesWaiter = undefined;
      w2.resolve(null); // resolve so the promise doesn't dangle
      this._outputChannel.appendLine(
        `[AgentController] _reportInstructionFiles: timed out after ${TIMEOUT_MS}ms — falling back to null`,
      );
    }

    this._onInstructionFiles.fire(info);
    this._provider?.postInstructionFiles(info);
  }

  /** Reset ALL session-generation footer state in one place. Called by
   *  `onNewSession` (new/forked/cloned session) and `_doStart` (every
   *  transport (re)start), so neither generation can inherit the
   *  previous one's chat-footer state:
   *  - `_pendingRuns`: unsettled runs belonged to the dead generation —
   *    their agent_settled events must not post there.
   *  - `_lastSettledStats`: the diff baseline must die with the
   *    session. A non-resume restart (pi crash, fresh session) that
   *    kept it would diff the NEW session against the OLD one's
   *    cumulative snapshot, producing a bogus (or clamped-to-null)
   *    first footer; on resume, a leftover baseline would also block
   *    `_seedBaseline` from ever writing the pre-disconnect state.
   *  - Bump the settled-fetch seq AND the turn id AND the session
   *    generation, so any in-flight `_fetchSettledStats()` from the
   *    previous turn resolves into the seq-guard's stale branch AND
   *    (defence-in-depth) the turn-id check rejects the post, and so
   *    stale fetches from the old generation can no longer raise the
   *    baseline-reset recovery flag on the new one.
   *  - Drop the provider's replay-cache snapshot so a webview reload
   *    mid-session (replaying on `ready`) does not resurrect the
   *    previous turn's footer. */
  private _resetSessionGenerationState(): void {
    this._pendingRuns = [];
    this._lastSettledStats = null;
    this._pendingBaselineReset = null;
    this._seedBaselinePromise = undefined;
    this._settledFetchSeq++;
    this._currentTurnId++;
    this._sessionGen++;
    // Start the new generation with a fresh chain: a tail queued on the
    // old one may hang forever (RPC lost to a pi respawn) and would
    // otherwise silently swallow every future footer. The orphaned tail,
    // if it ever resolves, is voided by its genAtSettle check.
    this._settledFooterChain = Promise.resolve();
    this._provider?.clearSessionStatsSettled();
  }

  /**
   * Called after new_session / fork / clone to reset per-session state and
   * refresh the command list and status bar.
   *
   * `clearTranscript` wipes the webview's rendered conversation — only correct
   * for `new_session` (a fresh, empty session). fork / clone branch the
   * existing history, so their transcript stays valid and must not be cleared.
   */
  public onNewSession(opts?: { clearTranscript?: boolean }): void {
    // A new/forked/cloned session can never legitimately be "mid-turn" — any
    // busy state carried over from the previous session's abandoned turn
    // (e.g. one that never reached a clean agent_end) is now stale and would
    // otherwise permanently block prompts in the new session.
    this._setStreaming(false);
    this._lastSessionStats = null;
    // Reset the elapsed-time origin so the footer card for the previous
    // session doesn't bleed into the new one's stats snapshot. The next
    // `_doStart` will re-stamp it once the new transport is up.
    this._sessionStartedAt = undefined;
    // One shared reset for ALL session-generation footer state — see
    // `_resetSessionGenerationState` for why each piece must go.
    this._resetSessionGenerationState();
    this._commands = [];
    this._provider?.postCommandsList([]);
    // Signal a stats reset to the status bar via the provider callback.
    this._provider?.postSessionStats(null);
    if (opts?.clearTranscript) {
      this._provider?.postSessionReset();
    }
    // Notify views (e.g. the sessions tree) that the session set changed.
    this._onSessionsChanged.fire();
    // Refresh commands for the new session (non-blocking).
    void this.getCommands();
    // Report instruction files for the new session (non-blocking).
    void this._reportInstructionFiles();
  }

  /**
   * Start the transport using the resolved pi status.
   * Concurrent calls share the same in-flight promise — only one pi process
   * is ever spawned at a time.
   */
  public start(piStatus: PiStatus): Promise<void> {
    this._piStatus = piStatus;

    if (this._disposed) return Promise.resolve();

    if (piStatus.kind === 'not-found') {
      // Stop any previously running transport — pi is no longer available.
      this._tearDownTransport();
      return Promise.resolve();
    }

    if (this._transport?.isRunning) return Promise.resolve();

    return this._serializedStart(piStatus, { tearDownFirst: false });
  }

  /**
   * Serialized start/restart entry point.
   *
   * All concurrent calls chain onto `_restartChain` so only one spawn is ever
   * in flight at a time. `tearDownFirst: true` tears down the current transport
   * before starting (used by forceRestart / setActiveFolderPath). `false` skips
   * teardown when we are simply starting from scratch (no running transport).
   */
  private _serializedStart(
    piStatus: PiStatus & { kind: 'found' | 'version-warning' },
    opts: { tearDownFirst: boolean; resumeSessionPath?: string; quiet?: boolean },
  ): Promise<void> {
    // Each slot attaches to the current chain via .catch(() => {}) so a failure
    // in one slot does not prevent subsequent slots from running. The slot
    // itself re-throws so the direct caller still sees the error.
    const slot = this._restartChain
      .catch(() => { /* ignore predecessor failure — slot still runs */ })
      .then(async () => {
        if (this._disposed) return;
        if (opts.tearDownFirst) {
          this._tearDownTransport();
        } else if (this._transport?.isRunning) {
          return; // already running — nothing to do
        }
        // Delegate to the existing _doStart which manages the startSeq guard.
        this._starting = this._doStart(piStatus, opts.resumeSessionPath, opts.quiet).finally(() => {
          this._starting = undefined;
        });
        await this._starting;
      });

    // Advance the chain with a version that swallows errors so the next slot
    // always has a resolved predecessor to chain from.
    this._restartChain = slot.catch((err: unknown) => {
      this._outputChannel.appendLine(
        `[AgentController] serialized start error: ${String(err)}`,
      );
    });

    // Return the slot (not the chain) so the direct caller gets the raw error.
    return slot;
  }

  /**
   * Send an abort command to pi (stops the current turn).
   * Silently no-ops when the transport is not running.
   *
   * `isRunning` is defined on the `AgentTransport` interface (transport.ts) and
   * accurately reflects whether the underlying process is alive and ready to
   * accept commands. Abort during transport startup (before isRunning = true)
   * is intentionally a no-op — pi has not yet accepted any prompt to abort.
   */
  public async sendAbort(): Promise<void> {
    if (!this._transport?.isRunning) {
      this._outputChannel.appendLine('[AgentController] sendAbort: transport not running, ignoring');
      return;
    }
    try {
      await this._transport.send({ type: 'abort' });
    } catch (err) {
      this._outputChannel.appendLine(`[AgentController] sendAbort failed: ${String(err)}`);
    }
  }

  /**
   * Send a prompt string (and optional images) to pi.
   * If the transport is not yet running, attempts a late start first.
   */
  public async sendPrompt(text: string, images?: AttachedImage[]): Promise<void> {
    if (!this._transport?.isRunning) {
      if (this._piStatus && this._piStatus.kind !== 'not-found') {
        await this.start(this._piStatus);
      }
      if (!this._transport?.isRunning) {
        throw new Error('Sqowe Wingman: agent transport is not running');
      }
    }

    const rpcImages = images?.length
      ? images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType }))
      : undefined;

    if (rpcImages) {
      const chars = rpcImages.reduce((sum, im) => sum + im.data.length, 0);
      this._outputChannel.appendLine(
        `[AgentController] sendPrompt: sending ${rpcImages.length} image(s), ${chars} base64 chars ` +
        `(${rpcImages.map((im) => im.mimeType).join(', ')})`,
      );
    }

    const response = await this._transport.send({
      type: 'prompt',
      message: text,
      ...(rpcImages ? { images: rpcImages } : {}),
    });

    if (!response.success) {
      throw new Error(
        `Sqowe Wingman: prompt rejected — ${response.error ?? 'unknown error'}`,
      );
    }

    // Stamp turn identity HERE — AFTER pi accepted the prompt, not on
    // pi's `agent_start` and not before the RPC resolves. Between
    // iterations of a multi-iteration tool loop pi emits agent_end →
    // agent_start again; a prompt accepted in such a window is a REAL
    // new user turn and must restamp, letting agent_start stay a pure
    // streaming toggle. And a prompt that FAILS to send or is rejected
    // must leave zero trace: no bumped ids (which would drop an
    // in-flight settled footer from the previous turn), no phantom
    // queue entry for the next agent_settled to attribute elapsed time
    // to, no wiped replay cache.
    this._settledFetchSeq++;
    this._currentTurnId++;
    // Queue the unsettled run AFTER the bumps so the entry carries the
    // post-bump turn id: the settled fetch for THIS run passes the
    // live-id guard, while any fetch from an OLDER run fails it.
    this._pendingRuns.push({ turnId: this._currentTurnId, startedAt: Date.now() });
    this._provider?.clearSessionStatsSettled();
  }

  /**
   * Switch to a different session.
   * Calls `switch_session` RPC, then loads messages.
   * Returns true if successful, false if cancelled or failed.
   */
  public async switchSession(sessionPath: string): Promise<boolean> {
    if (!this._transport?.isRunning) {
      throw new Error('Sqowe Wingman: agent transport is not running');
    }

    try {
      const response = await this.sendCommand({
        type: 'switch_session',
        sessionPath,
      });

      if (!response.success) {
        throw new Error(
          `Sqowe Wingman: switch_session failed — ${response.error ?? 'unknown error'}`,
        );
      }

      const data = response.data as { cancelled?: boolean } | null;
      if (data?.cancelled) {
        return false; // Cancelled, not an error
      }

      // The switched-to session can never legitimately be "mid-turn" — any
      // busy state carried over from the previous session is now stale.
      this._setStreaming(false);

      // Load the messages from the new session
      await this.loadSessionMessages();
      return true;
    } catch (err) {
      this._outputChannel.appendLine(
        `[AgentController] switchSession error: ${String(err)}`,
      );
      throw err; // Re-throw for caller to handle
    }
  }

  /**
   * The completed messages of the current session.
   *
   * Null when they cannot be read — the transport is down, or the call
   * failed. An empty list is a real answer: a session that has said nothing
   * yet has no messages, and a caller that cannot tell the two apart would
   * show an empty conversation where there is one.
   */
  public async fetchSessionMessages(): Promise<unknown[] | null> {
    if (!this._transport?.isRunning) {
      this._outputChannel.appendLine('[AgentController] fetchSessionMessages: transport not running');
      return null;
    }

    try {
      const response = await this.sendCommand({ type: 'get_messages' });
      if (!response.success) {
        this._outputChannel.appendLine(
          `[AgentController] get_messages failed: ${response.error ?? 'unknown'}`,
        );
        return null;
      }

      const data = response.data as { messages?: unknown[] } | null;
      return Array.isArray(data?.messages) ? data.messages : [];
    } catch (err) {
      this._outputChannel.appendLine(
        `[AgentController] fetchSessionMessages error: ${String(err)}`,
      );
      return null;
    }
  }

  /**
   * Load messages from the current session via `get_messages` RPC.
   * Sends the messages to the webview to replace the transcript.
   * Returns true if successful, false if failed.
   */
  public async loadSessionMessages(): Promise<boolean> {
    const messages = await this.fetchSessionMessages();
    if (messages === null) {
      this._outputChannel.appendLine('[AgentController] loadSessionMessages: the transcript could not be read');
      return false;
    }

    // Send messages to webview to replace the transcript
    this._provider?.postSessionMessages(messages);

    // Refresh stats for the new session
    void this._fetchSessionStats();
    return true;
  }

  /**
   * The currently active workspace folder path (multi-root).
   * Returns undefined when no workspace is open.
   */
  public get activeFolderPath(): string | undefined {
    return this._resolveCwd();
  }

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._folderWatcher?.dispose();
    this._folderWatcher = undefined;
    this._activeFolderWatcher?.dispose();
    this._activeFolderWatcher = undefined;
    this._tearDownTransport();
    this._uiBridge.dispose();
    this._onSessionsChanged.dispose();
    this._onActiveFolderChanged.dispose();
    this._onModelState.dispose();
    this._onInstructionFiles.dispose();
    // Reject any pending instruction-files wait so it doesn't dangle.
    this._instructionFilesWaiter?.resolve(null);
    this._instructionFilesWaiter = undefined;
    this._outputChannel.dispose();
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private async _doStart(
    piStatus: PiStatus & { kind: 'found' | 'version-warning' },
    resumeSessionPath?: string,
    quiet = false,
  ): Promise<void> {
    if (this._disposed) return;

    const seq = ++this._startSeq;
    const cwd = this._resolveCwd();

    if (!cwd) {
      this._watchForWorkspaceFolder(piStatus);
      return;
    }

    this._tearDownTransport();

    // The outgoing process's Claude-memory report describes a folder state that
    // may already be out of date, and only the incoming process can replace it
    // (the report is pushed from session_start, never asked for). Clear it now so
    // a stale "Project memory" group cannot outlive the process that reported it
    // — including when the spawn below fails and no new report ever arrives.
    // Must precede the transport.onEvent() subscription further down, which is
    // what releases the incoming process's own report.
    this._provider?.postClaudeMemory(null);

    const extraArgs = buildExtraArgs({
      trustArg: this._trustArg,
      resumeSessionPath,
      bundledExtensionPaths: this._bundledExtensionPaths,
    });
    const transport = new RpcTransport(piStatus.path, cwd, extraArgs, this._extraEnv);
    transport.outputChannel = this._outputChannel;

    try {
      await transport.start();
    } catch (err) {
      transport.dispose();
      // Only surface the error if we're still the current start and not disposed.
      // `quiet` callers (reload's resume + fresh-fallback attempts) own their own
      // messaging, so the error is logged rather than shown to avoid a misleading
      // toast before the fallback outcome is known.
      if (!this._disposed && seq === this._startSeq) {
        if (quiet) {
          this._outputChannel.appendLine(
            `[AgentController] start failed (suppressed): ${String(err)}`,
          );
        } else {
          void vscode.window.showErrorMessage(
            `Sqowe Wingman: failed to start pi — ${String(err)}`,
          );
        }
      }
      return;
    }

    // If the controller was disposed or a newer start superseded us, discard
    // this transport to prevent leaking a child process.
    if (this._disposed || seq !== this._startSeq) {
      transport.dispose();
      return;
    }

    this._transport = transport;
    this._uiBridge.setTransport(transport);
    // Stamp the session start so the chat footer card can render elapsed time.
    // Cleared on `onNewSession` to avoid carrying the timer across sessions.
    this._sessionStartedAt = Date.now();
    this._setStreaming(false);
    // Transport (re)start — even if the new transport is the same session
    // resuming, the user's elapsed clock must restart from zero (downtime
    // shouldn't be billed to the next run). Also bump turn id and seq
    // so any in-flight settled fetch from the previous transport can't
    // post on the new one.
    // Same shared generation reset as `onNewSession` — crucially
    // including `_lastSettledStats = null` (see the method's doc): a
    // non-resume restart must not diff against the previous session's
    // cumulative snapshot. Resume re-seeds a fresh baseline right after.
    this._resetSessionGenerationState();
    // When resuming an existing session (extension reload, session
    // switch), pi's get_session_stats already contains cumulative
    // numbers from before the disconnect. Seed `_lastSettledStats`
    // silently so the next settled fetch diffs correctly instead of
    // rendering the entire session as one giant "turn" of N seconds.
    if (resumeSessionPath) {
      // Keep the promise: `agent_settled` serializes on it so the first
      // post-resume footer diffs against the seeded baseline instead of
      // racing the seed and diffing against null.
      this._seedBaselinePromise = this._seedBaseline();
    } else {
      this._seedBaselinePromise = undefined;
    }
    this._eventDisposable = transport.onEvent((event: RpcEvent) => {
      this._trackStreaming(event);
      // UI protocol events are handled natively — do not forward to the webview.
      if (!this._uiBridge.handleEvent(event)) {
        this._provider?.postAgentEvent(event);
      }
    });
    this._closeDisposable = transport.onClose(({ reason }) => {
      this._handleTransportClose(transport, reason);
    });

    // Tell the webview the agent is live (clears any prior "pi exited" notice).
    this._provider?.postAgentStatus({ running: true, cwd });
    // Record the cwd this transport was spawned with as a stable reference
    // for the folder-change watcher (avoids calling _resolveCwd() for comparisons).
    this._currentCwd = cwd;

    // Populate the model status bar with the freshly-started session's state.
    void this._refreshModelState();
    // Report resolved instruction files to the webview banner (non-blocking).
    void this._reportInstructionFiles();

    // Install (or replace) the persistent active-folder watcher now that the
    // transport is live. This watches for workspace-folder changes that affect
    // the running agent (e.g. the active folder being removed) and restarts pi
    // automatically. Unlike _folderWatcher, this is never disposed on a
    // successful start — it stays active for the lifetime of the controller.
    this._activeFolderWatcher?.dispose();
    this._activeFolderWatcher = vscode.workspace.onDidChangeWorkspaceFolders(
      ({ removed }) => {
        if (this._disposed) return;
        const folders = vscode.workspace.workspaceFolders;

        // Use _currentCwd (set at transport-start time) as the stable "previous"
        // reference. Calling _resolveCwd() here would mutate _activeFolderPath
        // before we've handled the removal, making the comparison unreliable.
        const previousCwd = this._currentCwd;

        // If the active folder was removed, switch to the first remaining folder.
        const activeFolderRemoved =
          !!this._activeFolderPath &&
          removed.some((f) => f.uri.fsPath === this._activeFolderPath);

        if (activeFolderRemoved) {
          const next = folders?.[0]?.uri.fsPath;
          this._activeFolderPath = next;
          if (next) {
            this._onActiveFolderChanged.fire(next);
          }
        }

        // Now compute the new effective cwd after updating _activeFolderPath.
        const newCwd = this._resolveCwd();
        const ps = this._piStatus;

        if (!newCwd) {
          // No folders left — tear down and wait for a folder to re-appear.
          this._tearDownTransport();
          this._provider?.postAgentStatus({
            running: false,
            reason: 'No workspace folder open',
          });
          if (ps) this._watchForWorkspaceFolder(ps);
        } else if (newCwd !== previousCwd && (ps?.kind === 'found' || ps?.kind === 'version-warning')) {
          // Only restart when the effective cwd actually changed; removals of
          // unrelated folders in a multi-root workspace do not require a restart.
          void this._serializedStart(
            ps as PiStatus & { kind: 'found' | 'version-warning' },
            { tearDownFirst: true },
          ).catch((err: unknown) => {
            this._outputChannel.appendLine(
              `[AgentController] active-folder change restart error: ${String(err)}`,
            );
          });
        }
      },
    );
  }

  /**
   * Set the streaming flag and publish the `sqoweWingman.agentBusy` VS Code
   * context key so menu `enablement` expressions react automatically.
   * The context key is only published after `initBusyContextKey()` has been
   * called — callers that invoke `start()` before the extension is fully
   * activated will not trigger unexpected context updates.
   */
  private _setStreaming(v: boolean): void {
    this._isStreaming = v;
    if (!this._busyKeyInitialised) return;
    void vscode.commands.executeCommand('setContext', 'sqoweWingman.agentBusy', v);
  }

  /** Tracks pi's turn lifecycle so callers can tell when a prompt would be rejected. */
  private _trackStreaming(event: RpcEvent): void {
    if (event.type === 'agent_start') {
      // agent_start is a pure streaming toggle now: the turn boundary
      // was stamped at `sendPrompt` (host-side user-prompt accept) so
      // multi-iteration tool loops (which re-fire agent_start between
      // iterations) cannot restamp or bump the turn id. Doing it here
      // instead would race with the user pressing Enter during the
      // brief agent_end window between iterations.
      this._setStreaming(true);
    } else if (event.type === 'agent_end') {
      this._setStreaming(false);
      // Refresh stats after every completed turn (non-blocking).
      void this._fetchSessionStats();
    } else if (event.type === 'turn_end') {
      // A multi-iteration turn (e.g. a long code review) emits a turn_end per
      // iteration but only one agent_end at the very end. Refresh on each turn
      // boundary so the context-usage status bar climbs live during the turn
      // instead of sitting stale until the whole turn completes. Best-effort and
      // sequence-guarded inside _fetchSessionStats, so extra in-flight fetches
      // are harmless.
      void this._fetchSessionStats();
    } else if (event.type === 'compaction_end') {
      // Compaction leaves contextUsage.tokens/percent as null until the next
      // post-compaction assistant response. Re-fetch stats immediately so the
      // status bar clears the "compacting…" placeholder as soon as possible
      // rather than waiting for the next agent_end.
      void this._fetchSessionStats();
    } else if (event.type === 'agent_settled') {
      // Pi has committed to no further automatic work (no queued retries,
      // compaction recovery, steering, or follow-up). Multi-iteration tool
      // loops have multiple `agent_end`s between iterations, so the chat
      // footer card waits for `agent_settled` so the user only sees one
      // terminal line per true session-level run.
      //
      // Bind the footer to the run that actually finished: dequeue the
      // OLDEST unsettled prompt (pi settles runs in prompt order). All run
      // identity — elapsed origin and the fetch's turn guard — comes from
      // this entry, never from live fields, so a prompt accepted in the
      // agent_end → agent_settled window can neither steal this footer's
      // origin nor have its own origin wiped by it.
      // Unmatched settle (empty queue — e.g. a stale event delivered
      // after a session/transport reset and before any new prompt):
      // never invent a footer for it, and never let it sit on the chain
      // — it would otherwise await and dequeue a LATER prompt's queue
      // entry, stealing that turn's origin and leaving its real settle
      // nothing to bind to.
      const run = this._pendingRuns.shift();
      if (!run) return;
      // Capture identity SYNCHRONOUSLY at the dequeue instant: the
      // frozen elapsed excludes the get_session_stats RPC latency, and
      // the generation snapshot decides below whether this tail may run
      // at all (a reset while the tail sits queued must void it).
      const elapsedMs = Math.max(0, Date.now() - run.startedAt);
      const genAtSettle = this._sessionGen;
      // Serialize the tail behind any previous turn's still-running tail
      // (see `_settledFooterChain` for why order matters here).
      this._settledFooterChain = this._settledFooterChain
        .then(() => this._runSettledFooter(run, elapsedMs, genAtSettle))
        .catch(() => {
          // `_runSettledFooter` handles its own errors; this guard only
          // keeps the chain alive for the next settle no matter what.
        });
    }
  }

  /** Race `p` against `_settleRpcTimeoutMs`. Resolves `null` when the
   *  timeout wins — callers treat that exactly like a failed RPC. A
   *  late resolution/rejection of the real promise is swallowed here:
   *  correctness for late data is owned by the seq/gen/turn guards, not
   *  by this race. */
  private _withSettleRpcTimeout<T>(p: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this._settleRpcTimeoutMs);
    });
    // Attach a no-op catch so a rejection AFTER the timeout won cannot
    // surface as an unhandled rejection; before the timeout, the race
    // propagates it to the caller's own try/catch.
    void p.catch(() => { /* handled by caller while the race is live */ });
    return Promise.race([p, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
  }

  /**
   * Per-turn stats fetch for the chat footer card. Shares the response
   * parser with `_fetchSessionStats` but uses an independent seq-guard so
   * the status-bar path cannot seq-guard it out. Returns the generation
   * the fetch was issued in so `_runSettledFooter` can tell whether a
   * late miss still applies to the live session.
   */
  private async _fetchSettledStats(): Promise<{
    stats: SessionStats | null;
    superseded: boolean;
    sessionGen: number;
  }> {
    if (!this._transport?.isRunning) return { stats: null, superseded: false, sessionGen: this._sessionGen };
    const seq = ++this._settledFetchSeq;
    const sessionGen = this._sessionGen;
    try {
      const response = await this._withSettleRpcTimeout(
        this.sendCommand({ type: 'get_session_stats' }),
      );
      if (!response) return { stats: null, superseded: false, sessionGen }; // RPC timed out → treated as a miss
      if (seq !== this._settledFetchSeq) return { stats: null, superseded: true, sessionGen }; // superseded only by a newer settled fetch
      if (!response.success) return { stats: null, superseded: false, sessionGen };
      const data = (typeof response.data === 'object' && response.data !== null)
        ? response.data as Record<string, unknown>
        : {};
      const stats = parseStatsPayload(
        data,
        this._sessionStartedAt,
      );
      return { stats, superseded: false, sessionGen };
    } catch {
      return { stats: null, superseded: false, sessionGen };
    }
  }

  /** Completes the chat-footer flow for one settled run: awaits an
   *  in-flight resume seed, fetches the cumulative snapshot, and posts
   *  the per-turn delta. `run` is the dequeued `_pendingRuns` entry;
   *  `genAtSettle` is the session generation captured when the settle
   *  event was handled — the tail is void if the generation moved on
   *  while it sat queued.
   *
   *  Guarding rules, in order:
   *  0. Generation gate — a queued tail from a dead generation must not
   *     run at all: no seed wait, no fetch, no flag, no post.
   *  1. Missing snapshot — a genuine RPC failure, or superseded by a
   *     newer prompt: the turn's usage window is lost either way, so
   *     raise `_pendingBaselineReset` (unless the session generation
   *     already moved on and re-baselined).
   *  2. Turn-id mismatch on a fetched snapshot — the post is stale and
   *     the snapshot may already include partial usage of the newer
   *     turn: never store it as baseline; raise the reset flag only if
   *     the recovery still applies to the live session.
   *  3. Match — diff against the baseline (or post as-is, first-turn
   *     semantics, when the reset flag is raised), store the snapshot,
   *     post the footer. */
  private async _runSettledFooter(
    run: { turnId: number; startedAt: number },
    elapsedMs: number,
    genAtSettle: number,
  ): Promise<void> {
    // Generation gate FIRST (rule 0): see the doc above.
    if (this._sessionGen !== genAtSettle) return;
    // Serialize on an in-flight resume seed: the first post-resume footer
    // must diff against the seeded pre-disconnect baseline, not null
    // (diffing against null would render the entire session as one turn).
    // Raced against the RPC timeout so a seed whose request was lost to
    // a pi respawn cannot hang the tail (and through the chain, every
    // future footer); a seed that lands late is still guarded.
    if (this._seedBaselinePromise) {
      try {
        await this._withSettleRpcTimeout(this._seedBaselinePromise);
      } catch {
        // best-effort: the seed already swallowed its own errors
      }
    }
    const myTurnId = run.turnId;
    const res = await this._fetchSettledStats();
    const sameGen = res.sessionGen === this._sessionGen;
    if (!res.stats) {
      // Superseded by another SETTLED fetch on the same turn: that newer
      // fetch carries both the newer snapshot and the shared baseline —
      // nothing to recover here. Any other miss loses this turn's
      // attribution window.
      if (sameGen && (!res.superseded || this._currentTurnId !== myTurnId)) {
        this._pendingBaselineReset = this._sessionGen;
      }
      return;
    }
    if (this._currentTurnId !== myTurnId) {
      if (sameGen) this._pendingBaselineReset = this._sessionGen;
      return;
    }
    res.stats.elapsedMs = elapsedMs;
    // After a lost attribution window, post the snapshot as-is (first-turn
    // semantics) instead of silently merging the missed turns into this
    // one; the fresh baseline restores per-turn deltas from here on.
    const baseline = this._pendingBaselineReset === this._sessionGen ? null : this._lastSettledStats;
    const deltaStats = diffSettledStats(res.stats, baseline);
    this._lastSettledStats = res.stats;
    this._pendingBaselineReset = null;
    this._provider?.postSessionStatsSettled(deltaStats);
  }

  /**
   * Silently read pi's cumulative session stats and store as the
   * `_lastSettledStats` baseline. Used on session RESUME so the first
   * `agent_settled` footer diffs against the pre-disconnect state
   * instead of displaying the entire session as a single per-turn
   * total. Best-effort: on failure the next settled fetch will diff
   * against `null` and surface the cumulative snapshot as-is (matches
   * the pre-resume behaviour we already had). The settle path
   * serializes on `_seedBaselinePromise` (see `_runSettledFooter`), so
   * it can no longer race the seed into that null-diff.
   *
   * The seed RPC can race with several real events:
   *  - the first settled fetch from the resumed run (newer than the
   *    seed, must not clobber),
   *  - a user prompt that arrives during resume (bumps turn id, the
   *    seed's snapshot is for an OLDER turn, must not write),
   *  - onNewSession clearing the baseline (if the seed wrote afterwards,
   *    the new session would diff against the old).
   * Each is guarded: capture the turn id BEFORE awaiting, refuse to
   * write if either the turn rolled over or `_lastSettledStats` was
   * already filled in by a settled fetch.
   */
  private async _seedBaseline(): Promise<void> {
    if (!this._transport?.isRunning) return;
    const turnIdAtKickoff = this._currentTurnId;
    try {
      const response = await this.sendCommand({ type: 'get_session_stats' });
      // Drop the seed if anything has happened that supersedes it:
      //  - the user has fired a new prompt (turnId rolled),
      //  - a settled fetch already stored a baseline (rare: would mean a
      //    settled fetch beat us; trust whichever is newer — at this
      //    point `_lastSettledStats` is the more accurate reading).
      //  - onNewSession cleared the baseline via the turn id bump above.
      if (!response.success) return;
      if (this._currentTurnId !== turnIdAtKickoff) return;
      if (this._lastSettledStats !== null) return;
      const data = (typeof response.data === 'object' && response.data !== null)
        ? response.data as Record<string, unknown>
        : {};
      this._lastSettledStats = parseStatsPayload(data, this._sessionStartedAt);
    } catch {
      // best-effort; no UI effect, no log
    }
  }

  /** Fetch session stats from pi and push them to the status bar + provider.
   *
   *  Returns the parsed `SessionStats` (or `null` on no-transport / RPC
   *  failure / supersede) so callers can reuse the just-fetched snapshot
   *  — `agent_settled` uses its own `_fetchSettledStats` to avoid sharing
   *  this seq-guard. */
  private async _fetchSessionStats(): Promise<SessionStats | null> {
    if (!this._transport?.isRunning) return null;
    // Sequence guard: only the latest fetch updates state.
    const seq = ++this._statsFetchSeq;
    try {
      const response = await this.sendCommand({ type: 'get_session_stats' });
      if (seq !== this._statsFetchSeq) return null; // superseded by a newer fetch
      if (!response.success) return null;
      const data = (typeof response.data === 'object' && response.data !== null)
        ? response.data as Record<string, unknown>
        : {};
      const stats = parseStatsPayload(data, this._sessionStartedAt);
      this._lastSessionStats = stats;
      this._provider?.postSessionStats(stats);
      return stats;
    } catch {
      // Stats are best-effort — swallow errors silently.
      return null;
    }
  }

  /**
   * Handles an *unexpected* transport death (pi crashed/exited). Surfaces it to
   * the webview instead of letting the UI appear to silently hang. A later
   * sendPrompt will respawn pi via the late-start path.
   */
  private _handleTransportClose(transport: AgentTransport, reason: string): void {
    // Ignore if a newer transport has already replaced this one.
    if (transport !== this._transport) return;
    this._setStreaming(false);
    // pi is gone: the questions it asked are taken back from wherever they
    // are shown — answered now, they would be answered into nothing.
    this._uiBridge.agentStopped();
    this._provider?.postAgentStatus({ running: false, reason });
    // pi is gone — the displayed model is no longer authoritative.
    this._lastModelState = null;
    this._onModelState.fire(null);
  }

  /**
   * Watch for workspace folders being added or removed.
   *
   * - Added: retry start() when a folder first appears (no-workspace → workspace).
   * - Removed: if the active folder was removed, auto-switch to the first
   *   remaining folder and restart so the user always has a live agent.
   */
  /**
   * Watch for the first workspace folder to appear when none was open at
   * activation time. Disposes itself once a folder is available and start()
   * succeeds. Active-folder removal while the transport is running is handled
   * by the persistent `_activeFolderWatcher` installed in `_doStart`.
   */
  private _watchForWorkspaceFolder(piStatus: PiStatus): void {
    if (this._folderWatcher) return; // already watching

    this._folderWatcher = vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (this._resolveCwd()) {
        this._folderWatcher?.dispose();
        this._folderWatcher = undefined;
        void this.start(piStatus);
      }
    });
  }

  /** Disposes the active transport and its subscriptions together. */
  private _tearDownTransport(): void {
    this._eventDisposable?.dispose();
    this._eventDisposable = undefined;
    this._closeDisposable?.dispose();
    this._closeDisposable = undefined;
    this._setStreaming(false);
    this._transport?.dispose();
    this._transport = undefined;
    this._currentCwd = undefined;
    this._uiBridge.setTransport(undefined);
  }

  /**
   * Resolve the cwd for the pi child process.
   *
   * Priority:
   *   1. `_activeFolderPath` if it is still among the open workspace folders.
   *   2. First workspace folder (fallback / single-root default).
   *
   * Also self-heals `_activeFolderPath` when the persisted folder is no longer
   * in the workspace (e.g. after a folder is removed).
   */
  private _resolveCwd(): string | undefined {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;

    if (this._activeFolderPath) {
      const still = folders.find((f) => f.uri.fsPath === this._activeFolderPath);
      if (still) return still.uri.fsPath;
      // The saved folder is gone — fall back and clear the stale value.
      this._activeFolderPath = undefined;
    }

    return folders[0].uri.fsPath;
  }
}
