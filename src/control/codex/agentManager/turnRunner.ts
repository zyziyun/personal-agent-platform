import { isMember } from "../../auth/policy.js";
import { JsonRpcTimeoutError } from "../jsonrpc.js";
import { CHATGPT_PROVIDER_ID } from "../../bridgeModel.js";
import { t } from "../../i18n/index.js";
import { parseAttachments, TurnOutcomeUnknownError, type ActiveTurn, type TurnRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { TurnSettings } from "./settings.js";
import type { ThreadPlanner } from "./threads.js";
import type { TurnCompletions } from "./completions.js";

/** One turn from its claim to its recorded end: the thread it runs in, the Codex turn, and how it finished. */
export class TurnRunner {
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly settings: TurnSettings,
    private readonly threads: ThreadPlanner,
    private readonly completions: TurnCompletions,
    /** Restarts Codex for changed tools when no turn but `starting` runs on it (TurnQueue). */
    private readonly restartForTools: (starting?: string) => void,
  ) {}

  async runTurn(turn: TurnRow, ctx: ActiveTurn): Promise<void> {
    const conversation = this.store.getConversation(turn.conversation_id);
    if (!conversation) throw new Error(t().agent.conversation.missing);
    // Validate at claim time too, in case it was interrupted concurrently.
    const claimed = this.store.db
      .prepare("UPDATE turns SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'")
      .run(Date.now(), turn.id);
    if (claimed.changes !== 1) return;

    this.store.db
      .prepare("UPDATE conversations SET status = 'running', updated_at = ? WHERE id = ?")
      .run(Date.now(), conversation.id);
    this.eventLog.appendEvent(conversation.id, turn.id, "turn.started", { turnId: turn.id });
    // A container stopped for idleness starts again before anything uses it.
    await this.store.ensureSandbox();

    // The turn holds a browser lease already (reserved synchronously in TurnQueue.pump).
    // Only tasks whose frozen resource plan needs a browser wait for it.
    // Chat/file-only tasks must not depend on browser recovery. Legacy turns
    // retain the conservative default. Wait for a usable browser before executing: if Chromium was released for
    // idleness, this rebuilds it from the snapshot first.
    //
    // A ready() failure must NOT be papered over by starting the Codex turn: the
    // sandbox's own MCP/CLI browser tools reach Chromium directly and bypass this
    // proxy, so a turn that ran anyway could drive a browser we never confirmed.
    // The honest outcome is a failed turn with a fixed, secret-free message; the
    // slot and lease are released by TurnQueue.track's `finally`.
    if (this.store.browser && turn.browser_required !== 0) {
      try {
        await this.store.browser.ready();
        await this.store.tabs?.ensure();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.store.log.warn("browser unavailable at turn start", { error: message, turnId: turn.id });
        this.eventLog.appendEvent(conversation.id, turn.id, "turn.browser_unavailable", { turnId: turn.id, message });
        throw new Error(message);
      }
    }

    // Honour a stop that arrived while the browser was being rebuilt *before*
    // dispatching: starting a side-effecting Codex turn only to interrupt it
    // immediately is exactly the sequence the review flagged.
    if (this.turnCancelled(turn.id)) {
      this.store.db
        .prepare("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?")
        .run(Date.now(), turn.id);
      this.eventLog.appendEvent(conversation.id, turn.id, "turn.finished", { turnId: turn.id, status: "interrupted" });
      return;
    }

    // Prefer the model frozen on the turn at submit time. A turn queued before
    // the owner changed the unified setting (or before another turn rewrote
    // `conversations.model`) must still run the model it was accepted with.
    // Legacy rows without a frozen model fall back to the conversation, then the
    // configured default (never Codex's own gpt-6-astra default).
    const policy = isMember(this.store.db, conversation.owner_id) ? this.settings.memberTurnSettings(turn) : null;
    const model = policy?.model ?? turn.model ?? conversation.model ?? this.store.cfg.agent.defaultModel;
    if (policy) turn.effort = policy.effort;
    const { desiredProvider, currentProvider, startsFresh } = this.threads.threadPlan(conversation, model, turn.id);
    let inputText = startsFresh
      ? this.threads.withPriorContext(conversation.id, turn.id, turn.input_text)
      : turn.input_text;
    this.restartForTools(conversation.id);
    const { developerInstructions, browserTask } = this.threads.threadSettings(conversation);
    if (this.store.tabs && turn.browser_required === 0) {
      // Not required, but the agent may still browse: keep the tools reachable.
      await this.store.tabs
        .ensure()
        .catch((err) => this.store.log.debug("tab server unavailable", { error: String(err) }));
    }
    let threadId = startsFresh ? null : conversation.codex_thread_id;
    const startThread = async (switchedFrom: string | null) => {
      const started = await this.store.codex.startThread({
        developerInstructions,
        ...(browserTask ? { browserTask } : {}),
        cwd: conversation.cwd ?? undefined,
        model,
        ...(desiredProvider !== CHATGPT_PROVIDER_ID ? { modelProvider: desiredProvider } : {}),
      });
      this.store.db
        .prepare(
          "UPDATE conversations SET codex_thread_id = ?, model = COALESCE(model, ?), model_provider = ?, cwd = ? WHERE id = ?",
        )
        .run(started.threadId, started.model, desiredProvider, started.cwd, conversation.id);
      this.eventLog.appendEvent(conversation.id, turn.id, "thread.started", {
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
      this.threads.failedGatewayServers(conversation.id, threadId).length ||
      this.threads.lacksEnvServer(conversation.id, threadId)
    ) {
      // Codex only honours `modelProvider` when a thread is created, so an
      // existing conversation switching providers continues on a fork that keeps
      // the history. Resuming would silently stay on the old provider.
      // The same goes for a gateway tool server (pa_*) that failed to start on this
      // thread: Codex starts a thread's MCP servers once and never retries them there,
      // while a fork starts them again (a phone whose Mac was offline at that moment).
      // And for a thread that began before the account had the execution environments (or after
      // they were taken away): it keeps the tool servers it began with, a fork gets today's.
      const failed = this.threads.failedGatewayServers(conversation.id, threadId);
      const forked = await this.store.codex.forkThread(threadId, {
        developerInstructions,
        ...(browserTask ? { browserTask } : {}),
        model,
        // Same rule as the start branch: a ChatGPT thread is forked without a
        // `modelProvider`, so that path never names the provider explicitly.
        ...(desiredProvider !== CHATGPT_PROVIDER_ID ? { modelProvider: desiredProvider } : {}),
        ...(conversation.cwd ? { cwd: conversation.cwd } : {}),
      });
      threadId = forked.threadId;
      this.store.db
        .prepare("UPDATE conversations SET codex_thread_id = ?, model_provider = ?, cwd = ? WHERE id = ?")
        .run(threadId, desiredProvider, forked.cwd, conversation.id);
      if (desiredProvider !== currentProvider) {
        this.store.log.info("conversation switched provider by forking its thread", {
          conversationId: conversation.id,
          from: currentProvider,
          to: desiredProvider,
          model,
        });
      } else if (failed.length) {
        this.store.log.info("conversation forked its thread to start failed tools again", {
          conversationId: conversation.id,
          failed,
        });
      } else {
        this.store.log.info("conversation forked its thread to get today's tool servers", {
          conversationId: conversation.id,
        });
      }
      this.eventLog.appendEvent(conversation.id, turn.id, "thread.started", {
        threadId,
        model: forked.model,
        cwd: forked.cwd,
        modelProvider: desiredProvider,
        forkedFrom: conversation.codex_thread_id,
      });
    } else {
      try {
        if (browserTask) await this.store.codex.resumeThread(threadId, developerInstructions, browserTask);
        else await this.store.codex.resumeThread(threadId, developerInstructions);
      } catch (err) {
        // A thread whose first turn never ran has nothing on disk to resume ("no rollout found for thread id"):
        // every later turn would fail the same way, so the conversation goes on in a new thread with its earlier requests and answers.
        if (!/no rollout found/i.test(err instanceof Error ? err.message : String(err))) throw err;
        this.store.log.warn("conversation thread has no rollout; starting a new one", {
          conversationId: conversation.id,
          threadId,
        });
        threadId = await startThread(threadId);
        inputText = this.threads.withPriorContext(conversation.id, turn.id, turn.input_text);
      }
    }
    // Route later notifications for this thread back to this exact turn even
    // while several conversations are executing at once.
    ctx.threadId = threadId;

    const generation = this.completions.generation;
    let codexTurnId: string;
    try {
      codexTurnId = await this.store.codex.startTurn({
        threadId,
        text: inputText,
        attachments: parseAttachments(turn.attachments_json),
        model,
        effort: turn.effort,
        clientUserMessageId: turn.client_message_id,
        summary: this.store.cfg.agent.reasoningSummary,
      });
    } catch (err) {
      // The turn may already have been accepted by Codex before the transport
      // failed, or before the request timed out: unknown, not a clean failure.
      // Only a definite rejection (an error answer) means it never started.
      if (this.completions.generation !== generation || !this.store.codex.ready || err instanceof JsonRpcTimeoutError) {
        throw new TurnOutcomeUnknownError(t().agent.turn.startConnectionLost);
      }
      throw err;
    }
    ctx.codexTurnId = codexTurnId;
    this.store.db.prepare("UPDATE turns SET codex_turn_id = ? WHERE id = ?").run(codexTurnId, turn.id);
    // `bridged`: a restart of the control plane would not cut this turn off (deploy/pa.mjs busy reads it).
    this.eventLog.appendEvent(conversation.id, turn.id, "turn.codex_started", {
      turnId: turn.id,
      codexTurnId,
      bridged: this.store.codex.reattaches === true,
    });

    // A stop request that arrived while we were still starting has to be honoured
    // now that a Codex turn id exists.
    const cancelRow = this.store.db
      .prepare("SELECT cancel_requested FROM turns WHERE id = ?")
      .get(turn.id) as unknown as { cancel_requested: number } | undefined;
    if (cancelRow?.cancel_requested) {
      this.completions.armStopGrace(codexTurnId);
      try {
        await this.store.codex.interrupt(threadId, codexTurnId);
      } catch (err) {
        this.store.log.warn("deferred interrupt failed", { error: String(err) });
      }
    }

    await this.settleTurn(turn, conversation.id, codexTurnId, this.completions.waitForTurn(codexTurnId, generation));
  }

  /** Record how a started Codex turn ended, once `outcome` says. */
  async settleTurn(
    turn: TurnRow,
    conversationId: string,
    codexTurnId: string,
    outcome: Promise<string>,
  ): Promise<void> {
    const status = await outcome;
    const reason = this.completions.settled(codexTurnId);
    this.eventLog.flushDeltas();
    if (status === "completed") {
      this.store.db
        .prepare("UPDATE turns SET status = 'completed', completed_at = ? WHERE id = ?")
        .run(Date.now(), turn.id);
      this.eventLog.appendEvent(conversationId, turn.id, "turn.finished", { turnId: turn.id, status: "completed" });
    } else if (status === "interrupted") {
      this.store.db
        .prepare("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?")
        .run(Date.now(), turn.id);
      this.eventLog.appendEvent(conversationId, turn.id, "turn.finished", { turnId: turn.id, status: "interrupted" });
    } else if (status === "unknown") {
      const cause = reason ?? t().agent.turn.connectionLost;
      this.store.db
        .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
        .run(t().agent.turn.outcomeUnknown(cause), Date.now(), turn.id);
      this.eventLog.appendEvent(conversationId, turn.id, "turn.finished", {
        turnId: turn.id,
        status: "unknown",
        message: t().agent.turn.outcomeUnknownNotice(cause),
      });
    } else {
      this.failTurn(turn, reason ? t().agent.turn.failed(reason) : t().agent.turn.codexEnded(status));
    }
  }

  /** True when a stop was requested for this turn before it was dispatched. */
  private turnCancelled(turnId: string): boolean {
    const row = this.store.db.prepare("SELECT cancel_requested FROM turns WHERE id = ?").get(turnId) as unknown as
      { cancel_requested: number } | undefined;
    return Boolean(row?.cancel_requested);
  }

  markTurnUnknown(turn: TurnRow, message: string): void {
    this.store.db
      .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
      .run(message, Date.now(), turn.id);
    this.eventLog.appendEvent(turn.conversation_id, turn.id, "turn.finished", {
      turnId: turn.id,
      status: "unknown",
      message: t().agent.turn.checkSandbox(message),
    });
  }

  failTurn(turn: TurnRow, message: string): void {
    this.store.db
      .prepare("UPDATE turns SET status = 'failed', error = ?, completed_at = ? WHERE id = ?")
      .run(message, Date.now(), turn.id);
    this.eventLog.appendEvent(turn.conversation_id, turn.id, "turn.failed", { turnId: turn.id, message });
  }
}
