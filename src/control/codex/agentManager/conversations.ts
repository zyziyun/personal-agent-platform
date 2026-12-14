import { randomId } from "../../auth/passwords.js";
import { DEFAULT_CONVERSATION_TITLE, TITLE_UPDATED_EVENT } from "../conversationTitle.js";
import { normalizeConversationTitle, type ConversationRow, type TurnRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/** Conversation rows: the sidebar list, create, rename, archive and restore, and a conversation's turns. */
export class Conversations {
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
  ) {}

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
    const rows = this.store.db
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

  createConversation(
    opts: { ownerId?: string; title?: string; model?: string | null; cwd?: string | null } = {},
  ): ConversationRow {
    const now = Date.now();
    const id = randomId("conv");
    const requested = (opts.title ?? "").trim();
    const title = requested || DEFAULT_CONVERSATION_TITLE;
    this.store.db
      .prepare(
        "INSERT INTO conversations (id, owner_id, title, model, cwd, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)",
      )
      .run(
        id,
        opts.ownerId ?? OWNER_USER_ID,
        title,
        opts.model ?? null,
        opts.cwd ?? this.store.cfg.sandbox.containerWorkspaceDir,
        now,
        now,
      );
    this.eventLog.appendEvent(id, null, "conversation.created", { title });
    return this.store.getConversation(id)!;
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
    const existing = this.store.getConversation(id);
    if (!existing) return { renamed: false, conflict: false };
    // Only an active blank default competes for the single default slot; an
    // archived blank stays recoverable and is guarded on restore instead.
    if (existing.archived === 0 && nextTitle === DEFAULT_CONVERSATION_TITLE) {
      const turns = this.store.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id = ?").get(id) as {
        n: number;
      };
      if (turns.n === 0) {
        const other = this.store.db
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
      this.store.db.prepare("UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?").run(nextTitle, now, id)
        .changes > 0;
    if (changed) this.eventLog.appendEvent(id, null, TITLE_UPDATED_EVENT, { title: nextTitle });
    return { renamed: changed, conflict: false };
  }

  archiveConversation(id: string, archived = true): boolean {
    const res = this.store.db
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
    const conversation = this.store.getConversation(id);
    if (!conversation) return { restored: false, conflict: false };
    if (conversation.archived && conversation.title === DEFAULT_CONVERSATION_TITLE) {
      const turns = this.store.db.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id = ?").get(id) as {
        n: number;
      };
      if (turns.n === 0) {
        const other = this.store.db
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
      const existing = this.store.db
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
    return this.store.db
      .prepare("SELECT * FROM turns WHERE conversation_id = ? ORDER BY created_at ASC")
      .all(conversationId) as unknown as TurnRow[];
  }
}
