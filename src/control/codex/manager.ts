import {
  isMember,
  MEMBER_EFFORT,
  MEMBER_EFFORTS,
  MEMBER_GPT_MODEL,
  MEMBER_MODEL,
  SCHEDULE_MODEL,
} from "../auth/policy.js";
import { AUTO_EFFORT_LEVELS, type AutoEffort } from "../tasks/effort.js";
import { JsonRpcTimeoutError } from "./jsonrpc.js";
import { readSoul } from "../soul.js";
import { EventEmitter } from "node:events";
import type { Db } from "../db.js";
import { getMeta, setMeta } from "../db.js";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import { modelServiceFailed, type CodexModel, type SandboxAccount } from "./sandboxCodex.js";
import type { DispatchTimingSink } from "./dispatchTiming.js";
import { BridgeModel, CHATGPT_PROVIDER_ID } from "../bridgeModel.js";
import { CLAUDE_CODE_PROVIDER_ID, type ClaudeCodeHarness } from "../claudeCode.js";
import { withTabPolicy, type BrowserTask, type TabServerLike } from "../browser/tabs.js";
import { DECISION_POLICY } from "../decision.js";
import { KB_POLICY } from "../kb.js";
import { HA_POLICY } from "../ha/ha.js";
import { PHONE_POLICY } from "../phone/phone.js";
import { USER_BROWSER_POLICY } from "../userBrowser/userBrowser.js";
import { MAC_SHELL_POLICY } from "../mac/macShell.js";
import { IOS_POLICY } from "../iosDevice.js";
import { ENV_POLICY } from "../envs/policy.js";
import { EXPERIENCE_POLICY } from "./experience.js";
import { SCHEDULE_POLICY } from "../scheduleTool.js";
import { TASK_KB_POLICY } from "../taskKb/gateway.js";
import { IMAGE_POLICY } from "../imageTool.js";
import { PRINTER_POLICY } from "../printer/gateway.js";
import { TTS_POLICY } from "../ttsTool.js";
import { OPS_POLICY } from "../opsTool.js";
import { DEFAULT_CONVERSATION_TITLE, TITLE_UPDATED_EVENT } from "./conversationTitle.js";
import { t } from "../i18n/index.js";
import {
  effectiveAgentSettings,
  readAgentSettings,
  validateAgentSettings,
  writeAgentSettings,
  type AgentSettings,
  type SettingsValidation,
  type ValidatableModel,
} from "../settings.js";

/**
 * Narrow view of the sandbox Codex process that the manager depends on. Keeping
 * this explicit lets tests drive the manager with a scripted double.
 */
export interface CodexSessionLike {
  readonly ready: boolean;
  readonly account: SandboxAccount | null;
  readonly lastError: string | null;
  /** The app-server outlives this control plane (appServerBridge.ts): turns running at a restart are picked up again. */
  readonly reattaches?: boolean;
  /** The last start joined the app-server still running those turns, with nothing it sent lost. */
  readonly reattached?: boolean;
  /** The app-server joined was started with other settings; it is replaced once nothing runs on it. */
  readonly stale?: boolean;
  onNotification(handler: (method: string, params: unknown) => void): void;
  onServerRequest(handler: (id: string, method: string, params: unknown) => void): void;
  onClosed(handler: (reason: string) => void): void;
  start(): Promise<void>;
  listModels(): Promise<CodexModel[]>;
  startThread(opts: {
    cwd?: string;
    model?: string;
    modelProvider?: string;
    developerInstructions?: string;
    /** The task the tab-scoped browser tools record this thread's tabs against. */
    browserTask?: BrowserTask;
  }): Promise<{ threadId: string; model: string; cwd: string; modelProvider: string | null }>;
  forkThread(
    threadId: string,
    opts: {
      model?: string;
      modelProvider?: string;
      cwd?: string;
      developerInstructions?: string;
      browserTask?: BrowserTask;
    },
  ): Promise<{ threadId: string; model: string; cwd: string; modelProvider: string | null }>;
  resumeThread(threadId: string, developerInstructions?: string, browserTask?: BrowserTask): Promise<void>;
  startTurn(params: {
    threadId: string;
    text: string;
    attachments?: Array<{ path: string; kind: "image" | "file"; name?: string }>;
    model?: string | null;
    effort?: string | null;
    cwd?: string | null;
    clientUserMessageId?: string | null;
    /** Reasoning summary mode; `none` opts out entirely. */
    summary?: "none" | "auto" | "concise" | "detailed" | null;
  }): Promise<string>;
  interrupt(threadId: string, turnId: string): Promise<void>;
  steerTurn?(params: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    attachments?: TurnAttachment[];
  }): Promise<void>;
  /** Compact a thread's context in place; resolves with the compaction turn's final status. */
  compactThread?(threadId: string): Promise<string>;
  /** Stop the app-server while nothing runs on it, so the next use reads the sandbox's tool policy anew; false while something does. */
  restartIdle?(): boolean;
  /** One throwaway, tool-free run used only for automatic conversation titles. */
  planTask?(
    prompt: string,
    developerInstructions?: string,
    model?: string,
    onTiming?: DispatchTimingSink,
  ): Promise<string | null>;
  /** A short title on a small model (a member's on their assigned one); null when it gave none. Never throws. */
  titleTask?(prompt: string, model?: string): Promise<string | null>;
  /** One knowledge-maintainer run (read-only, its own tools); Codex only. */
  maintainKb?(
    prompt: string,
    developerInstructions: string,
    opts: { member: boolean; servers: Record<string, unknown>; timeoutMs: number },
  ): Promise<{ text: string | null; error: string | null; timedOut?: boolean }>;
  answer(id: string, result: unknown): boolean;
  close(): void;
}
import { randomId } from "../auth/passwords.js";

export interface ConversationRow {
  owner_id: string;
  id: string;
  title: string;
  codex_thread_id: string | null;
  model: string | null;
  /** Codex provider the current thread runs on; null means the ChatGPT one. */
  model_provider: string | null;
  cwd: string | null;
  status: string;
  archived: number;
  created_at: number;
  updated_at: number;
}

export interface TurnAttachment {
  path: string;
  kind: "image" | "file";
  name?: string;
}

export interface TurnRow {
  id: string;
  conversation_id: string;
  status: string;
  codex_turn_id: string | null;
  input_text: string;
  attachments_json: string;
  client_message_id: string;
  cancel_requested: number;
  browser_required: number;
  /** Model frozen at submit time so queued turns never follow a later change. */
  model: string | null;
  effort: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
}

export interface AgentEvent {
  id: number;
  conversationId: string;
  turnId: string | null;
  type: string;
  payload: unknown;
  createdAt: number;
}

export interface PendingRequestRow {
  id: string;
  conversation_id: string;
  turn_id: string | null;
  codex_request_id: string;
  method: string;
  payload: unknown;
  status: string;
  created_at: number;
}

/**
 * Item lifecycle notifications that the bridge model may re-send verbatim (same
 * thread/turn/item and identical payload, ~1s apart). Only these are candidates
 * for persisted-event deduplication; deltas, turn, warning and approval events
 * keep their existing behaviour.
 */
const ITEM_LIFECYCLE_METHODS = new Set(["item/started", "item/completed"]);

/** Budget for the earlier conversation carried into a turn that switches harness. */
const PRIOR_CONTEXT_MAX_CHARS = 24_000;
/** Per exchange, so one long answer cannot use up the whole budget. */
const PRIOR_REQUEST_CHARS = 2_000;
const PRIOR_ANSWER_CHARS = 6_000;

const DELTA_METHODS = new Set([
  "item/agentMessage/delta",
  // Model-generated reasoning summaries only. Raw chain-of-thought
  // (`item/reasoning/textDelta`) is deliberately not surfaced.
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "command/exec/outputDelta",
  "process/outputDelta",
  "item/mcpToolCall/progress",
]);

const APPROVAL_TIMEOUT_MS = 15 * 60_000;
/**
 * A turn asked to stop that never reports back gives up its slot after this
 * long, as `unknown`. Only after a stop: a running turn may legitimately wait
 * much longer (for a person to sign in, say), so there is no overall timeout.
 */
const STOP_GRACE_MS = 2 * 60_000;
/**
 * A long-lived session (the voice gadget's) is compacted in the background once it
 * has been quiet this long after a turn that left its context at least this full,
 * so the next message neither waits for Codex's own compaction nor runs near the limit.
 */
const COMPACT_CONTEXT_RATIO = 0.8;
const COMPACT_IDLE_MS = 3 * 60_000;

/**
 * The model every conversation defaulted to before this deployment. Conversations
 * still carrying it were never an explicit user choice (there was no other model
 * to pick), so they are moved to the configured default exactly once.
 */
export const LEGACY_DEFAULT_MODEL = "gpt-5.5";

/** `meta` key recording that the one-time default-model migration already ran. */
export const MODEL_MIGRATION_KEY = "model_default_migration_v1";

/** Maximum length of a hand-typed conversation title; mirrored by the API and UI. */
export const CONVERSATION_TITLE_MAX_CHARS = 200;

/** Raised when a caller supplies a title the server refuses to persist verbatim. */
export class InvalidConversationTitleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidConversationTitleError";
  }
}

/**
 * Trim and validate a user-supplied conversation title. Blank and over-long
 * titles are rejected instead of being silently rewritten, so a direct manager
 * call follows exactly the same contract as `PATCH /conversations/:id`.
 */
export function normalizeConversationTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new InvalidConversationTitleError(t().agent.conversation.titleEmpty);
  if (title.length > CONVERSATION_TITLE_MAX_CHARS) {
    throw new InvalidConversationTitleError(t().agent.conversation.titleTooLong(CONVERSATION_TITLE_MAX_CHARS));
  }
  return title;
}

/**
 * Raised when a turn was already handed to Codex but its outcome can no longer be
 * determined (transport failure / process death). Such turns are never retried
 * automatically because the sandbox may already have performed side effects.
 */
export class TurnOutcomeUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnOutcomeUnknownError";
  }
}

/** Raised when a clientMessageId is reused for a materially different submission. */
export class TurnConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnConflictError";
  }
}

/**
 * Raised when a submission cannot run on the selected model at all — currently
 * an image attachment sent to the text-only bridge model. Refusing it in the
 * control plane gives the user a clear Chinese message instead of a remote
 * Codex failure halfway through the turn.
 */
export class TurnInputUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnInputUnsupportedError";
  }
}

export interface SubmitTurnInput {
  /** Internal resource plan only; legacy/HTTP turns stay conservative. */
  requiresBrowser?: boolean;
  /** Internal dispatcher snapshot; never accepted from HTTP request fields. */
  frozenSettings?: { model: string; effort: string | null };
  conversationId: string;
  text: string;
  clientMessageId: string;
  attachments?: TurnAttachment[];
  model?: string | null;
  effort?: string | null;
  cwd?: string | null;
}

export interface ActiveTurn {
  conversationId: string;
  turnId: string;
  codexTurnId: string | null;
  threadId: string | null;
}

export interface AgentStatus {
  sessionReady: boolean;
  account: { email: string | null; planType: string | null; type: string } | null;
  activeTurnId: string | null;
  activeConversationId: string | null;
  /** Every turn currently executing, one per conversation. */
  activeTurns: ActiveTurn[];
  /** Maximum number of concurrently executing main turns. */
  capacity: number;
  queuedTurns: number;
  /** Sessions being compacted in the background (compactWhenIdle). */
  compacting: number;
  lastError: string | null;
}

/**
 * Owns conversation persistence, the single sandbox execution queue, streamed
 * event log and approval lifecycle. Browser disconnects never affect execution:
 * events are written to SQLite first and streamed to whoever is connected.
 */
/**
 * Narrow view of the browser lifecycle the manager depends on.
 *
 * A managed turn protects the sandbox browser for its whole duration: the lease
 * is reserved synchronously (before any await) so no idle timer can release a
 * Chromium the turn is about to drive, and browser-dependent turns await `ready()` before execution. Internal tasks
 * with no browser resource skip recovery; adding browser work gates the steer. Keeping the
 * dependency optional lets existing tests drive the manager with no browser.
 */
export interface BrowserGateLike {
  /** Reserve a hold for one whole turn; returns the release function. */
  reserveTurn(): () => void;
  /** Resolve once the browser is awake and restored; rejects fail-closed. */
  ready(): Promise<void>;
}

