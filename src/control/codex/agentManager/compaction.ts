import { CLAUDE_CODE_PROVIDER_ID } from "../../claudeCode.js";
import { COMPACT_CONTEXT_RATIO } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { ThreadPlanner } from "./threads.js";

/** Compacts a long-lived session's thread in the background once it has gone quiet with a full context. */
export class IdleCompactor {
  /** Conversation -> share of the model's context window its last turn left in use. */
  #contextUse = new Map<string, number>();
  #compactTimers = new Map<string, NodeJS.Timeout>();
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly threads: ThreadPlanner,
    private readonly compactIdleMs: number,
    /** Wakes the turn queue: turns held behind a compaction may start. */
    private readonly pump: () => void,
  ) {}

  /** The share of the model's context window this conversation's last turn left in use. */
  noteContextUse(conversationId: string, used: number): void {
    this.#contextUse.set(conversationId, used);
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
    const timer = setTimeout(() => void this.compactIfIdle(conversationId, armedAt), this.compactIdleMs);
    timer.unref?.();
    this.#compactTimers.set(conversationId, timer);
  }

  private async compactIfIdle(conversationId: string, armedAt: number): Promise<void> {
    this.#compactTimers.delete(conversationId);
    const conversation = this.store.getConversation(conversationId);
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
      !this.store.codex.compactThread ||
      !this.store.codex.ready ||
      this.store.activeTurns.has(conversationId) ||
      this.store.compacting.has(conversationId)
    )
      return;
    // Quiet since the wait began: nothing waiting or running, and nothing sent meanwhile.
    const busy = this.store.db
      .prepare(
        "SELECT 1 FROM turns WHERE conversation_id = ? AND (status IN ('queued','running') OR created_at >= ?) LIMIT 1",
      )
      .get(conversationId, armedAt);
    if (busy) return;
    // Held like a running turn: a message that arrives now queues behind the compaction.
    this.store.compacting.add(conversationId);
    try {
      const { developerInstructions, browserTask } = this.threads.threadSettings(conversation);
      await this.store.codex.resumeThread(threadId, developerInstructions, browserTask);
      const status = await this.store.codex.compactThread(threadId);
      if (status === "completed") {
        this.#contextUse.delete(conversationId);
        // Its own events stay out of the conversation; this marks that earlier messages may now be summarized.
        this.eventLog.appendEvent(conversationId, null, "thread.compacted", { threadId });
      }
      this.store.log.info("idle session compacted", {
        conversationId,
        contextUsedPercent: Math.round(used * 100),
        status,
      });
    } catch (err) {
      this.store.log.warn("idle session compaction failed", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.store.compacting.delete(conversationId);
      this.pump();
    }
  }

  close(): void {
    for (const timer of this.#compactTimers.values()) clearTimeout(timer);
    this.#compactTimers.clear();
  }
}
