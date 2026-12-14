import { EventEmitter } from "node:events";
import type { Db } from "../db.js";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { BridgeModel } from "../bridgeModel.js";
import type { ClaudeCodeHarness } from "../claudeCode.js";
import type { TabServerLike } from "../browser/tabs.js";
import type { AutoEffort } from "../tasks/effort.js";
import type { AgentSettings, SettingsValidation, ValidatableModel } from "../settings.js";
import {
  COMPACT_IDLE_MS,
  STOP_GRACE_MS,
  type AgentEvent,
  type AgentStatus,
  type BrowserGateLike,
  type CodexSessionLike,
  type ConversationRow,
  type PendingRequestRow,
  type SubmitTurnInput,
  type TurnAttachment,
  type TurnRow,
} from "./agentManager/shared.js";
import { AgentStore } from "./agentManager/store.js";
import { EventLog } from "./agentManager/eventLog.js";
import { Housekeeping } from "./agentManager/housekeeping.js";
import { Conversations } from "./agentManager/conversations.js";
import { TurnSettings } from "./agentManager/settings.js";
import { ThreadPlanner } from "./agentManager/threads.js";
import { TurnCompletions } from "./agentManager/completions.js";
import { IdleCompactor } from "./agentManager/compaction.js";
import { TurnRunner } from "./agentManager/turnRunner.js";
import { TurnQueue } from "./agentManager/turnQueue.js";
import { Steering } from "./agentManager/steering.js";
import { TurnRouter } from "./agentManager/routing.js";
import { NotificationHandler } from "./agentManager/notifications.js";
import { Approvals } from "./agentManager/approvals.js";
import { BridgeReconnect } from "./agentManager/reconnect.js";

export {
  buildApprovalResponse,
  CONVERSATION_TITLE_MAX_CHARS,
  InvalidConversationTitleError,
  LEGACY_DEFAULT_MODEL,
  MODEL_MIGRATION_KEY,
  normalizeConversationTitle,
  parseAttachments,
  TurnConflictError,
  TurnInputUnsupportedError,
  TurnOutcomeUnknownError,
  type ActiveTurn,
  type AgentEvent,
  type AgentStatus,
  type BrowserGateLike,
  type CodexSessionLike,
  type ConversationRow,
  type PendingRequestRow,
  type SubmitTurnInput,
  type TurnAttachment,
  type TurnRow,
} from "./agentManager/shared.js";

/**
 * Owns conversation persistence, the sandbox execution queue, the streamed
 * event log and the approval lifecycle. Browser disconnects never affect
 * execution: events are written to SQLite first and streamed to whoever is
 * connected.
 *
 * The manager is the one object the rest of the control plane holds. It builds
 * the collaborators under ./agentManager around one AgentStore, hands each only
 * what it uses, wires the sandbox Codex callbacks to them, and passes each
 * public call on.
 */