export class AgentManager {
  readonly events = new EventEmitter();
  #db: Db;
  #cfg: Config;
  #log: Logger;
  #codex: CodexSessionLike;
  #bridge: BridgeModel | null;
  #claudeCode: ClaudeCodeHarness | null;
  /** Tab-scoped browser tools: parallel tasks lock tabs, never the whole browser. */
  #tabs: TabServerLike | null;

  #activeTurns = new Map<string, ActiveTurn>();
  /** The account's gateway tools changed since its Codex started (a device linked or removed). */
  #toolsChanged = false;
  #capacity: number;
  #deltaBuffers = new Map<
    string,
    { conversationId: string; turnId: string | null; itemId: string; kind: string; text: string }
  >();
  #deltaTimer: NodeJS.Timeout | null = null;
  #completionWaiters = new Map<string, () => void>();
  /** Codex turn id -> the timer that releases a stopped turn which never completes. */
  #stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #stopGraceMs: number;
  #completedTurns = new Map<string, { status: string }>();
  /** Failure reason a harness reported on `turn/completed`, keyed by its turn id. */
  #turnErrors = new Map<string, string>();
  #lastError: string | null = null;
  #approvalTimers = new Map<string, NodeJS.Timeout>();
  /** Conversation -> share of the model's context window its last turn left in use. */
  #contextUse = new Map<string, number>();
  #compactTimers = new Map<string, NodeJS.Timeout>();
  /** Conversations whose thread is being compacted; their queued turns wait. */
  #compacting = new Set<string>();
  #compactIdleMs: number;
  /**
   * Last observed model catalog. Kept so a synchronous submit can validate and
   * resolve the unified owner settings without an extra round trip to Codex.
   * Refreshed by `listModels()` (the settings page loads it) and best-effort at
   * init; an empty cache simply skips effort re-validation.
   */
  #modelCatalog: CodexModel[] = [];
  /**
   * Incremented whenever the sandbox Codex connection dies. A turn captures the
   * value before starting; if it changed, the outcome is unknown and must not be
   * waited on (the completion notification can never arrive).
   */
  #codexGeneration = 0;
  /** Optional browser lifecycle gate; absent means no browser release management. */
  #browser: BrowserGateLike | null;
  /** Starts a sandbox container stopped for idleness; absent while it is kept running. */
  #sandboxGate: (() => Promise<void>) | null = null;

  constructor(deps: {
    cfg: Config;
    db: Db;
    log: Logger;
    codex: CodexSessionLike;
    /** Optional: when present, every managed turn protects the sandbox browser. */
    browser?: BrowserGateLike | null;
    /** Optional bridge model; absent means every turn runs on ChatGPT. */
    bridge?: BridgeModel | null;
    /** Optional Claude Code harness; absent means every turn runs on Codex. */
    claudeCode?: ClaudeCodeHarness | null;
    /** Optional tab server; absent keeps the legacy single-page browser tools. */
    tabs?: TabServerLike | null;
    /** How long a stopped turn may take to report back (tests shorten it). */
    stopGraceMs?: number;
    /** How long a session stays quiet before compactWhenIdle compacts it (tests shorten it). */
    compactIdleMs?: number;
  }) {
    this.#stopGraceMs = deps.stopGraceMs ?? STOP_GRACE_MS;
    this.#compactIdleMs = deps.compactIdleMs ?? COMPACT_IDLE_MS;
    this.#cfg = deps.cfg;
    this.#db = deps.db;
    this.#log = deps.log.child("agent");
    this.#codex = deps.codex;
    this.#browser = deps.browser ?? null;
    this.#bridge = deps.bridge ?? null;
    this.#claudeCode = deps.claudeCode ?? null;
    this.#tabs = deps.tabs ?? null;
    this.#capacity = Math.max(1, deps.cfg.agent.maxConcurrentTurns);
    this.events.setMaxListeners(0);
  }

  /** `cold`: the sandbox is known to be stopped, so nothing is asked of it yet. */
  async init(opts: { cold?: boolean } = {}): Promise<void> {
    const carryOn = this.#reconcileInterrupted(Boolean(opts.cold));
    this.#migrateLegacyDefaultModel();
    this.#backfillTurnModels();
    this.#archiveDuplicateBlankConversations();
    this.#codex.onNotification((method, params) => this.#handleNotification(method, params));
    this.#codex.onServerRequest((id, method, params) => this.#handleServerRequest(id, method, params));
    this.#codex.onClosed((reason) => this.#handleCodexClosed(reason));
    if (carryOn.length) this.#carryOn(carryOn);
    // Resume queue processing if the previous process died mid-queue.
    this.#pump();
    // Prime the model catalog so a submit can re-validate a stored effort without
    // the user having to open the config page first. Best-effort: a cold sandbox
    // simply leaves the cache empty and the stored value is kept as-is.
    if (!opts.cold) void this.refreshModelCatalog();
  }

