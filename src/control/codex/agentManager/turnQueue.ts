import { randomId } from "../../auth/passwords.js";
import { t } from "../../i18n/index.js";
import {
  TurnConflictError,
  TurnInputUnsupportedError,
  TurnOutcomeUnknownError,
  type ActiveTurn,
  type SubmitTurnInput,
  type TurnRow,
} from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { TurnSettings } from "./settings.js";
import type { TurnRunner } from "./turnRunner.js";

/**
 * The turn queue and its concurrency: an idempotent submit, then a pump that
 * fills every free slot, at most one turn per conversation and `capacity` in
 * all, and lets each slot go when its turn ends.
 */
export class TurnQueue {
  /** The account's gateway tools changed since its Codex started (a device linked or removed). */
  #toolsChanged = false;
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly settings: TurnSettings,
    private readonly runner: TurnRunner,
  ) {}

  /**
   * Idempotent submit: repeating the same clientMessageId returns the existing
   * turn instead of starting a second run.
   */
  submitTurn(input: SubmitTurnInput): { turn: TurnRow; duplicate: boolean } {
    const existing = this.store.db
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

    const conversation = this.store.getConversation(input.conversationId);
    if (!conversation) throw new Error(t().agent.conversation.missing);
    if (conversation.archived) throw new Error(t().agent.conversation.archived);

    const now = Date.now();
    const id = randomId("turn");
    const attachments = input.attachments ?? [];
    // Freeze the resolved model on the turn itself. A queued turn must keep the
    // model it was submitted with even if the owner changes the unified setting
    // (or another turn rewrites `conversations.model`) before it starts.
    const resolved = this.settings.resolveSubmitSettings(input);
    // The bridge model is text-only. Refuse an image here, with a clear message,
    // rather than letting Codex reject the turn remotely.
    const model = resolved.model ?? this.store.cfg.agent.defaultModel;
    if (attachments.some((a) => a.kind === "image") && this.store.bridge?.isTextOnly(model)) {
      throw new TurnInputUnsupportedError(t().agent.turn.textOnlyModel);
    }
    try {
      this.store.db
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
        const winner = this.store.db
          .prepare("SELECT * FROM turns WHERE client_message_id = ?")
          .get(input.clientMessageId) as unknown as TurnRow;
        return { turn: winner, duplicate: true };
      }
      throw err;
    }
    this.store.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, input.conversationId);
    // Persist the resolved model so the stored conversation state and the turn
    // that will run agree.
    this.store.db
      .prepare("UPDATE conversations SET model = ?, cwd = COALESCE(?, cwd) WHERE id = ?")
      .run(model, input.cwd ?? null, input.conversationId);
    this.eventLog.appendEvent(input.conversationId, id, "turn.queued", {
      turnId: id,
      clientMessageId: input.clientMessageId,
      text: input.text,
      attachments,
      model,
      effort: resolved.effort,
      cwd: input.cwd ?? null,
    });
    const turn = this.store.db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as unknown as TurnRow;
    this.pump();
    return { turn, duplicate: false };
  }

  /**
   * Next queued turn whose conversation is not already executing. FIFO by
   * creation time across all conversations, but a conversation that is already
   * running is skipped so it never runs two turns at once.
   */
  private nextEligibleQueuedTurn(): TurnRow | null {
    const rows = this.store.db
      .prepare("SELECT * FROM turns WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC")
      .all() as unknown as TurnRow[];
    for (const turn of rows) {
      if (this.store.activeTurns.has(turn.conversation_id) || this.store.compacting.has(turn.conversation_id)) continue;
      return turn;
    }
    return null;
  }

  /**
   * Fill every free execution slot, then return. Each started turn releases its
   * slot and wakes the pump again from its own completion handler, so queued
   * work is picked up as soon as any slot frees.
   */
  pump(): void {
    for (;;) {
      if (this.store.activeTurns.size >= this.store.capacity) break;
      const turn = this.nextEligibleQueuedTurn();
      if (!turn) break;
      const ctx: ActiveTurn = {
        conversationId: turn.conversation_id,
        turnId: turn.id,
        codexTurnId: null,
        threadId: null,
      };
      // Reserve the conversation slot synchronously before any await so a later
      // pump pass (or a concurrent submit) cannot start a second turn for it.
      this.store.activeTurns.set(turn.conversation_id, ctx);
      // Protect the sandbox browser for the whole turn. The reservation is
      // synchronous and taken here, before the first await, so an idle timer can
      // never release a Chromium this turn is about to use - even while the turn
      // is still starting, waiting on an approval, or being cancelled. The release
      // runs in the turn's own `finally`, so a thrown error, an interrupt or a
      // connection loss cannot leak the hold.
      let releaseBrowser: () => void;
      try {
        releaseBrowser = this.store.browser ? this.store.browser.reserveTurn() : () => {};
      } catch (err) {
        // A reservation that throws (e.g. the lifecycle was shut down) must not
        // strand the conversation slot: undo it synchronously and report the turn.
        const message = err instanceof Error ? err.message : String(err);
        this.store.activeTurns.delete(turn.conversation_id);
        this.runner.failTurn(turn, message);
        this.store.db
          .prepare("UPDATE conversations SET status = 'idle', updated_at = ? WHERE id = ?")
          .run(Date.now(), turn.conversation_id);
        continue;
      }
      this.track(turn, this.runner.runTurn(turn, ctx), releaseBrowser);
    }
  }

  /** A turn's run to its end: its outcome recorded, then its tabs, browser hold and slot let go. */
  track(turn: TurnRow, run: Promise<void>, releaseBrowser: () => void): void {
    void run
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.store.lastError = message;
        if (err instanceof TurnOutcomeUnknownError) {
          this.runner.markTurnUnknown(turn, message);
        } else {
          this.runner.failTurn(turn, message);
        }
      })
      .finally(() => {
        // The task's tabs are marked finished (kept for a follow-up, destroyed on
        // demand) before its browser hold ends.
        const finishing = this.store.tabs
          ? this.store.tabs
              .finish(turn.conversation_id)
              .catch((err) => this.store.log.warn("tab finish failed", { error: String(err) }))
          : Promise.resolve();
        void finishing.finally(releaseBrowser);
        this.store.activeTurns.delete(turn.conversation_id);
        this.store.db
          .prepare("UPDATE conversations SET status = 'idle', updated_at = ? WHERE id = ?")
          .run(Date.now(), turn.conversation_id);
        this.restartForTools();
        this.pump();
      });
  }

  /**
   * The account's gateway tools changed (a device linked or removed). Codex allows
   * only the tool servers its policy listed when it started, so a new one stays
   * disabled until it starts again: that happens as soon as no other turn runs.
   */
  reloadTools(): void {
    this.#toolsChanged = true;
    this.restartForTools();
  }

  /** Restart Codex for changed tools when no turn but `starting` (about to begin) runs on it. */
  restartForTools(starting?: string): void {
    if (!(this.#toolsChanged || this.store.codex.stale) || this.store.compacting.size) return;
    if ([...this.store.activeTurns.keys()].some((id) => id !== starting)) return;
    if (this.store.codex.restartIdle?.() !== false) this.#toolsChanged = false;
  }
}
