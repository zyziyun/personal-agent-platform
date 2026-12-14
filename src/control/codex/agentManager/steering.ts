import { t } from "../../i18n/index.js";
import { parseAttachments, type TurnAttachment, type TurnRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { TurnCompletions } from "./completions.js";

/** Steer and interrupt: more input for a queued or running turn, and an honest stop at each stage. */
export class Steering {
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly completions: TurnCompletions,
  ) {}

  /** Append to the queued input or steer the exact active Codex turn. */
  async appendTurnInput(
    conversationId: string,
    localTurnId: string,
    text: string,
    attachments: TurnAttachment[],
    requiresBrowser = false,
  ): Promise<"accepted" | "starting" | "not_active" | "browser_unavailable"> {
    const turn = this.store.db
      .prepare("SELECT * FROM turns WHERE id=? AND conversation_id=?")
      .get(localTurnId, conversationId) as unknown as TurnRow | undefined;
    if (!turn || !["queued", "running"].includes(turn.status)) return "not_active";
    if (turn.status === "queued") {
      this.store.db
        .prepare("UPDATE turns SET input_text=?,attachments_json=?,browser_required=MAX(browser_required,?) WHERE id=?")
        .run(
          `${turn.input_text}\n\n${text}`,
          JSON.stringify([...parseAttachments(turn.attachments_json), ...attachments]),
          requiresBrowser ? 1 : 0,
          turn.id,
        );
    } else {
      const conversation = this.store.getConversation(conversationId);
      if (!turn.codex_turn_id || !conversation?.codex_thread_id) return "starting";
      if (!this.store.codex.steerTurn) throw new Error("This executor cannot take additions while a turn runs");
      if (requiresBrowser && turn.browser_required === 0) {
        try {
          await this.store.browser?.ready();
          await this.store.tabs?.ensure();
        } catch {
          return "browser_unavailable";
        }
        // The original task can finish or be stopped during recovery. Never
        // steer stale work or grant browser access before recovery is proven.
        const current = this.store.db.prepare("SELECT status,cancel_requested FROM turns WHERE id=?").get(turn.id) as {
          status: string;
          cancel_requested: number;
        };
        if (current.status !== "running" || current.cancel_requested) return "not_active";
        this.store.db.prepare("UPDATE turns SET browser_required=1 WHERE id=?").run(turn.id);
      }
      await this.store.codex.steerTurn({
        threadId: conversation.codex_thread_id,
        expectedTurnId: turn.codex_turn_id,
        text,
        attachments,
      });
    }
    this.eventLog.appendEvent(conversationId, turn.id, "turn.input_appended", { text, attachments });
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
    const queued = this.store.db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? AND status = 'queued' ORDER BY created_at ASC LIMIT 1")
      .get(conversationId) as unknown as TurnRow | undefined;
    if (queued) {
      const res = this.store.db
        .prepare(
          "UPDATE turns SET status = 'interrupted', error = ?, completed_at = ? WHERE id = ? AND status = 'queued'",
        )
        .run(t().agent.stop.queuedCancelled, Date.now(), queued.id);
      if (res.changes === 1) {
        this.eventLog.appendEvent(conversationId, queued.id, "turn.cancelled", { turnId: queued.id, stage: "queued" });
        return { ok: true, status: "queued", message: t().agent.stop.queued };
      }
    }

    const running = this.store.db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1")
      .get(conversationId) as unknown as TurnRow | undefined;
    if (!running) {
      return { ok: false, status: "none", message: t().agent.stop.none };
    }

    const conversation = this.store.getConversation(conversationId);
    if (running.codex_turn_id && conversation?.codex_thread_id) {
      // Armed before the request: a stop that is lost or never answered still frees the slot.
      this.completions.armStopGrace(running.codex_turn_id);
      try {
        await this.store.codex.interrupt(conversation.codex_thread_id, running.codex_turn_id);
      } catch (err) {
        this.store.log.warn("interrupt not delivered", { error: String(err) });
        this.eventLog.appendEvent(conversationId, running.id, "turn.interrupt_requested", {
          turnId: running.id,
          stage: "running",
          delivered: false,
        });
        return { ok: true, status: "running", message: t().agent.stop.notDelivered };
      }
      this.eventLog.appendEvent(conversationId, running.id, "turn.interrupt_requested", {
        turnId: running.id,
        stage: "running",
      });
      return { ok: true, status: "running", message: t().agent.stop.requested };
    }

    this.store.db.prepare("UPDATE turns SET cancel_requested = 1 WHERE id = ? AND status = 'running'").run(running.id);
    this.eventLog.appendEvent(conversationId, running.id, "turn.interrupt_requested", {
      turnId: running.id,
      stage: "starting",
    });
    return { ok: true, status: "starting", message: t().agent.stop.starting };
  }
}
