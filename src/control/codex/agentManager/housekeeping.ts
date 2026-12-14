import { getMeta, setMeta } from "../../db.js";
import { DEFAULT_CONVERSATION_TITLE } from "../conversationTitle.js";
import { LEGACY_DEFAULT_MODEL, MODEL_MIGRATION_KEY } from "./shared.js";
import type { AgentStore } from "./store.js";

/** One-time and idempotent corrections of stored rows, run at init before any turn can be submitted. */
export class Housekeeping {
  constructor(private readonly store: AgentStore) {}

  /**
   * One-time correction of the previous default model.
   *
   * Runs before any turn can be submitted and is recorded in `meta`, so it never
   * runs twice: a model the user picks deliberately from now on (including
   * `gpt-5.5`) is respected forever. Only the `model` column changes — history,
   * threads and events are untouched.
   */
  migrateLegacyDefaultModel(): void {
    if (getMeta(this.store.db, MODEL_MIGRATION_KEY)) return;
    const target = this.store.cfg.agent.defaultModel;
    const res = this.store.db
      .prepare("UPDATE conversations SET model = ? WHERE model = ?")
      .run(target, LEGACY_DEFAULT_MODEL);
    setMeta(
      this.store.db,
      MODEL_MIGRATION_KEY,
      JSON.stringify({ from: LEGACY_DEFAULT_MODEL, to: target, changed: Number(res.changes), at: Date.now() }),
    );
    if (res.changes) {
      this.store.log.info("migrated conversations off the legacy default model", {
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
  backfillTurnModels(): void {
    const rows = this.store.db
      .prepare("SELECT id, conversation_id FROM turns WHERE model IS NULL")
      .all() as unknown as Array<{ id: string; conversation_id: string }>;
    if (!rows.length) return;
    const eventStmt = this.store.db.prepare(
      "SELECT payload FROM events WHERE conversation_id = ? AND turn_id = ? AND type = 'turn.queued' ORDER BY id ASC LIMIT 1",
    );
    const convStmt = this.store.db.prepare("SELECT model FROM conversations WHERE id = ?");
    const update = this.store.db.prepare("UPDATE turns SET model = ? WHERE id = ? AND model IS NULL");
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
    if (changed) this.store.log.info("backfilled frozen turn models", { turns: changed });
  }

  /**
   * Idempotent housekeeping: at most one active, zero-turn conversation may keep
   * the default "新会话" title. Older duplicates are archived (recoverable), never
   * deleted. A conversation with any message is never touched, and the newest
   * blank default (by created_at, then id) always survives.
   */
  archiveDuplicateBlankConversations(): void {
    const rows = this.store.db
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
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const stmt = this.store.db.prepare(
        "UPDATE conversations SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0",
      );
      for (const id of duplicates) stmt.run(now, id);
      this.store.db.exec("COMMIT");
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
    this.store.log.info("archived duplicate blank default conversations", {
      kept: rows[0]?.id ?? null,
      archived: duplicates.length,
    });
  }
}
