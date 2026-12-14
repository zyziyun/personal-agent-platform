import type { BrowserTask } from "../../browser/tabs.js";
import type { DispatchTimingSink } from "../dispatchTiming.js";
import type { CodexModel, SandboxAccount } from "../sandboxCodex.js";
import { t } from "../../i18n/index.js";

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
export const ITEM_LIFECYCLE_METHODS = new Set(["item/started", "item/completed"]);

/** Budget for the earlier conversation carried into a turn that switches harness. */
export const PRIOR_CONTEXT_MAX_CHARS = 24_000;
/** Per exchange, so one long answer cannot use up the whole budget. */
export const PRIOR_REQUEST_CHARS = 2_000;
export const PRIOR_ANSWER_CHARS = 6_000;

export const DELTA_METHODS = new Set([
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

export const APPROVAL_TIMEOUT_MS = 15 * 60_000;
/**
 * A turn asked to stop that never reports back gives up its slot after this
 * long, as `unknown`. Only after a stop: a running turn may legitimately wait
 * much longer (for a person to sign in, say), so there is no overall timeout.
 */
export const STOP_GRACE_MS = 2 * 60_000;
/**
 * A long-lived session (the voice gadget's) is compacted in the background once it
 * has been quiet this long after a turn that left its context at least this full,
 * so the next message neither waits for Codex's own compaction nor runs near the limit.
 */
export const COMPACT_CONTEXT_RATIO = 0.8;
export const COMPACT_IDLE_MS = 3 * 60_000;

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

export function extractDeltaText(params: Record<string, unknown>): string {
  const candidates = ["delta", "text", "output", "chunk"];
  for (const key of candidates) {
    const v = params[key];
    if (typeof v === "string" && v.length) return v;
  }
  return "";
}

/** What an approval nobody answered gets: a refusal in the shape its method expects. */
export function defaultDeny(method: string): unknown {
  // Legacy approval methods use ReviewDecision values, not the v2 accept/decline set.
  if (method === "applyPatchApproval" || method === "execCommandApproval") return { decision: "denied" };
  if (method === "item/tool/requestUserInput") return { answers: {} };
  if (method === "mcpServer/elicitation/request") return { action: "decline", content: null };
  if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  return { decision: "decline" };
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