  /**
   * Anything left running/queued after a restart is marked explicitly instead of
   * being silently retried, so the user always sees what happened. A turn cut off
   * while running never told the tab server it ended: its tabs are marked finished
   * now, or they would count as a running task's forever (a stopped sandbox has
   * no tab server left to tell).
   */
  #reconcileInterrupted(cold: boolean): TurnRow[] {
    const all = this.#db
      .prepare("SELECT * FROM turns WHERE status IN ('running','queued')")
      .all() as unknown as TurnRow[];
    // A Codex turn under the bridge may still be running in the sandbox: it is picked up, not written off.
    const carryOn =
      cold || !this.#codex.reattaches
        ? []
        : all.filter((turn) => {
            if (turn.status !== "running" || !turn.codex_turn_id) return false;
            const conversation = this.getConversation(turn.conversation_id);
            return !!conversation?.codex_thread_id && conversation.model_provider !== CLAUDE_CODE_PROVIDER_ID;
          });
    const stale = all.filter((turn) => !carryOn.includes(turn));
    for (const turn of stale) {
      if (turn.status === "running") {
        // Outcome is genuinely unknown: the sandbox may have already performed
        // side effects. Never auto-retry this; make the user verify first.
        this.#db
          .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
          .run(t().agent.turn.restartedWhileRunning, Date.now(), turn.id);
        this.#appendEvent(turn.conversation_id, turn.id, "turn.reconciled", {
          turnId: turn.id,
          reason: "server_restart_while_running",
          status: "unknown",
          message: t().agent.turn.restartedWhileRunningNotice,
        });
        if (this.#tabs && !cold)
          void this.#tabs
            .finish(turn.conversation_id)
            .catch((err) => this.#log.warn("tab finish failed", { error: String(err) }));
      } else {
        this.#db
          .prepare("UPDATE turns SET status = 'interrupted', error = ?, completed_at = ? WHERE id = ?")
          .run(t().agent.turn.restartedWhileQueued, Date.now(), turn.id);
        this.#appendEvent(turn.conversation_id, turn.id, "turn.reconciled", {
          turnId: turn.id,
          reason: "server_restart_before_start",
          status: "interrupted",
          message: t().agent.turn.restartedWhileQueuedNotice,
        });
      }
    }
    const pending = this.#db
      .prepare("SELECT id, conversation_id FROM server_requests WHERE status = 'pending'")
      .all() as {
      id: string;
      conversation_id: string;
    }[];
    for (const req of pending) {
      this.#db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), req.id);
      this.#appendEvent(req.conversation_id, null, "approval.resolved", { requestId: req.id, decision: "expired" });
    }
    const going = carryOn.map((turn) => turn.conversation_id);
    this.#db
      .prepare(
        `UPDATE conversations SET status = 'idle' WHERE status = 'running' AND id NOT IN (${going.map(() => "?").join(",")})`,
      )
      .run(...going);
    if (stale.length || pending.length) {
      this.#log.warn("reconciled interrupted work after restart", { turns: stale.length, approvals: pending.length });
    }
    return carryOn;
  }

  /**
   * Turns that were running on the bridged app-server when the control plane restarted go on:
   * their slots, browser holds and completion waiters are taken again before Codex is joined,
   * so a completion it replays on joining is not missed. When the app-server did not survive,
   * or lost some of what it sent, they end `unknown` as before (their tasks carry on in a new turn).
   */
  #carryOn(turns: TurnRow[]): void {
    const generation = this.#codexGeneration;
    const runs = turns.map((turn) => {
      const conversation = this.getConversation(turn.conversation_id)!;
      const ctx: ActiveTurn = {
        conversationId: turn.conversation_id,
        turnId: turn.id,
        codexTurnId: turn.codex_turn_id,
        threadId: conversation.codex_thread_id,
      };
      this.#activeTurns.set(turn.conversation_id, ctx);
      return { turn, conversation, status: this.#waitForTurn(turn.codex_turn_id!, generation) };
    });
    const joined = (async () => {
      await this.ensureSandbox();
      await this.#codex.start();
      return this.#codex.reattached === true;
    })().catch((err) => {
      this.#log.warn("could not join the running sandbox codex", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    });
    void joined.then((ok) => {
      this.#log.info(
        ok ? "picked up turns still running in the sandbox" : "turns running before the restart were lost",
        { turns: turns.length },
      );
      if (ok) return;
      for (const { turn } of runs) {
        const waiter = this.#completionWaiters.get(turn.codex_turn_id!);
        if (!waiter) continue;
        this.#completionWaiters.delete(turn.codex_turn_id!);
        this.#completedTurns.set(turn.codex_turn_id!, { status: "unknown" });
        this.#turnErrors.set(turn.codex_turn_id!, t().agent.turn.restartedWhileRunning);
        waiter();
      }
    });
    for (const { turn, conversation, status } of runs) {
      let releaseBrowser: () => void;
      try {
        releaseBrowser = this.#browser ? this.#browser.reserveTurn() : () => {};
      } catch {
        releaseBrowser = () => {};
      }
      this.#track(turn, this.#settleTurn(turn, conversation.id, turn.codex_turn_id!, status), releaseBrowser);
    }
  }

  /**
   * One-time correction of the previous default model.
   *
   * Runs before any turn can be submitted and is recorded in `meta`, so it never
   * runs twice: a model the user picks deliberately from now on (including
   * `gpt-5.5`) is respected forever. Only the `model` column changes — history,
   * threads and events are untouched.
   */
  #migrateLegacyDefaultModel(): void {
    if (getMeta(this.#db, MODEL_MIGRATION_KEY)) return;
    const target = this.#cfg.agent.defaultModel;
    const res = this.#db
      .prepare("UPDATE conversations SET model = ? WHERE model = ?")
      .run(target, LEGACY_DEFAULT_MODEL);
    setMeta(
      this.#db,
      MODEL_MIGRATION_KEY,
      JSON.stringify({ from: LEGACY_DEFAULT_MODEL, to: target, changed: Number(res.changes), at: Date.now() }),
    );
    if (res.changes) {
      this.#log.info("migrated conversations off the legacy default model", {
        from: LEGACY_DEFAULT_MODEL,
        to: target,
        conversations: Number(res.changes),
      });
    }
  }

  /**
   * Backfill the frozen `turns.model` for rows created before that column
   * existed. The authoritative source is the `turn.queued` event snapshot, which
   * already carried the model the turn was accepted with. Only turns whose
   * queued event is missing fall back to the conversation's current model, and
   * the backfill is idempotent (it only touches rows still holding NULL).
   */
  #backfillTurnModels(): void {
    const rows = this.#db
      .prepare("SELECT id, conversation_id FROM turns WHERE model IS NULL")
      .all() as unknown as Array<{ id: string; conversation_id: string }>;
    if (!rows.length) return;
    const eventStmt = this.#db.prepare(
      "SELECT payload FROM events WHERE conversation_id = ? AND turn_id = ? AND type = 'turn.queued' ORDER BY id ASC LIMIT 1",
    );
    const convStmt = this.#db.prepare("SELECT model FROM conversations WHERE id = ?");
    const update = this.#db.prepare("UPDATE turns SET model = ? WHERE id = ? AND model IS NULL");
    let changed = 0;
    for (const row of rows) {
      let model: string | null = null;
      const event = eventStmt.get(row.conversation_id, row.id) as { payload: string } | undefined;
      if (event) {
        try {
          const parsed = JSON.parse(event.payload) as { model?: unknown };
          if (typeof parsed.model === "string" && parsed.model) model = parsed.model;
        } catch {
          /* corrupt payload: fall through to the conversation model */
        }
      }
      if (!model) {
        const conv = convStmt.get(row.conversation_id) as { model: string | null } | undefined;
        model = conv?.model ?? null;
      }
      if (model) changed += Number(update.run(model, row.id).changes);
    }
    if (changed) this.#log.info("backfilled frozen turn models", { turns: changed });
  }

  /**
   * Idempotent housekeeping: at most one active, zero-turn conversation may keep
   * the default "新会话" title. Older duplicates are archived (recoverable), never
   * deleted. A conversation with any message is never touched, and the newest
   * blank default (by created_at, then id) always survives.
   */
  #archiveDuplicateBlankConversations(): void {
    const rows = this.#db
      .prepare(
        `SELECT c.id FROM conversations c
         WHERE c.archived = 0 AND c.title = ?
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id)
         ORDER BY c.created_at DESC, c.id DESC`,
      )
      .all(DEFAULT_CONVERSATION_TITLE) as Array<{ id: string }>;
    if (rows.length <= 1) return;
    const duplicates = rows.slice(1).map((r) => r.id);
    const now = Date.now();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.#db.prepare(
        "UPDATE conversations SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0",
      );
      for (const id of duplicates) stmt.run(now, id);
      this.#db.exec("COMMIT");
    } catch (err) {
      this.#db.exec("ROLLBACK");
      throw err;
    }
    this.#log.info("archived duplicate blank default conversations", {
      kept: rows[0]?.id ?? null,
      archived: duplicates.length,
    });
  }

  // ---------------------------------------------------------------- events

  #appendEvent(conversationId: string, turnId: string | null, type: string, payload: unknown): AgentEvent {
    // AGENTS.md rule 7: buffered output goes in first, so no event lands ahead of text produced before it.
    if (type !== "stream.delta") this.#flushDeltas();
    const now = Date.now();
    const res = this.#db
      .prepare("INSERT INTO events (conversation_id, turn_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(conversationId, turnId, type, JSON.stringify(payload ?? null), now);
    const event: AgentEvent = {
      id: Number(res.lastInsertRowid),
      conversationId,
      turnId,
      type,
      payload: payload ?? null,
      createdAt: now,
    };
    this.events.emit("event", event);
    return event;
  }

  listEvents(conversationId: string, sinceId = 0, limit = 2000, beforeId = Number.MAX_SAFE_INTEGER): AgentEvent[] {
    const rows = this.#db
      .prepare(
        "SELECT id, conversation_id, turn_id, type, payload, created_at FROM events WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id ASC LIMIT ?",
      )
      .all(conversationId, sinceId, beforeId, limit) as Array<{
      id: number;
      conversation_id: string;
      turn_id: string | null;
      type: string;
      payload: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      turnId: r.turn_id,
      type: r.type,
      payload: JSON.parse(r.payload) as unknown,
      createdAt: r.created_at,
    }));
  }

  /**
   * The latest events before `beforeId`, newest last: about `limit` of them,
   * widened back to the start of the oldest turn they touch so a page never
   * begins in the middle of a turn. `more` says whether earlier events exist.
   */
  listEventsTail(
    conversationId: string,
    beforeId = Number.MAX_SAFE_INTEGER,
    limit = 200,
  ): { events: AgentEvent[]; more: boolean } {
    const oldest = this.#db
      .prepare(
        "SELECT id, turn_id FROM (SELECT id, turn_id FROM events WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC LIMIT 1",
      )
      .get(conversationId, beforeId, limit) as { id: number; turn_id: string | null } | undefined;
    if (!oldest) return { events: [], more: false };
    const turnStart = oldest.turn_id
      ? (
          this.#db
            .prepare("SELECT MIN(id) AS id FROM events WHERE conversation_id = ? AND turn_id = ?")
            .get(conversationId, oldest.turn_id) as { id: number }
        ).id
      : oldest.id;
    const start = Math.min(turnStart, oldest.id);
    const events = this.listEvents(conversationId, start - 1, -1, beforeId);
    const more = Boolean(
      this.#db.prepare("SELECT 1 FROM events WHERE conversation_id = ? AND id < ? LIMIT 1").get(conversationId, start),
    );
    return { events, more };
  }

  // --------------------------------------------------------- conversations

  /**
   * List conversations for the sidebar.
   *
   * The single active blank default ("新会话" with zero turns) is pinned first
   * so the “start a new chat” slot is always in a predictable place, regardless
   * of when it was created. Archived blank defaults are never pinned.
   *
   * Every other row is ordered by the most recent actual message activity — the
   * newest of each turn's user input (`created_at`) or completed agent reply
   * (`completed_at`) — not by `conversations.updated_at`, which rename, archive,
   * restore and status changes also touch. A conversation with no turns falls
   * back to its creation time, and ties are broken by creation time and id so the
   * order is stable. `turnCount` is still returned unchanged.
   */
  listConversations(includeArchived = false): Array<ConversationRow & { turnCount: number }> {
    const rows = this.#db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM turns t WHERE t.conversation_id = c.id) AS turnCount
         FROM conversations c
         WHERE (? OR c.archived = 0) AND NOT EXISTS (SELECT 1 FROM tasks j WHERE j.conversation_id = c.id)
         ORDER BY
           CASE
             WHEN c.archived = 0 AND c.title = ?
               AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id)
             THEN 0 ELSE 1
           END ASC,
           COALESCE(
             (SELECT MAX(COALESCE(t.completed_at, t.created_at)) FROM turns t WHERE t.conversation_id = c.id),
             c.created_at
           ) DESC,
           c.created_at DESC,
           c.id DESC`,
      )
      .all(includeArchived ? 1 : 0, DEFAULT_CONVERSATION_TITLE) as unknown as Array<
      ConversationRow & { turnCount: number }
    >;
    return rows;
  }

  /** The account whose conversation an approval request belongs to; null for an unknown request. */
  requestOwner(requestId: string): string | null {
    const row = this.#db
      .prepare("SELECT c.owner_id FROM server_requests r JOIN conversations c ON c.id=r.conversation_id WHERE r.id=?")
      .get(requestId) as { owner_id: string } | undefined;
    return row?.owner_id ?? null;
  }

  /**
   * The phone, browser and Mac tool calls a conversation started, newest first, read lazily:
   * the caller usually stops at the first one.
   */
  *deviceToolCalls(conversationId: string): Generator<{ server?: string; tool?: string }> {
    const rows = this.#db
      .prepare(
        `SELECT payload FROM events WHERE conversation_id=? AND type='item/started' AND (payload LIKE '%"server":"pa_phone"%' OR payload LIKE '%"server":"pa_tabs"%' OR payload LIKE '%"server":"pa_mac_native"%') ORDER BY id DESC`,
      )
      .iterate(conversationId) as Iterable<{ payload: string }>;
    for (const { payload } of rows) {
      yield (JSON.parse(payload) as { item?: { server?: string; tool?: string } }).item ?? {};
    }
  }

  getConversation(id: string): ConversationRow | null {
    return (
      (this.#db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | undefined) ?? null
    );
  }

  createConversation(
    opts: { ownerId?: string; title?: string; model?: string | null; cwd?: string | null } = {},
  ): ConversationRow {
    const now = Date.now();
    const id = randomId("conv");
    const requested = (opts.title ?? "").trim();
    const title = requested || DEFAULT_CONVERSATION_TITLE;
    this.#db
      .prepare(
        "INSERT INTO conversations (id, owner_id, title, model, cwd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)",
      )
      .run(
        id,
        opts.ownerId ?? "owner_1",
        title,
        opts.model ?? null,
        opts.cwd ?? this.#cfg.sandbox.containerWorkspaceDir,
        now,
        now,
      );
    this.#appendEvent(id, null, "conversation.created", { title });
    return this.getConversation(id)!;
  }

  /**
   * Rename a conversation by hand and mark the title as manual so the automatic
   * titler never overwrites it. Returns `conflict` (instead of renaming) when the
   * rename would create a second active, zero-turn default "新会话" — the active
   * list must never hold two indistinguishable empty conversations; the caller
   * maps that to a 409.
   */
  renameConversation(id: string, title: string): { renamed: boolean; conflict: boolean } {
    const now = Date.now();
    const nextTitle = normalizeConversationTitle(title);
    const existing = this.getConversation(id);
    if (!existing) return { renamed: false, conflict: false };
    // Only an active blank default competes for the single default slot; an
    // archived blank stays recoverable and is guarded on restore instead.
    if (existing.archived === 0 && nextTitle === DEFAULT_CONVERSATION_TITLE) {
      const turns = this.#db.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id = ?").get(id) as {
        n: number;
      };
      if (turns.n === 0) {
        const other = this.#db
          .prepare(
            `SELECT c.id FROM conversations c
             WHERE c.archived = 0 AND c.id != ? AND c.title = ?
               AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id)
             LIMIT 1`,
          )
          .get(id, DEFAULT_CONVERSATION_TITLE) as { id: string } | undefined;
        if (other) return { renamed: false, conflict: true };
      }
    }
    const changed =
      this.#db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(nextTitle, now, id)
        .changes > 0;
    if (changed) this.#appendEvent(id, null, TITLE_UPDATED_EVENT, { title: nextTitle });
    return { renamed: changed, conflict: false };
  }

  archiveConversation(id: string, archived = true): boolean {
    const res = this.#db
      .prepare("UPDATE conversations SET archived = ?, updated_at = ? WHERE id = ?")
      .run(archived ? 1 : 0, Date.now(), id);
    return res.changes > 0;
  }

  /**
   * Restore an archived conversation. A blank default "新会话" (zero turns) may
   * only be restored when no other active blank default exists, so the active
   * list never contains two indistinguishable empty conversations; the caller
   * maps `conflict` to a 409.
   */
  restoreConversation(id: string): { restored: boolean; conflict: boolean } {
    const conversation = this.getConversation(id);
    if (!conversation) return { restored: false, conflict: false };
    if (conversation.archived && conversation.title === DEFAULT_CONVERSATION_TITLE) {
      const turns = this.#db.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id = ?").get(id) as {
        n: number;
      };
      if (turns.n === 0) {
        const other = this.#db
          .prepare(
            `SELECT c.id FROM conversations c
             WHERE c.archived = 0 AND c.id != ? AND c.title = ?
               AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id)
             LIMIT 1`,
          )
          .get(id, DEFAULT_CONVERSATION_TITLE) as { id: string } | undefined;
        if (other) return { restored: false, conflict: true };
      }
    }
    return { restored: this.archiveConversation(id, false), conflict: false };
  }

  /**
   * API-facing create: an empty title reuses the existing active, zero-turn
   * default "新会话" instead of piling up blanks (the optional-archive on start
   * becomes idempotent). An explicit title always creates a new conversation, so
   * `createConversation` keeps its original one-insert semantics.
   */
  getOrCreateConversation(opts: { title?: string; model?: string | null; cwd?: string | null } = {}): {
    conversation: ConversationRow;
    reused: boolean;
  } {
    const requested = (opts.title ?? "").trim();
    if (!requested) {
      const existing = this.#db
        .prepare(
          `SELECT c.* FROM conversations c
           WHERE c.archived = 0 AND c.title = ?
             AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = c.id)
           ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
        )
        .get(DEFAULT_CONVERSATION_TITLE) as ConversationRow | undefined;
      if (existing) return { conversation: existing, reused: true };
    }
    return { conversation: this.createConversation(opts), reused: false };
  }

  listTurns(conversationId: string): TurnRow[] {
    return this.#db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId) as unknown as TurnRow[];
  }

  // ---------------------------------------------------------------- turns

  /**
   * Owner-level unified settings (model + reasoning effort) applied to every
   * later message regardless of which conversation or device sent it.
   */
  agentSettings(): AgentSettings {
    return readAgentSettings(this.#db);
  }

  /**
   * Persist the unified settings after validating them against the model catalog
   * the caller supplied (the settings page reads `/api/models` first). Storing an
   * unvalidated value is refused so a later turn can never fail on it.
   */
  saveAgentSettings(input: { model?: unknown; effort?: unknown }, models: ValidatableModel[]): SettingsValidation {
    const result = validateAgentSettings(input, models);
    if (!result.ok) return result;
    writeAgentSettings(this.#db, result.settings);
    return result;
  }

  /**
   * Resolve the model and effort a freshly submitted turn should freeze.
   *
   * The unified owner settings are authoritative for every later message: when
   * they are unset the configured default model applies, never the conversation's
   * own stale model. A per-turn override is only honoured for internal callers
   * (the HTTP route never forwards client model/effort), so the config page is the
   * single source of truth the UI exposes.
   */
  memberSettings(): { model: string; effort: string } {
    const model = this.#cfg.memberModel ?? MEMBER_MODEL;
    if (!this.#memberRuns(model)) throw new Error(t().agent.turn.serviceUnavailable);
    return { model, effort: this.#cfg.memberEffort ?? MEMBER_EFFORT };
  }

  /**
   * Fail closed: an unavailable member model never falls back to the ChatGPT account,
   * and a GPT member runs only while the control plane has its own ChatGPT login.
   */
  #memberRuns(model: string): boolean {
    return (
      !!this.#claudeCode?.owns(model) ||
      ((this.#bridge?.providerForModel(model) ?? "openai") !== "openai" && this.#cfg.hostCodex.enabled)
    );
  }

  /** A member's turn: a scheduled run keeps Terra at the effort chosen for it; anything else runs as assigned. */
  #memberTurnSettings(frozen: { model?: string | null; effort?: string | null } | undefined): {
    model: string;
    effort: string;
  } {
    if (frozen?.model === SCHEDULE_MODEL && this.#memberRuns(SCHEDULE_MODEL)) {
      return {
        model: SCHEDULE_MODEL,
        effort: frozen.effort && MEMBER_EFFORTS.includes(frozen.effort) ? frozen.effort : MEMBER_EFFORT,
      };
    }
    return { ...this.memberSettings(), effort: this.#memberEffort(frozen?.effort) };
  }

  /**
   * What a scheduled run of this account runs on: GPT-6.1 Terra at Auto (`auto`: the levels Jev
   * may pick and what runs when it cannot) whenever the account can run it, whatever effort the
   * account is otherwise on. A Claude member, or a catalog without Terra, runs as its other tasks.
   */
  scheduleSettings(
    ownerId: string,
    input: SubmitTurnInput,
  ): { model: string; effort: string | null; auto: AutoEffort | null } {
    if (isMember(this.#db, ownerId)) {
      if (!this.#memberRuns(SCHEDULE_MODEL)) return { ...this.memberSettings(), auto: null };
      return {
        model: SCHEDULE_MODEL,
        effort: MEMBER_EFFORT,
        auto: { levels: AUTO_EFFORT_LEVELS.filter((level) => MEMBER_EFFORTS.includes(level)), fallback: MEMBER_EFFORT },
      };
    }
    const catalog = this.#modelCatalog.find((m) => m.id === SCHEDULE_MODEL);
    if (!catalog) return { ...this.resolveSubmitSettings(input), auto: null };
    const levels = AUTO_EFFORT_LEVELS.filter((level) => catalog.supportedReasoningEfforts.includes(level));
    return { model: SCHEDULE_MODEL, effort: null, auto: levels.length >= 2 ? { levels, fallback: null } : null };
  }

  /**
   * An account whose effort is on Auto: the levels Jev may pick for a task on `model`, and the
   * effort that runs when it cannot decide. Null when the effort is a fixed level (an owner's chosen
   * one, a member's assigned one) or the model's levels are not known.
   * The owner's Auto is a stored effort of null and falls back to the model's own default; a member
   * with no assigned level (`member_effort:<id>` absent or `auto`) is on Auto and falls back to high.
   */
  autoEffort(ownerId: string, model: string | null): AutoEffort | null {
    if (isMember(this.#db, ownerId)) {
      return this.#cfg.memberEffort === undefined
        ? { levels: AUTO_EFFORT_LEVELS.filter((level) => MEMBER_EFFORTS.includes(level)), fallback: MEMBER_EFFORT }
        : null;
    }
    if (effectiveAgentSettings(this.agentSettings(), this.#modelCatalog, this.#cfg.agent.defaultModel).effort)
      return null;
    const catalog = this.#modelCatalog.find((m) => m.id === (model ?? this.#cfg.agent.defaultModel));
    const levels = AUTO_EFFORT_LEVELS.filter((level) => catalog?.supportedReasoningEfforts.includes(level));
    return levels.length >= 2 ? { levels, fallback: null } : null;
  }

  /** A member on Auto runs the effort Jev chose for the task (frozen on it), within the member levels. */
  #memberEffort(frozen: string | null | undefined): string {
    return this.#cfg.memberEffort === undefined && frozen && MEMBER_EFFORTS.includes(frozen)
      ? frozen
      : (this.#cfg.memberEffort ?? MEMBER_EFFORT);
  }

  resolveSubmitSettings(input: SubmitTurnInput): { model: string; effort: string | null } {
    const conversation = this.getConversation(input.conversationId);
    if (conversation && isMember(this.#db, conversation.owner_id))
      return this.#memberTurnSettings(input.frozenSettings);
    if (input.frozenSettings) return input.frozenSettings;
    const stored = effectiveAgentSettings(this.agentSettings(), this.#modelCatalog, this.#cfg.agent.defaultModel);
    const model = input.model ?? stored.model ?? this.#cfg.agent.defaultModel;
    let effort = input.effort ?? stored.effort ?? null;
    if (effort) {
      const catalog = this.#modelCatalog.find((m) => m.id === model);
      // Drop an effort the target model does not support rather than letting the
      // turn fail at Codex start time. An unavailable catalog keeps the stored
      // value, which was already validated when it was saved.
      if (catalog && !catalog.supportedReasoningEfforts.includes(effort)) effort = null;
    }
    return { model, effort };
  }

  /**
   * Idempotent submit: repeating the same clientMessageId returns the existing
   * turn instead of starting a second run.
   */
  submitTurn(input: SubmitTurnInput): { turn: TurnRow; duplicate: boolean } {
    const existing = this.#db
      .prepare("SELECT * FROM turns WHERE client_message_id = ?")
      .get(input.clientMessageId) as unknown as TurnRow | undefined;
    if (existing) {
      // Same id, same request => idempotent replay. Same id, different payload =>
      // refuse, otherwise a client bug could silently drop a real message or
      // attach it to the wrong conversation.
      const sameConversation = existing.conversation_id === input.conversationId;
      const sameText = existing.input_text === input.text;
      const sameAttachments = existing.attachments_json === JSON.stringify(input.attachments ?? []);
      if (!sameConversation || !sameText || !sameAttachments) {
        throw new TurnConflictError(t().agent.turn.duplicateMessageId);
      }
      return { turn: existing, duplicate: true };
    }

    const conversation = this.getConversation(input.conversationId);
    if (!conversation) throw new Error(t().agent.conversation.missing);
    if (conversation.archived) throw new Error(t().agent.conversation.archived);

    const now = Date.now();
    const id = randomId("turn");
    const attachments = input.attachments ?? [];
    // Freeze the resolved model on the turn itself. A queued turn must keep the
    // model it was submitted with even if the owner changes the unified setting
    // (or another turn rewrites `conversations.model`) before it starts.
    const resolved = this.resolveSubmitSettings(input);
    // The bridge model is text-only. Refuse an image here, with a clear message,
    // rather than letting Codex reject the turn remotely.
    const model = resolved.model ?? this.#cfg.agent.defaultModel;
    if (attachments.some((a) => a.kind === "image") && this.#bridge?.isTextOnly(model)) {
      throw new TurnInputUnsupportedError(t().agent.turn.textOnlyModel);
    }
    try {
      this.#db
        .prepare(
          "INSERT INTO turns (id, conversation_id, client_message_id, status, input_text, attachments_json, model, effort, browser_required, created_at) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          input.conversationId,
          input.clientMessageId,
          input.text,
          JSON.stringify(attachments),
          resolved.model,
          resolved.effort,
          input.requiresBrowser === false ? 0 : 1,
          now,
        );
    } catch (err) {
      // Concurrent duplicate submission: return the winner.
      if (String(err).includes("UNIQUE")) {
        const winner = this.#db
          .prepare("SELECT * FROM turns WHERE client_message_id = ?")
          .get(input.clientMessageId) as unknown as TurnRow;
        return { turn: winner, duplicate: true };
      }
      throw err;
    }
    this.#db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, input.conversationId);
    // Persist the resolved model so the stored conversation state and the turn
    // that will run agree.
    this.#db
      .prepare("UPDATE conversations SET model = ?, cwd = COALESCE(?, cwd) WHERE id = ?")
      .run(model, input.cwd ?? null, input.conversationId);
    this.#appendEvent(input.conversationId, id, "turn.queued", {
      turnId: id,
      clientMessageId: input.clientMessageId,
      text: input.text,
      attachments,
      model,
      effort: resolved.effort,
      cwd: input.cwd ?? null,
    });
    const turn = this.#db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as unknown as TurnRow;
    this.#pump();
    return { turn, duplicate: false };
  }

  /**
   * Next queued turn whose conversation is not already executing. FIFO by
   * creation time across all conversations, but a conversation that is already
   * running is skipped so it never runs two turns at once.
   */
  #nextEligibleQueuedTurn(): TurnRow | null {
    const rows = this.#db
      .prepare("SELECT * FROM turns WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as TurnRow[];
    for (const turn of rows) {
      if (this.#activeTurns.has(turn.conversation_id) || this.#compacting.has(turn.conversation_id)) continue;
      return turn;
    }
    return null;
  }

  /**
   * Fill every free execution slot, then return. Each started turn releases its
   * slot and wakes the pump again from its own completion handler, so queued
   * work is picked up as soon as any slot frees.
   */
  #pump(): void {
    for (;;) {
      if (this.#activeTurns.size >= this.#capacity) break;
      const turn = this.#nextEligibleQueuedTurn();
      if (!turn) break;
      const ctx: ActiveTurn = {
        conversationId: turn.conversation_id,
        turnId: turn.id,
        codexTurnId: null,
        threadId: null,
      };
      // Reserve the conversation slot synchronously before any await so a later
      // pump pass (or a concurrent submit) cannot start a second turn for it.
      this.#activeTurns.set(turn.conversation_id, ctx);
      // Protect the sandbox browser for the whole turn. The reservation is
      // synchronous and taken here, before the first await, so an idle timer can
      // never release a Chromium this turn is about to use - even while the turn
      // is still starting, waiting on an approval, or being cancelled. The release
      // runs in the turn's own `finally`, so a thrown error, an interrupt or a
      // connection loss cannot leak the hold.
      let releaseBrowser: () => void;
      try {
        releaseBrowser = this.#browser ? this.#browser.reserveTurn() : () => {};
      } catch (err) {
        // A reservation that throws (e.g. the lifecycle was shut down) must not
        // strand the conversation slot: undo it synchronously and report the turn.
        const message = err instanceof Error ? err.message : String(err);
        this.#activeTurns.delete(turn.conversation_id);
        this.#failTurn(turn, message);
        this.#db
          .prepare("UPDATE conversations SET status = 'idle', updated_at = ? WHERE id = ?")
          .run(Date.now(), turn.conversation_id);
        continue;
      }
      this.#track(turn, this.#runTurn(turn, ctx), releaseBrowser);
    }
  }

  /** A turn's run to its end: its outcome recorded, then its tabs, browser hold and slot let go. */
  #track(turn: TurnRow, run: Promise<void>, releaseBrowser: () => void): void {
    void run
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.#lastError = message;
        if (err instanceof TurnOutcomeUnknownError) {
          this.#markTurnUnknown(turn, message);
        } else {
          this.#failTurn(turn, message);
        }
      })
      .finally(() => {
        // The task's tabs are marked finished (kept for a follow-up, destroyed on
        // demand) before its browser hold ends.
        const finishing = this.#tabs
          ? this.#tabs
              .finish(turn.conversation_id)
              .catch((err) => this.#log.warn("tab finish failed", { error: String(err) }))
          : Promise.resolve();
        void finishing.finally(releaseBrowser);
        this.#activeTurns.delete(turn.conversation_id);
        this.#db
          .prepare("UPDATE conversations SET status = 'idle', updated_at = ? WHERE id = ?")
          .run(Date.now(), turn.conversation_id);
        this.#restartForTools();
        this.#pump();
      });
  }

  async #runTurn(turn: TurnRow, ctx: ActiveTurn): Promise<void> {
    const conversation = this.getConversation(turn.conversation_id);
    if (!conversation) throw new Error(t().agent.conversation.missing);
    // Validate at claim time too, in case it was interrupted concurrently.
    const claimed = this.#db
      .prepare("UPDATE turns SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(Date.now(), turn.id);
    if (claimed.changes !== 1) return;

    this.#db
      .prepare("UPDATE conversations SET status = 'running', updated_at = ? WHERE id = ?")
      .run(Date.now(), conversation.id);
    this.#appendEvent(conversation.id, turn.id, "turn.started", { turnId: turn.id });
    // A container stopped for idleness starts again before anything uses it.
    await this.ensureSandbox();

    // The turn holds a browser lease already (reserved synchronously in #pump).
    // Only tasks whose frozen resource plan needs a browser wait for it.
    // Chat/file-only tasks must not depend on browser recovery. Legacy turns
    // retain the conservative default. Wait for a usable browser before executing: if Chromium was released for
    // idleness, this rebuilds it from the snapshot first.
    //
    // A ready() failure must NOT be papered over by starting the Codex turn: the
    // sandbox's own MCP/CLI browser tools reach Chromium directly and bypass this
    // proxy, so a turn that ran anyway could drive a browser we never confirmed.
    // The honest outcome is a failed turn with a fixed, secret-free message; the
    // slot and lease are released by #pump's `finally`.
    if (this.#browser && turn.browser_required !== 0) {
      try {
        await this.#browser.ready();
        await this.#tabs?.ensure();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.#log.warn("browser unavailable at turn start", { error: message, turnId: turn.id });
        this.#appendEvent(conversation.id, turn.id, "turn.browser_unavailable", { turnId: turn.id, message });
        throw new Error(message);
      }
    }

    // Honour a stop that arrived while the browser was being rebuilt *before*
    // dispatching: starting a side-effecting Codex turn only to interrupt it
    // immediately is exactly the sequence the review flagged.
    if (this.#turnCancelled(turn.id)) {
      this.#db
        .prepare("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?")
        .run(Date.now(), turn.id);
      this.#appendEvent(conversation.id, turn.id, "turn.finished", { turnId: turn.id, status: "interrupted" });
      return;
    }

    // Prefer the model frozen on the turn at submit time. A turn queued before
    // the owner changed the unified setting (or before another turn rewrote
    // `conversations.model`) must still run the model it was accepted with.
    // Legacy rows without a frozen model fall back to the conversation, then the
    // configured default (never Codex's own gpt-6-astra default).
    const policy = isMember(this.#db, conversation.owner_id) ? this.#memberTurnSettings(turn) : null;
    const model = policy?.model ?? turn.model ?? conversation.model ?? this.#cfg.agent.defaultModel;
    if (policy) turn.effort = policy.effort;
    const { desiredProvider, currentProvider, startsFresh } = this.#threadPlan(conversation, model, turn.id);
    let inputText = startsFresh ? this.#withPriorContext(conversation.id, turn.id, turn.input_text) : turn.input_text;
    this.#restartForTools(conversation.id);
    const { developerInstructions, browserTask } = this.#threadSettings(conversation);
    if (this.#tabs && turn.browser_required === 0) {
      // Not required, but the agent may still browse: keep the tools reachable.
      await this.#tabs.ensure().catch((err) => this.#log.debug("tab server unavailable", { error: String(err) }));
    }
    let threadId = startsFresh ? null : conversation.codex_thread_id;
    const startThread = async (switchedFrom: string | null) => {
      const started = await this.#codex.startThread({
        developerInstructions,
        ...(browserTask ? { browserTask } : {}),
        cwd: conversation.cwd ?? undefined,
        model,
        ...(desiredProvider !== CHATGPT_PROVIDER_ID ? { modelProvider: desiredProvider } : {}),
      });
      this.#db
        .prepare(
          "UPDATE conversations SET codex_thread_id = ?, model = COALESCE(model, ?), model_provider = ?, cwd = ? WHERE id = ?",
        )
        .run(started.threadId, started.model, desiredProvider, started.cwd, conversation.id);
      this.#appendEvent(conversation.id, turn.id, "thread.started", {
        threadId: started.threadId,
        model: started.model,
        cwd: started.cwd,
        modelProvider: desiredProvider,
        ...(switchedFrom ? { switchedFrom } : {}),
      });
      return started.threadId;
    };
    if (!threadId) {
      threadId = await startThread(startsFresh ? conversation.codex_thread_id : null);
    } else if (
      desiredProvider !== currentProvider ||
      this.#failedGatewayServers(conversation.id, threadId).length ||
      this.#lacksEnvServer(conversation.id, threadId)
    ) {
      // Codex only honours `modelProvider` when a thread is created, so an
      // existing conversation switching providers continues on a fork that keeps
      // the history. Resuming would silently stay on the old provider.
      // The same goes for a gateway tool server (pa_*) that failed to start on this
      // thread: Codex starts a thread's MCP servers once and never retries them there,
      // while a fork starts them again (a phone whose Mac was offline at that moment).
      // And for a thread that began before the account had the execution environments (or after
      // they were taken away): it keeps the tool servers it began with, a fork gets today's.
      const failed = this.#failedGatewayServers(conversation.id, threadId);
      const forked = await this.#codex.forkThread(threadId, {
        developerInstructions,
        ...(browserTask ? { browserTask } : {}),
        model,
        // Same rule as the start branch: a ChatGPT thread is forked without a
        // `modelProvider`, so that path never names the provider explicitly.
        ...(desiredProvider !== CHATGPT_PROVIDER_ID ? { modelProvider: desiredProvider } : {}),
        ...(conversation.cwd ? { cwd: conversation.cwd } : {}),
      });
      threadId = forked.threadId;
      this.#db
        .prepare("UPDATE conversations SET codex_thread_id = ?, model_provider = ?, cwd = ? WHERE id = ?")
        .run(threadId, desiredProvider, forked.cwd, conversation.id);
      if (desiredProvider !== currentProvider) {
        this.#log.info("conversation switched provider by forking its thread", {
          conversationId: conversation.id,
          from: currentProvider,
          to: desiredProvider,
          model,
        });
      } else if (failed.length) {
        this.#log.info("conversation forked its thread to start failed tools again", {
          conversationId: conversation.id,
          failed,
        });
      } else {
        this.#log.info("conversation forked its thread to get today's tool servers", {
          conversationId: conversation.id,
        });
      }
      this.#appendEvent(conversation.id, turn.id, "thread.started", {
        threadId,
        model: forked.model,
        cwd: forked.cwd,
        modelProvider: desiredProvider,
        forkedFrom: conversation.codex_thread_id,
      });
    } else {
      try {
        if (browserTask) await this.#codex.resumeThread(threadId, developerInstructions, browserTask);
        else await this.#codex.resumeThread(threadId, developerInstructions);
      } catch (err) {
        // A thread whose first turn never ran has nothing on disk to resume ("no rollout found for thread id"):
        // every later turn would fail the same way, so the conversation goes on in a new thread with its earlier requests and answers.
        if (!/no rollout found/i.test(err instanceof Error ? err.message : String(err))) throw err;
        this.#log.warn("conversation thread has no rollout; starting a new one", {
          conversationId: conversation.id,
          threadId,
        });
        threadId = await startThread(threadId);
        inputText = this.#withPriorContext(conversation.id, turn.id, turn.input_text);
      }
    }
    // Route later notifications for this thread back to this exact turn even
    // while several conversations are executing at once.
    ctx.threadId = threadId;

    const generation = this.#codexGeneration;
    let codexTurnId: string;
    try {
      codexTurnId = await this.#codex.startTurn({
        threadId,
        text: inputText,
        attachments: parseAttachments(turn.attachments_json),
        model,
        effort: turn.effort,
        clientUserMessageId: turn.client_message_id,
        summary: this.#cfg.agent.reasoningSummary,
      });
    } catch (err) {
      // The turn may already have been accepted by Codex before the transport
      // failed, or before the request timed out: unknown, not a clean failure.
      // Only a definite rejection (an error answer) means it never started.
      if (this.#codexGeneration !== generation || !this.#codex.ready || err instanceof JsonRpcTimeoutError) {
        throw new TurnOutcomeUnknownError(t().agent.turn.startConnectionLost);
      }
      throw err;
    }
    ctx.codexTurnId = codexTurnId;
    this.#db.prepare("UPDATE turns SET codex_turn_id = ? WHERE id = ?").run(codexTurnId, turn.id);
    // `bridged`: a restart of the control plane would not cut this turn off (deploy/pa.mjs busy reads it).
    this.#appendEvent(conversation.id, turn.id, "turn.codex_started", {
      turnId: turn.id,
      codexTurnId,
      bridged: this.#codex.reattaches === true,
    });

    // A stop request that arrived while we were still starting has to be honoured
    // now that a Codex turn id exists.
    const cancelRow = this.#db.prepare("SELECT cancel_requested FROM turns WHERE id = ?").get(turn.id) as unknown as
      { cancel_requested: number } | undefined;
    if (cancelRow?.cancel_requested) {
      this.#armStopGrace(codexTurnId);
      try {
        await this.#codex.interrupt(threadId, codexTurnId);
      } catch (err) {
        this.#log.warn("deferred interrupt failed", { error: String(err) });
      }
    }

    await this.#settleTurn(turn, conversation.id, codexTurnId, this.#waitForTurn(codexTurnId, generation));
  }

  /** Record how a started Codex turn ended, once `outcome` says. */
  async #settleTurn(
    turn: TurnRow,
    conversationId: string,
    codexTurnId: string,
    outcome: Promise<string>,
  ): Promise<void> {
    const status = await outcome;
    const reason = this.#turnErrors.get(codexTurnId);
    this.#turnErrors.delete(codexTurnId);
    clearTimeout(this.#stopTimers.get(codexTurnId));
    this.#stopTimers.delete(codexTurnId);
    this.#flushDeltas();
    if (status === "completed") {
      this.#db.prepare("UPDATE turns SET status = 'completed', completed_at = ? WHERE id = ?").run(Date.now(), turn.id);
      this.#appendEvent(conversationId, turn.id, "turn.finished", { turnId: turn.id, status: "completed" });
    } else if (status === "interrupted") {
      this.#db
        .prepare("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?")
        .run(Date.now(), turn.id);
      this.#appendEvent(conversationId, turn.id, "turn.finished", { turnId: turn.id, status: "interrupted" });
    } else if (status === "unknown") {
      const cause = reason ?? t().agent.turn.connectionLost;
      this.#db
        .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
        .run(t().agent.turn.outcomeUnknown(cause), Date.now(), turn.id);
      this.#appendEvent(conversationId, turn.id, "turn.finished", {
        turnId: turn.id,
        status: "unknown",
        message: t().agent.turn.outcomeUnknownNotice(cause),
      });
    } else {
      this.#failTurn(turn, reason ? t().agent.turn.failed(reason) : t().agent.turn.codexEnded(status));
    }
  }

  /**
   * The account's gateway tools changed (a device linked or removed). Codex allows
   * only the tool servers its policy listed when it started, so a new one stays
   * disabled until it starts again: that happens as soon as no other turn runs.
   */
  reloadTools(): void {
    this.#toolsChanged = true;
    this.#restartForTools();
  }

  /** Restart Codex for changed tools when no turn but `starting` (about to begin) runs on it. */
  #restartForTools(starting?: string): void {
    if (!(this.#toolsChanged || this.#codex.stale) || this.#compacting.size) return;
    if ([...this.#activeTurns.keys()].some((id) => id !== starting)) return;
    if (this.#codex.restartIdle?.() !== false) this.#toolsChanged = false;
  }

  /** The instructions and tab identity every execution thread runs with. */
  #threadSettings(conversation: ConversationRow): {
    developerInstructions: string;
    browserTask: BrowserTask | undefined;
  } {
    const soul = readSoul(this.#cfg).content;
    const withTabs = this.#tabs ? withTabPolicy(soul) : soul;
    const policies = [
      EXPERIENCE_POLICY,
      this.#cfg.decision ? DECISION_POLICY : "",
      this.#cfg.schedule ? SCHEDULE_POLICY : "",
      this.#cfg.taskKb ? TASK_KB_POLICY : "",
      this.#cfg.image ? IMAGE_POLICY : "",
      this.#cfg.tts ? TTS_POLICY : "",
      this.#cfg.kb ? KB_POLICY : "",
      this.#cfg.ha ? HA_POLICY : "",
      this.#cfg.printer ? PRINTER_POLICY : "",
      this.#cfg.ops ? OPS_POLICY : "",
      this.#cfg.macNative ? PHONE_POLICY : "",
      this.#cfg.macNative && this.#tabs ? USER_BROWSER_POLICY : "",
      this.#cfg.macNative ? MAC_SHELL_POLICY : "",
      this.#cfg.ios ? IOS_POLICY : "",
      this.#cfg.env ? ENV_POLICY : "",
    ].filter(Boolean);
    const developerInstructions = policies.length ? [withTabs.trimEnd(), ...policies].join("\n\n").trim() : withTabs;
    // Every execution thread gets tab tools under its conversation's identity,
    // which stays the same across its turns, resumes and forks.
    const browserTask = this.#tabs ? { key: conversation.id, title: conversation.title } : undefined;
    return { developerInstructions, browserTask };
  }

  /**
   * After a turn of a long-lived session finishes: once the session has stayed
   * quiet for COMPACT_IDLE_MS and that turn left its context at least
   * COMPACT_CONTEXT_RATIO full, compact its thread in the background. Every call
   * restarts the wait. A sandbox that has gone to sleep is not woken for this.
   */
  compactWhenIdle(conversationId: string): void {
    clearTimeout(this.#compactTimers.get(conversationId));
    const armedAt = Date.now();
    const timer = setTimeout(() => void this.#compactIfIdle(conversationId, armedAt), this.#compactIdleMs);
    timer.unref?.();
    this.#compactTimers.set(conversationId, timer);
  }

  async #compactIfIdle(conversationId: string, armedAt: number): Promise<void> {
    this.#compactTimers.delete(conversationId);
    const conversation = this.getConversation(conversationId);
    const threadId = conversation?.codex_thread_id;
    const used = this.#contextUse.get(conversationId) ?? 0;
    if (
      !conversation ||
      !threadId ||
      used < COMPACT_CONTEXT_RATIO ||
      conversation.model_provider === CLAUDE_CODE_PROVIDER_ID
    )
      return;
    if (
      !this.#codex.compactThread ||
      !this.#codex.ready ||
      this.#activeTurns.has(conversationId) ||
      this.#compacting.has(conversationId)
    )
      return;
    // Quiet since the wait began: nothing waiting or running, and nothing sent meanwhile.
    const busy = this.#db
      .prepare(
        "SELECT 1 FROM turns WHERE conversation_id = ? AND (status IN ('queued','running') OR created_at >= ?) LIMIT 1",
      )
      .get(conversationId, armedAt);
    if (busy) return;
    // Held like a running turn: a message that arrives now queues behind the compaction.
    this.#compacting.add(conversationId);
    try {
      const { developerInstructions, browserTask } = this.#threadSettings(conversation);
      await this.#codex.resumeThread(threadId, developerInstructions, browserTask);
      const status = await this.#codex.compactThread(threadId);
      if (status === "completed") {
        this.#contextUse.delete(conversationId);
        // Its own events stay out of the conversation; this marks that earlier messages may now be summarized.
        this.#appendEvent(conversationId, null, "thread.compacted", { threadId });
      }
      this.#log.info("idle session compacted", { conversationId, contextUsedPercent: Math.round(used * 100), status });
    } catch (err) {
      this.#log.warn("idle session compaction failed", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.#compacting.delete(conversationId);
      this.#pump();
    }
  }

  /**
   * Earlier requests and final answers of a conversation, newest kept first
   * within a bounded budget, prepended when a turn moves to the other harness.
   * A task's turn carries the whole executor prompt; the person's request is
   * the task's own text. The oldest exchange that does not fit is cut short.
   */
  /** Gateway tool servers (pa_*) whose last start on this thread failed: Codex will not start them there again. */
  #failedGatewayServers(conversationId: string, threadId: string): string[] {
    const latest = new Map<string, string>();
    const rows = this.#db
      .prepare(
        "SELECT payload FROM events WHERE conversation_id = ? AND type = 'mcpServer/startupStatus/updated' ORDER BY id",
      )
      .all(conversationId) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload) as { threadId?: string; name?: string; status?: string };
        if (p.threadId === threadId && p.name?.startsWith("pa_") && p.status) latest.set(p.name, p.status);
      } catch {
        /* not a status we can read */
      }
    }
    return [...latest].filter(([, status]) => status === "failed").map(([name]) => name);
  }

  /**
   * Whether this thread's gateway tool servers began on the other side of the execution environments
   * (docs/EXEC-ENVS.md): without pa_env while the account has it now, or the reverse. A thread whose
   * servers were never recorded is left alone.
   */
  #lacksEnvServer(conversationId: string, threadId: string): boolean {
    const names = new Set<string>();
    const rows = this.#db
      .prepare(
        "SELECT payload FROM events WHERE conversation_id = ? AND type = 'mcpServer/startupStatus/updated' ORDER BY id",
      )
      .all(conversationId) as Array<{ payload: string }>;
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload) as { threadId?: string; name?: string };
        if (p.threadId === threadId && p.name?.startsWith("pa_")) names.add(p.name);
      } catch {
        /* not a status we can read */
      }
    }
    return names.size > 0 && names.has("pa_env") !== Boolean(this.#cfg.env);
  }

  /** Which provider the next turn on `model` runs on, and whether it starts a fresh thread. */
  #threadPlan(conversation: ConversationRow, model: string, turnId: string | null) {
    // The provider is decided by the model that will actually run: a Claude Code
    // model runs on that harness, a bridge model on its provider. A ChatGPT turn
    // never sends `modelProvider`, so that path stays byte-identical to before.
    const desiredProvider = this.#claudeCode?.owns(model)
      ? CLAUDE_CODE_PROVIDER_ID
      : (this.#bridge?.providerForModel(model) ?? CHATGPT_PROVIDER_ID);
    // A conversation with no recorded provider was created on ChatGPT.
    const currentProvider = conversation.model_provider ?? CHATGPT_PROVIDER_ID;
    // The selected harness runs every new turn, including a follow-up on a
    // conversation that started on the other one. A Codex thread and a Claude
    // Code session cannot be forked into each other, so the turn starts a fresh
    // session that carries the earlier requests and answers as background.
    const crossesHarness =
      Boolean(conversation.codex_thread_id) &&
      (desiredProvider === CLAUDE_CODE_PROVIDER_ID) !== (currentProvider === CLAUDE_CODE_PROVIDER_ID);
    // A thread whose last turn ran another model on the same provider also starts
    // fresh. Resuming carries that model's encrypted reasoning into the request,
    // and ChatGPT refused one such follow-up outright ("model 'gpt-6.1-sol' is not
    // enabled in rustponsesapi") for a thread last run on gpt-6-sol.
    const lastModel =
      conversation.codex_thread_id && desiredProvider === currentProvider
        ? ((
            this.#db
              .prepare(
                "SELECT model FROM turns WHERE conversation_id = ? AND id <> ? AND codex_turn_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
              )
              .get(conversation.id, turnId ?? "") as { model: string | null } | undefined
          )?.model ?? null)
        : null;
    return {
      desiredProvider,
      currentProvider,
      startsFresh: crossesHarness || (lastModel !== null && lastModel !== model),
    };
  }

  /**
   * Turns whose full input a new turn on `frozenModel` will still have in its
   * thread: those since the thread started or last compacted, mid-turn or while
   * idle (a fork keeps the history). Empty when that turn would start a fresh
   * thread, which carries only the earlier requests and answers, and on Claude
   * Code, whose compactions are not recorded here.
   */
  turnsInThread(conversationId: string, frozenModel: string | null): Set<string> {
    const conversation = this.getConversation(conversationId);
    if (!conversation?.codex_thread_id) return new Set();
    const policy = isMember(this.#db, conversation.owner_id) ? this.#memberTurnSettings({ model: frozenModel }) : null;
    const model = policy?.model ?? frozenModel ?? conversation.model ?? this.#cfg.agent.defaultModel;
    const { desiredProvider, startsFresh } = this.#threadPlan(conversation, model, null);
    if (startsFresh || desiredProvider === CLAUDE_CODE_PROVIDER_ID) return new Set();
    const boundary = this.#db
      .prepare(
        `SELECT id, turn_id, type FROM events WHERE conversation_id = ?
         AND ((type = 'thread.started' AND payload NOT LIKE '%"forkedFrom"%') OR type = 'thread.compacted' OR (type = 'item/completed' AND payload LIKE '%"type":"contextCompaction"%'))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(conversationId) as { id: number; turn_id: string | null; type: string } | undefined;
    if (!boundary) return new Set();
    const turns = new Set(
      (
        this.#db
          .prepare("SELECT turn_id FROM events WHERE conversation_id = ? AND type = 'turn.started' AND id > ?")
          .all(conversationId, boundary.id) as Array<{ turn_id: string | null }>
      )
        .map((r) => r.turn_id)
        .filter((id): id is string => !!id),
    );
    // A thread starts inside its first turn, whose input is the thread's first message.
    if (boundary.type === "thread.started" && boundary.turn_id) turns.add(boundary.turn_id);
    // Only a turn Codex accepted ever put its input into the thread.
    const accepted = this.#db.prepare("SELECT 1 FROM turns WHERE id = ? AND codex_turn_id IS NOT NULL");
    return new Set([...turns].filter((id) => accepted.get(id)));
  }

  #withPriorContext(conversationId: string, currentTurnId: string, text: string): string {
    const turns = this.#db
      .prepare(
        `SELECT t.id, COALESCE(k.input_text, t.input_text) AS request FROM turns t LEFT JOIN tasks k ON k.turn_id = t.id
         WHERE t.conversation_id = ? AND t.id != ? AND t.status IN ('completed','failed','interrupted','unknown') ORDER BY t.created_at ASC, t.rowid ASC`,
      )
      .all(conversationId, currentTurnId) as Array<{ id: string; request: string }>;
    const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
    const entries: string[] = [];
    let budget = PRIOR_CONTEXT_MAX_CHARS;
    for (const t of turns.reverse()) {
      const answers = (
        this.#db
          .prepare("SELECT payload FROM events WHERE turn_id = ? AND type = 'item/completed' ORDER BY id")
          .all(t.id) as Array<{ payload: string }>
      )
        .map((row) => (JSON.parse(row.payload) as { item?: { type?: string; text?: string } }).item)
        .filter((item) => item?.type === "agentMessage" && item.text?.trim());
      const entry = `User: ${clip(t.request.trim(), PRIOR_REQUEST_CHARS)}\nAssistant: ${clip(answers.at(-1)?.text?.trim() ?? "(no final reply)", PRIOR_ANSWER_CHARS)}`;
      entries.unshift(entry.length > budget ? `${entry.slice(0, budget)}…` : entry);
      budget -= entry.length;
      if (budget <= 0) break;
    }
    if (!entries.length) return text;
    return `[Background] This task was previously handled by another executor. Below is the earlier conversation (in chronological order), for your reference as you continue:\n\n${entries.join("\n\n")}\n\n[Current message]\n${text}`;
  }

  /** True when a stop was requested for this turn before it was dispatched. */
  #turnCancelled(turnId: string): boolean {
    const row = this.#db.prepare("SELECT cancel_requested FROM turns WHERE id = ?").get(turnId) as unknown as
      { cancel_requested: number } | undefined;
    return Boolean(row?.cancel_requested);
  }

  /**
   * The sandbox Codex process died. Release any pending completion waiter with an
   * explicit `unknown` outcome so the active turn is never silently retried.
   */
  #handleCodexClosed(reason: string): void {
    this.#log.warn("sandbox codex closed; marking in-flight work unknown", { reason });
    this.#lastError = t().agent.turn.connectionLostBecause(reason);
    this.#codexGeneration += 1;
    for (const [turnId] of this.#completionWaiters) {
      this.#completedTurns.set(turnId, { status: "unknown" });
    }
    const waiters = [...this.#completionWaiters.values()];
    this.#completionWaiters.clear();
    for (const waiter of waiters) waiter();
    // Approvals held by the dead process can never be answered; resolve them now
    // instead of leaving the UI waiting for the 15 minute timeout.
    for (const request of this.listPendingRequests()) {
      this.#codex.answer(request.codex_request_id, this.#defaultDeny(request.method));
      const timer = this.#approvalTimers.get(request.id);
      if (timer) {
        clearTimeout(timer);
        this.#approvalTimers.delete(request.id);
      }
      this.#db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), request.id);
      this.#appendEvent(request.conversation_id, request.turn_id, "approval.resolved", {
        requestId: request.id,
        decision: "expired",
        reason: "codex_disconnected",
      });
    }
  }

  /** Release a stopped turn's waiter as `unknown` if it has not completed within the grace period. */
  #armStopGrace(codexTurnId: string): void {
    if (this.#stopTimers.has(codexTurnId)) return;
    const timer = setTimeout(() => {
      this.#stopTimers.delete(codexTurnId);
      const waiter = this.#completionWaiters.get(codexTurnId);
      if (!waiter) return;
      this.#completionWaiters.delete(codexTurnId);
      this.#completedTurns.set(codexTurnId, { status: "unknown" });
      this.#turnErrors.set(codexTurnId, t().agent.turn.stopTimedOut(Math.round(this.#stopGraceMs / 60_000)));
      waiter();
    }, this.#stopGraceMs);
    timer.unref?.();
    this.#stopTimers.set(codexTurnId, timer);
  }

  #markTurnUnknown(turn: TurnRow, message: string): void {
    this.#db
      .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
      .run(message, Date.now(), turn.id);
    this.#appendEvent(turn.conversation_id, turn.id, "turn.finished", {
      turnId: turn.id,
      status: "unknown",
      message: t().agent.turn.checkSandbox(message),
    });
  }

  #failTurn(turn: TurnRow, message: string): void {
    this.#db
      .prepare("UPDATE turns SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
      .run(message, Date.now(), turn.id);
    this.#appendEvent(turn.conversation_id, turn.id, "turn.failed", { turnId: turn.id, message });
  }

  #waitForTurn(codexTurnId: string, generation: number): Promise<string> {
    // The connection may have died between startTurn returning and this call.
    if (this.#codexGeneration !== generation) return Promise.resolve("unknown");
    const done = this.#completedTurns.get(codexTurnId);
    if (done) {
      this.#completedTurns.delete(codexTurnId);
      return Promise.resolve(done.status);
    }
    return new Promise<string>((resolve) => {
      this.#completionWaiters.set(codexTurnId, () => {
        const info = this.#completedTurns.get(codexTurnId);
        this.#completedTurns.delete(codexTurnId);
        resolve(info?.status ?? "unknown");
      });
    });
  }

  /** Append to the queued input or steer the exact active Codex turn. */
  async appendTurnInput(
    conversationId: string,
    localTurnId: string,
    text: string,
    attachments: TurnAttachment[],
    requiresBrowser = false,
  ): Promise<"accepted" | "starting" | "not_active" | "browser_unavailable"> {
    const turn = this.#db
      .prepare("SELECT * FROM turns WHERE id=? AND conversation_id=?")
      .get(localTurnId, conversationId) as unknown as TurnRow | undefined;
    if (!turn || !["queued", "running"].includes(turn.status)) return "not_active";
    if (turn.status === "queued") {
      this.#db
        .prepare("UPDATE turns SET input_text=?,attachments_json=?,browser_required=MAX(browser_required,?) WHERE id=?")
        .run(
          `${turn.input_text}\n\n${text}`,
          JSON.stringify([...parseAttachments(turn.attachments_json), ...attachments]),
          requiresBrowser ? 1 : 0,
          turn.id,
        );
    } else {
      const conversation = this.getConversation(conversationId);
      if (!turn.codex_turn_id || !conversation?.codex_thread_id) return "starting";
      if (!this.#codex.steerTurn) throw new Error("This executor cannot take additions while a turn runs");
      if (requiresBrowser && turn.browser_required === 0) {
        try {
          await this.#browser?.ready();
          await this.#tabs?.ensure();
        } catch {
          return "browser_unavailable";
        }
        // The original task can finish or be stopped during recovery. Never
        // steer stale work or grant browser access before recovery is proven.
        const current = this.#db.prepare("SELECT status,cancel_requested FROM turns WHERE id=?").get(turn.id) as {
          status: string;
          cancel_requested: number;
        };
        if (current.status !== "running" || current.cancel_requested) return "not_active";
        this.#db.prepare("UPDATE turns SET browser_required=1 WHERE id=?").run(turn.id);
      }
      await this.#codex.steerTurn({
        threadId: conversation.codex_thread_id,
        expectedTurnId: turn.codex_turn_id,
        text,
        attachments,
      });
    }
    this.#appendEvent(conversationId, turn.id, "turn.input_appended", { text, attachments });
    return "accepted";
  }

  /**
   * Stop the newest queued or running turn for a conversation.
   *
   * - queued: atomically cancelled, it will never be picked up by the pump
   * - running with a Codex turn id: `turn/interrupt` is sent
   * - running but still starting: a cancel marker makes the pump interrupt the
   *   moment the Codex turn id exists
   */
  async interrupt(
    conversationId: string,
  ): Promise<{ ok: boolean; status: "queued" | "running" | "starting" | "none"; message: string }> {
    const queued = this.#db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get(conversationId) as unknown as TurnRow | undefined;
    if (queued) {
      const res = this.#db
        .prepare(
          "UPDATE turns SET status = 'interrupted', error = ?, completed_at = ? WHERE id = ? AND status = 'queued'",
        )
        .run(t().agent.stop.queuedCancelled, Date.now(), queued.id);
      if (res.changes === 1) {
        this.#appendEvent(conversationId, queued.id, "turn.cancelled", { turnId: queued.id, stage: "queued" });
        return { ok: true, status: "queued", message: t().agent.stop.queued };
      }
    }

    const running = this.#db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1")
      .get(conversationId) as unknown as TurnRow | undefined;
    if (!running) {
      return { ok: false, status: "none", message: t().agent.stop.none };
    }

    const conversation = this.getConversation(conversationId);
    if (running.codex_turn_id && conversation?.codex_thread_id) {
      // Armed before the request: a stop that is lost or never answered still frees the slot.
      this.#armStopGrace(running.codex_turn_id);
      try {
        await this.#codex.interrupt(conversation.codex_thread_id, running.codex_turn_id);
      } catch (err) {
        this.#log.warn("interrupt not delivered", { error: String(err) });
        this.#appendEvent(conversationId, running.id, "turn.interrupt_requested", {
          turnId: running.id,
          stage: "running",
          delivered: false,
        });
        return { ok: true, status: "running", message: t().agent.stop.notDelivered };
      }
      this.#appendEvent(conversationId, running.id, "turn.interrupt_requested", {
        turnId: running.id,
        stage: "running",
      });
      return { ok: true, status: "running", message: t().agent.stop.requested };
    }

    this.#db.prepare("UPDATE turns SET cancel_requested = 1 WHERE id = ? AND status = 'running'").run(running.id);
    this.#appendEvent(conversationId, running.id, "turn.interrupt_requested", {
      turnId: running.id,
      stage: "starting",
    });
    return { ok: true, status: "starting", message: t().agent.stop.starting };
  }

  // ------------------------------------------------------------ approvals

  /**
   * Local turn id for a Codex turn id, or null when it is not ours. A turn given up as unknown
   * while Codex went on with it can be followed by a resumed turn that Codex joined to the same
   * Codex turn: the latest one is the live one.
   */
  #localTurnId(codexTurnId: string | undefined): string | null {
    if (!codexTurnId) return null;
    const row = this.#db
      .prepare("SELECT id FROM turns WHERE codex_turn_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(codexTurnId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /**
   * Resolve the conversation/turn an inbound notification belongs to.
   *
   * Under concurrency an event is only attributed when it carries a `threadId`
   * or `turnId` that maps to a known conversation/turn, and when the two
   * identities agree (a thread from one conversation with a turn from another is
   * rejected). Once a conversation's active turn has its Codex turn id, an
   * older/other turn id on the same thread is stale and dropped. An event with
   * an unknown thread id is dropped — never assigned to a random active
   * conversation — which is also how an isolated auxiliary (dispatcher) thread
   * stays isolated. The fallback to "the single active turn" only applies when
   * the event carries no usable identity at all and exactly one turn runs.
   */
  #routeContext(params: Record<string, unknown>): { conversationId: string; turnId: string | null } | null {
    const threadId = typeof params.threadId === "string" && params.threadId ? params.threadId : undefined;
    const codexTurnId = typeof params.turnId === "string" && params.turnId ? params.turnId : undefined;

    if (threadId) {
      const row = this.#db.prepare("SELECT id FROM conversations WHERE codex_thread_id = ?").get(threadId) as
        { id: string } | undefined;
      // An unknown thread is never attributed to whatever turn happens to be
      // active: that is also how an isolated auxiliary (dispatcher) thread stays
      // isolated.
      if (!row?.id) return null;
      const conversationId = row.id;
      const active = this.#activeTurns.get(conversationId);
      if (codexTurnId) {
        const local = this.#localTurnId(codexTurnId);
        if (local) {
          const owner = this.#db.prepare("SELECT conversation_id FROM turns WHERE id = ?").get(local) as
            { conversation_id: string } | undefined;
          // The thread and the turn must agree. Combining conversation A's
          // thread with conversation B's turn would otherwise write B's event
          // into A.
          if (owner?.conversation_id !== conversationId) return null;
          // Once this conversation's active turn has a Codex turn id, only that
          // turn is still live: an older/other turn id on the same thread is
          // stale and must not be attributed to the current turn.
          if (active?.codexTurnId && active.codexTurnId !== codexTurnId) return null;
          return { conversationId, turnId: local };
        }
        // The turn id is not persisted yet, so it can only be an early event for
        // the turn that is still starting. If the active turn already carries a
        // different Codex turn id, this one is stale.
        if (active?.codexTurnId) return null;
        return { conversationId, turnId: active?.turnId ?? null };
      }
      // No turn identity at all: the known thread alone routes to its
      // conversation and, while it is active, to its current turn.
      return { conversationId, turnId: active?.turnId ?? null };
    }

    const local = this.#localTurnId(codexTurnId);
    if (local) {
      const row = this.#db.prepare("SELECT conversation_id FROM turns WHERE id = ?").get(local) as
        { conversation_id: string } | undefined;
      if (row) {
        const active = this.#activeTurns.get(row.conversation_id);
        if (active?.codexTurnId && active.codexTurnId !== codexTurnId) return null;
        return { conversationId: row.conversation_id, turnId: local };
      }
    }
    // No usable identity at all: only an unambiguous single active turn can
    // claim the event. A turn id that contradicts that turn is dropped.
    if (this.#activeTurns.size === 1) {
      const only = this.#activeTurns.values().next().value as ActiveTurn;
      if (codexTurnId && only.codexTurnId && only.codexTurnId !== codexTurnId) return null;
      return { conversationId: only.conversationId, turnId: only.turnId };
    }
    return null;
  }

  #handleServerRequest(id: string, method: string, params: unknown): void {
    const route = this.#routeContext((params ?? {}) as Record<string, unknown>);
    if (!route) {
      // An approval we cannot attribute (unknown/aux thread, or several active
      // turns and no identity) is denied rather than shown for a random turn.
      this.#codex.answer(id, this.#defaultDeny(method));
      return;
    }
    const { conversationId, turnId } = route;
    const requestId = randomId("req");
    this.#db
      .prepare(
        "INSERT INTO server_requests (id, conversation_id, turn_id, codex_request_id, method, payload, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
      )
      .run(requestId, conversationId, turnId, id, method, JSON.stringify(params ?? null), Date.now());
    this.#appendEvent(conversationId, turnId, "approval.requested", { requestId, method, params });
    this.#log.info("approval requested", { method, conversationId });

    const timer = setTimeout(() => {
      this.#expireRequest(requestId);
    }, APPROVAL_TIMEOUT_MS);
    timer.unref?.();
    this.#approvalTimers.set(requestId, timer);
  }

  #expireRequest(requestId: string): void {
    const row = this.#db.prepare("SELECT * FROM server_requests WHERE id = ?").get(requestId) as
      | {
          id: string;
          conversation_id: string;
          turn_id: string | null;
          codex_request_id: string;
          method: string;
          status: string;
        }
      | undefined;
    if (!row || row.status !== "pending") return;
    this.#codex.answer(row.codex_request_id, this.#defaultDeny(row.method));
    this.#db
      .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
      .run(Date.now(), requestId);
    this.#approvalTimers.delete(requestId);
    this.#appendEvent(row.conversation_id, row.turn_id, "approval.resolved", { requestId, decision: "expired" });
  }

  listPendingRequests(conversationId?: string): PendingRequestRow[] {
    const rows = (
      conversationId
        ? this.#db
            .prepare(
              "SELECT * FROM server_requests WHERE status = 'pending' AND conversation_id = ? ORDER BY created_at ASC",
            )
            .all(conversationId)
        : this.#db.prepare("SELECT * FROM server_requests WHERE status = 'pending' ORDER BY created_at ASC").all()
    ) as Array<{
      id: string;
      conversation_id: string;
      turn_id: string | null;
      codex_request_id: string;
      method: string;
      payload: string;
      status: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      conversation_id: r.conversation_id,
      turn_id: r.turn_id,
      codex_request_id: r.codex_request_id,
      method: r.method,
      payload: JSON.parse(r.payload) as unknown,
      status: r.status,
      created_at: r.created_at,
    }));
  }

  /**
   * Map a simple UI decision onto the method-specific response shape Codex expects.
   * Answers are idempotent: an already-resolved request is reported as such.
   */
  respondToRequest(requestId: string, decision: string, extra?: unknown): { ok: boolean; message: string } {
    const row = this.#db.prepare("SELECT * FROM server_requests WHERE id = ?").get(requestId) as
      | {
          id: string;
          conversation_id: string;
          turn_id: string | null;
          codex_request_id: string;
          method: string;
          payload: string;
          status: string;
        }
      | undefined;
    if (!row) return { ok: false, message: t().agent.approval.missing };
    if (row.status !== "pending") return { ok: false, message: t().agent.approval.handled };

    const response = buildApprovalResponse(row.method, decision, extra);
    if (!response) return { ok: false, message: t().agent.approval.unsupported(row.method) };
    if (!this.#codex.answer(row.codex_request_id, response)) {
      this.#db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), requestId);
      this.#appendEvent(row.conversation_id, row.turn_id, "approval.resolved", { requestId, decision: "expired" });
      return { ok: false, message: t().agent.approval.expired };
    }
    const timer = this.#approvalTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.#approvalTimers.delete(requestId);
    }
    this.#db
      .prepare("UPDATE server_requests SET status = 'answered', response = ?, resolved_at = ? WHERE id = ?")
      .run(JSON.stringify(response), Date.now(), requestId);
    this.#appendEvent(row.conversation_id, row.turn_id, "approval.resolved", { requestId, decision, response });
    return { ok: true, message: t().agent.approval.done };
  }

  #defaultDeny(method: string): unknown {
    // Legacy approval methods use ReviewDecision values, not the v2 accept/decline set.
    if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "denied" };
    if (method === "item/tool/requestUserInput") return { answers: {} };
    if (method === "mcpServer/elicitation/request") return { action: "decline", content: null };
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    return { decision: "decline" };
  }

  // --------------------------------------------------------- notifications

  #handleNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "turn/completed") {
      const turn = p.turn as
        { id?: string; status?: string; error?: { message?: unknown; codexErrorInfo?: unknown } | null } | undefined;
      if (turn?.id) {
        this.#flushDeltas();
        // A failure of the model service (usage limit, rate limit, outage): the person is only told the service is under
        // maintenance; what it was goes to the log. A turn too long for the model is the person's to act on and keeps its words.
        const info = turn.error?.codexErrorInfo;
        if (modelServiceFailed(info)) {
          this.#log.warn("model service failed a turn", {
            turnId: turn.id,
            info: JSON.stringify(info).slice(0, 200),
            error: String(turn.error?.message ?? "").slice(0, 300),
          });
          this.#turnErrors.set(turn.id, t().agent.turn.maintenance);
        } else if (typeof turn.error?.message === "string" && turn.error.message)
          this.#turnErrors.set(turn.id, turn.error.message);
        this.#completedTurns.set(turn.id, { status: turn.status ?? "completed" });
        const waiter = this.#completionWaiters.get(turn.id);
        if (waiter) {
          this.#completionWaiters.delete(turn.id);
          waiter();
        }
      }
    }

    if (DELTA_METHODS.has(method)) {
      this.#bufferDelta(method, p);
      return;
    }

    const route = this.#routeContext(p);
    if (!route) return;
    if (method === "thread/tokenUsage/updated") {
      const usage = p.tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
      const used = usage?.last?.totalTokens,
        window = usage?.modelContextWindow;
      if (typeof used === "number" && typeof window === "number" && window > 0)
        this.#contextUse.set(route.conversationId, used / window);
    }
    // Flush buffered deltas first: they arrived before this event, so they must get
    // lower sequence ids. Otherwise a client that applied the completed item first
    // would append stale deltas afterwards and duplicate the text.
    //
    // The flush must happen even when this notification turns out to be an exact
    // duplicate (see below): pending deltas for the same item still have to be
    // persisted ahead of the (dropped) started/completed marker.
    this.#flushDeltas();
    if (
      ITEM_LIFECYCLE_METHODS.has(method) &&
      this.#hasIdenticalItemEvent(route.conversationId, route.turnId, method, params)
    ) {
      return;
    }
    this.#appendEvent(route.conversationId, route.turnId, method, params);
  }

  /**
   * Whether an identical item-lifecycle event is already persisted.
   *
   * The bridge model re-sends the very same `item/started` / `item/completed`
   * notification a second time. The dedup key is the full tuple —
   * conversation + turn + event type + item id + complete payload — so only an
   * exact repeat is dropped. A same item id with a different payload, a
   * different item id, or a different turn still persists.
   *
   * The check reads the events table rather than an in-process Set, so it keeps
   * working after a restart. Events without an item id are never deduplicated
   * (nothing real is swallowed), and existing history is untouched.
   */
  #hasIdenticalItemEvent(conversationId: string, turnId: string | null, type: string, payload: unknown): boolean {
    const item = (payload as { item?: unknown } | null)?.item;
    const itemId = (item as { id?: unknown } | null)?.id;
    if (typeof itemId !== "string" || !itemId) return false;
    const row = this.#db
      .prepare(
        `SELECT id FROM events
          WHERE conversation_id = ? AND type = ? AND turn_id IS ? AND payload = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(conversationId, type, turnId, JSON.stringify(payload ?? null)) as { id: number } | undefined;
    return row !== undefined;
  }

  #bufferDelta(method: string, params: Record<string, unknown>): void {
    const route = this.#routeContext(params);
    if (!route) return;
    const itemId = String(params.itemId ?? params.turnId ?? "stream");
    const text = extractDeltaText(params);
    if (!text) return;
    const key = `${route.conversationId}:${itemId}:${method}`;
    const existing = this.#deltaBuffers.get(key);
    if (existing) {
      existing.text += text;
    } else {
      this.#deltaBuffers.set(key, {
        conversationId: route.conversationId,
        turnId: route.turnId,
        itemId,
        kind: method,
        text,
      });
    }
    if (!this.#deltaTimer) {
      this.#deltaTimer = setTimeout(() => this.#flushDeltas(), 250);
      this.#deltaTimer.unref?.();
    }
  }

  #flushDeltas(): void {
    if (this.#deltaTimer) {
      clearTimeout(this.#deltaTimer);
      this.#deltaTimer = null;
    }
    if (!this.#deltaBuffers.size) return;
    const buffered = [...this.#deltaBuffers.values()];
    this.#deltaBuffers.clear();
    for (const b of buffered) {
      this.#appendEvent(b.conversationId, b.turnId, "stream.delta", {
        itemId: b.itemId,
        kind: b.kind,
        delta: b.text,
      });
    }
  }

  // --------------------------------------------------------------- status

  async status(): Promise<AgentStatus> {
    const queued = (this.#db.prepare("SELECT COUNT(*) AS n FROM turns WHERE status = 'queued'").get() as { n: number })
      .n;
    const account = this.#codex.account;
    const active = [...this.#activeTurns.values()];
    const first = active[0] ?? null;
    return {
      sessionReady: this.#codex.ready,
      account,
      activeTurnId: first?.turnId ?? null,
      activeConversationId: first?.conversationId ?? null,
      activeTurns: active.map((a) => ({
        conversationId: a.conversationId,
        turnId: a.turnId,
        codexTurnId: a.codexTurnId,
        threadId: a.threadId,
      })),
      capacity: this.#capacity,
      queuedTurns: queued,
      compacting: this.#compacting.size,
      lastError: this.#codex.lastError ?? this.#lastError,
    };
  }

  async ensureSession(): Promise<void> {
    await this.#codex.start();
  }

  setSandboxGate(gate: () => Promise<void>): void {
    this.#sandboxGate = gate;
  }

  /** Bring a sandbox stopped for idleness back before using it; immediate otherwise. */
  async ensureSandbox(): Promise<void> {
    await this.#sandboxGate?.();
  }

  /**
   * Models offered by the sandbox Codex, with this product's configured default
   * marked. The CLI has its own default (currently gpt-6-astra) which this agent
   * never runs implicitly, and the UI labels the default from `isDefault`.
   */
  async listModels() {
    const all = this.#withBridgeModels(await this.#codex.listModels());
    // Without a ChatGPT login only models with their own provider can run.
    const models =
      this.#cfg.hostCodex.enabled || this.#cfg.memberRuntime
        ? all
        : all.filter((m) => m.modelProvider && m.modelProvider !== CHATGPT_PROVIDER_ID);
    // Cache the catalog so a later synchronous submit can validate the unified
    // effort without another Codex round trip.
    this.#modelCatalog = models;
    const preferred = this.#cfg.agent.defaultModel;
    if (!models.some((m) => m.id === preferred)) return models;
    return models.map((m) => ({ ...m, isDefault: m.id === preferred }));
  }

  /**
   * Append the optional bridge models to the Codex catalog.
   *
   * A custom provider's models never appear in `model/list` (the provider's own
   * catalog is not merged), so the control plane adds those entries itself.
   * With no bridge key the catalog is returned untouched, and an entry whose id
   * the CLI already reports is never shadowed by the synthetic one.
   */
  #withBridgeModels(models: CodexModel[]): CodexModel[] {
    const entries = [...(this.#bridge?.modelEntries() ?? []), ...(this.#claudeCode?.modelEntries() ?? [])];
    const known = new Set(models.map((m) => m.id));
    const added = entries.filter((entry) => !known.has(entry.id));
    if (added.length === 0) return models;
    return [...models, ...added];
  }

  /**
   * Best-effort catalog warm-up used at init. Failures are swallowed: a submit
   * falls back to the stored (already validated) effort when the catalog is not
   * yet known, so a cold sandbox never blocks or downgrades a later turn.
   */
  async refreshModelCatalog(): Promise<void> {
    try {
      await this.listModels();
    } catch (err) {
      this.#log.debug("model catalog unavailable at init", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  shutdown(): void {
    this.#flushDeltas();
    for (const timer of this.#compactTimers.values()) clearTimeout(timer);
    this.#compactTimers.clear();
    for (const timer of this.#approvalTimers.values()) clearTimeout(timer);
    this.#approvalTimers.clear();
    this.#codex.close();
  }
}

export function parseAttachments(json: string | null | undefined): TurnAttachment[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (a): a is { path: string; kind?: string; name?: string } =>
          Boolean(a) && typeof (a as { path?: unknown }).path === "string",
      )
      .map((a) => ({ path: a.path, kind: a.kind === "image" ? "image" : "file", name: a.name }));
  } catch {
    return [];
  }
}

function extractDeltaText(params: Record<string, unknown>): string {
  const candidates = ["delta", "text", "output", "chunk"];
  for (const key of candidates) {
    const v = params[key];
    if (typeof v === "string" && v.length) return v;
  }
  return "";
}

export function buildApprovalResponse(method: string, decision: string, extra?: unknown): unknown | null {
  const normalized =
    decision === "accept" || decision === "acceptForSession" || decision === "decline" || decision === "cancel"
      ? decision
      : null;
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      if (!normalized) return null;
      return { decision: normalized };
    case "applyPatchApproval":
    case "execCommandApproval":
      return {
        decision:
          decision === "accept" || decision === "acceptForSession"
            ? "approved"
            : decision === "cancel"
              ? "abort"
              : "denied",
      };
    case "item/permissions/requestApproval":
      return decision === "accept" || decision === "acceptForSession"
        ? { permissions: (extra as object) ?? {}, scope: decision === "acceptForSession" ? "session" : "turn" }
        : { permissions: {}, scope: "turn" };
    case "item/tool/requestUserInput": {
      const answers = (extra as { answers?: Record<string, unknown> } | undefined)?.answers ?? {};
      return { answers };
    }
    case "mcpServer/elicitation/request": {
      // MCP elicitation uses an action/content envelope, not the answers map.
      const action = decision === "accept" ? "accept" : decision === "cancel" ? "cancel" : "decline";
      const content = (extra as { content?: unknown } | undefined)?.content ?? null;
      return action === "accept" ? { action, content } : { action, content: null };
    }
    default:
      return null;
  }
}