export class AgentManager {
  readonly events = new EventEmitter();
  #store: AgentStore;
  #eventLog: EventLog;
  #housekeeping: Housekeeping;
  #conversations: Conversations;
  #settings: TurnSettings;
  #threads: ThreadPlanner;
  #completions: TurnCompletions;
  #compactor: IdleCompactor;
  #runner: TurnRunner;
  #queue: TurnQueue;
  #steering: Steering;
  #router: TurnRouter;
  #notifications: NotificationHandler;
  #approvals: Approvals;
  #reconnect: BridgeReconnect;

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
    const store = (this.#store = new AgentStore(
      deps.db,
      deps.cfg,
      deps.log.child("agent"),
      deps.codex,
      deps.browser ?? null,
      deps.bridge ?? null,
      deps.claudeCode ?? null,
      deps.tabs ?? null,
    ));
    const pump = () => this.#queue.pump();
    this.#eventLog = new EventLog(deps.db, this.events);
    this.#housekeeping = new Housekeeping(store);
    this.#conversations = new Conversations(store, this.#eventLog);
    this.#settings = new TurnSettings(store);
    this.#threads = new ThreadPlanner(store, this.#settings);
    this.#completions = new TurnCompletions(store, deps.stopGraceMs ?? STOP_GRACE_MS);
    this.#compactor = new IdleCompactor(
      store,
      this.#eventLog,
      this.#threads,
      deps.compactIdleMs ?? COMPACT_IDLE_MS,
      pump,
    );
    this.#runner = new TurnRunner(store, this.#eventLog, this.#settings, this.#threads, this.#completions, (starting) =>
      this.#queue.restartForTools(starting),
    );
    this.#queue = new TurnQueue(store, this.#eventLog, this.#settings, this.#runner);
    this.#steering = new Steering(store, this.#eventLog, this.#completions);
    this.#router = new TurnRouter(store);
    this.#notifications = new NotificationHandler(this.#eventLog, this.#router, this.#completions, this.#compactor);
    this.#approvals = new Approvals(store, this.#eventLog, this.#router);
    this.#reconnect = new BridgeReconnect(
      store,
      this.#eventLog,
      this.#completions,
      this.#queue,
      this.#runner,
      this.#approvals,
    );
    this.events.setMaxListeners(0);
  }

  /** `cold`: the sandbox is known to be stopped, so nothing is asked of it yet. */
  async init(opts: { cold?: boolean } = {}): Promise<void> {
    const carryOn = this.#reconnect.reconcileInterrupted(Boolean(opts.cold));
    this.#housekeeping.migrateLegacyDefaultModel();
    this.#housekeeping.backfillTurnModels();
    this.#housekeeping.archiveDuplicateBlankConversations();
    const codex = this.#store.codex;
    codex.onNotification((method, params) => this.#notifications.handleNotification(method, params));
    codex.onServerRequest((id, method, params) => this.#approvals.handleServerRequest(id, method, params));
    codex.onClosed((reason) => this.#reconnect.handleCodexClosed(reason));
    if (carryOn.length) this.#reconnect.carryOn(carryOn);
    // Resume queue processing if the previous process died mid-queue.
    this.#queue.pump();
    // Prime the model catalog so a submit can re-validate a stored effort without
    // the user having to open the config page first. Best-effort: a cold sandbox
    // simply leaves the cache empty and the stored value is kept as-is.
    if (!opts.cold) void this.refreshModelCatalog();
  }

  // ---------------------------------------------------------------- events

  listEvents(conversationId: string, sinceId = 0, limit = 2000, beforeId = Number.MAX_SAFE_INTEGER): AgentEvent[] {
    return this.#eventLog.listEvents(conversationId, sinceId, limit, beforeId);
  }

  /** The latest events before `beforeId`, widened back to the start of the oldest turn they touch. */
  listEventsTail(
    conversationId: string,
    beforeId = Number.MAX_SAFE_INTEGER,
    limit = 200,
  ): { events: AgentEvent[]; more: boolean } {
    return this.#eventLog.listEventsTail(conversationId, beforeId, limit);
  }

  /** The phone, browser and Mac tool calls a conversation started, newest first, read lazily. */
  deviceToolCalls(conversationId: string): Generator<{ server?: string; tool?: string }> {
    return this.#eventLog.deviceToolCalls(conversationId);
  }

  // --------------------------------------------------------- conversations

  listConversations(includeArchived = false): Array<ConversationRow & { turnCount: number }> {
    return this.#conversations.listConversations(includeArchived);
  }

  /** The account whose conversation an approval request belongs to; null for an unknown request. */
  requestOwner(requestId: string): string | null {
    return this.#approvals.requestOwner(requestId);
  }

  getConversation(id: string): ConversationRow | null {
    return this.#store.getConversation(id);
  }

  createConversation(
    opts: { ownerId?: string; title?: string; model?: string | null; cwd?: string | null } = {},
  ): ConversationRow {
    return this.#conversations.createConversation(opts);
  }

  renameConversation(id: string, title: string): { renamed: boolean; conflict: boolean } {
    return this.#conversations.renameConversation(id, title);
  }

  archiveConversation(id: string, archived = true): boolean {
    return this.#conversations.archiveConversation(id, archived);
  }

  restoreConversation(id: string): { restored: boolean; conflict: boolean } {
    return this.#conversations.restoreConversation(id);
  }

  getOrCreateConversation(opts: { title?: string; model?: string | null; cwd?: string | null } = {}): {
    conversation: ConversationRow;
    reused: boolean;
  } {
    return this.#conversations.getOrCreateConversation(opts);
  }

  listTurns(conversationId: string): TurnRow[] {
    return this.#conversations.listTurns(conversationId);
  }

  // -------------------------------------------------------------- settings

  agentSettings(): AgentSettings {
    return this.#settings.agentSettings();
  }

  saveAgentSettings(input: { model?: unknown; effort?: unknown }, models: ValidatableModel[]): SettingsValidation {
    return this.#settings.saveAgentSettings(input, models);
  }

  memberSettings(): { model: string; effort: string } {
    return this.#settings.memberSettings();
  }

  scheduleSettings(
    ownerId: string,
    input: SubmitTurnInput,
  ): { model: string; effort: string | null; auto: AutoEffort | null } {
    return this.#settings.scheduleSettings(ownerId, input);
  }

  autoEffort(ownerId: string, model: string | null): AutoEffort | null {
    return this.#settings.autoEffort(ownerId, model);
  }

  resolveSubmitSettings(input: SubmitTurnInput): { model: string; effort: string | null } {
    return this.#settings.resolveSubmitSettings(input);
  }

  listModels() {
    return this.#settings.listModels();
  }

  refreshModelCatalog(): Promise<void> {
    return this.#settings.refreshModelCatalog();
  }

  // ---------------------------------------------------------------- turns

  /** Idempotent submit: repeating the same clientMessageId returns the existing turn. */
  submitTurn(input: SubmitTurnInput): { turn: TurnRow; duplicate: boolean } {
    return this.#queue.submitTurn(input);
  }

  /** The account's gateway tools changed; Codex restarts for them as soon as no other turn runs. */
  reloadTools(): void {
    this.#queue.reloadTools();
  }

  compactWhenIdle(conversationId: string): void {
    this.#compactor.compactWhenIdle(conversationId);
  }

  turnsInThread(conversationId: string, frozenModel: string | null): Set<string> {
    return this.#threads.turnsInThread(conversationId, frozenModel);
  }

  /** Append to the queued input or steer the exact active Codex turn. */
  appendTurnInput(
    conversationId: string,
    localTurnId: string,
    text: string,
    attachments: TurnAttachment[],
    requiresBrowser = false,
  ): Promise<"accepted" | "starting" | "not_active" | "browser_unavailable"> {
    return this.#steering.appendTurnInput(conversationId, localTurnId, text, attachments, requiresBrowser);
  }

  /** Stop the newest queued or running turn for a conversation. */
  interrupt(
    conversationId: string,
  ): Promise<{ ok: boolean; status: "queued" | "running" | "starting" | "none"; message: string }> {
    return this.#steering.interrupt(conversationId);
  }

  // ------------------------------------------------------------ approvals

  listPendingRequests(conversationId?: string): PendingRequestRow[] {
    return this.#approvals.listPendingRequests(conversationId);
  }

  respondToRequest(requestId: string, decision: string, extra?: unknown): { ok: boolean; message: string } {
    return this.#approvals.respondToRequest(requestId, decision, extra);
  }

  // --------------------------------------------------------------- status

  async status(): Promise<AgentStatus> {
    const store = this.#store;
    const queued = (store.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE status = 'queued'").get() as { n: number })
      .n;
    const account = store.codex.account;
    const active = [...store.activeTurns.values()];
    const first = active[0] ?? null;
    return {
      sessionReady: store.codex.ready,
      account,
      activeTurnId: first?.turnId ?? null,
      activeConversationId: first?.conversationId ?? null,
      activeTurns: active.map((a) => ({
        conversationId: a.conversationId,
        turnId: a.turnId,
        codexTurnId: a.codexTurnId,
        threadId: a.threadId,
      })),
      capacity: store.capacity,
      queuedTurns: queued,
      compacting: store.compacting.size,
      lastError: store.codex.lastError ?? store.lastError,
    };
  }

  async ensureSession(): Promise<void> {
    await this.#store.codex.start();
  }

  setSandboxGate(gate: () => Promise<void>): void {
    this.#store.sandboxGate = gate;
  }

  /** Bring a sandbox stopped for idleness back before using it; immediate otherwise. */
  async ensureSandbox(): Promise<void> {
    await this.#store.ensureSandbox();
  }

  shutdown(): void {
    this.#eventLog.flushDeltas();
    this.#compactor.close();
    this.#approvals.close();
    this.#store.codex.close();
  }
}
