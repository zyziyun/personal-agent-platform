import type { ActiveTurn } from "./shared.js";
import type { AgentStore } from "./store.js";

/** Which conversation and turn an inbound Codex notification or request belongs to, if any. */
export class TurnRouter {
  constructor(private readonly store: AgentStore) {}

  /**
   * Local turn id for a Codex turn id, or null when it is not ours. A turn given up as unknown
   * while Codex went on with it can be followed by a resumed turn that Codex joined to the same
   * Codex turn: the latest one is the live one.
   */
  private localTurnId(codexTurnId: string | undefined): string | null {
    if (!codexTurnId) return null;
    const row = this.store.db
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
  routeContext(params: Record<string, unknown>): { conversationId: string; turnId: string | null } | null {
    const threadId = typeof params.threadId === "string" && params.threadId ? params.threadId : undefined;
    const codexTurnId = typeof params.turnId === "string" && params.turnId ? params.turnId : undefined;

    if (threadId) {
      const row = this.store.db.prepare("SELECT id FROM conversations WHERE codex_thread_id = ?").get(threadId) as
        { id: string } | undefined;
      // An unknown thread is never attributed to whatever turn happens to be
      // active: that is also how an isolated auxiliary (dispatcher) thread stays
      // isolated.
      if (!row?.id) return null;
      const conversationId = row.id;
      const active = this.store.activeTurns.get(conversationId);
      if (codexTurnId) {
        const local = this.localTurnId(codexTurnId);
        if (local) {
          const owner = this.store.db.prepare("SELECT conversation_id FROM turns WHERE id = ?").get(local) as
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

    const local = this.localTurnId(codexTurnId);
    if (local) {
      const row = this.store.db.prepare("SELECT conversation_id FROM turns WHERE id = ?").get(local) as
        { conversation_id: string } | undefined;
      if (row) {
        const active = this.store.activeTurns.get(row.conversation_id);
        if (active?.codexTurnId && active.codexTurnId !== codexTurnId) return null;
        return { conversationId: row.conversation_id, turnId: local };
      }
    }
    // No usable identity at all: only an unambiguous single active turn can
    // claim the event. A turn id that contradicts that turn is dropped.
    if (this.store.activeTurns.size === 1) {
      const only = this.store.activeTurns.values().next().value as ActiveTurn;
      if (codexTurnId && only.codexTurnId && only.codexTurnId !== codexTurnId) return null;
      return { conversationId: only.conversationId, turnId: only.turnId };
    }
    return null;
  }
}
