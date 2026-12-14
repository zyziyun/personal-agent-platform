import type { EventEmitter } from "node:events";
import type { Db } from "../../db.js";
import { extractDeltaText, type AgentEvent } from "./shared.js";

/**
 * The conversation event log. Every event is written to SQLite first and only
 * then emitted to whoever is connected, so a browser that reconnects replays
 * exactly what happened. Streamed text is buffered briefly and always written
 * ahead of the next non-delta event (AGENTS.md rule 7).
 */
export class EventLog {
  #deltaBuffers = new Map<
    string,
    { conversationId: string; turnId: string | null; itemId: string; kind: string; text: string }
  >();
  #deltaTimer: NodeJS.Timeout | null = null;
  constructor(
    private readonly db: Db,
    private readonly events: EventEmitter,
  ) {}

  appendEvent(conversationId: string, turnId: string | null, type: string, payload: unknown): AgentEvent {
    // AGENTS.md rule 7: buffered output goes in first, so no event lands ahead of text produced before it.
    if (type !== "stream.delta") this.flushDeltas();
    const now = Date.now();
    const res = this.db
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
    const rows = this.db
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
    const oldest = this.db
      .prepare(
        "SELECT id, turn_id FROM (SELECT id, turn_id FROM events WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC LIMIT 1",
      )
      .get(conversationId, beforeId, limit) as { id: number; turn_id: string | null } | undefined;
    if (!oldest) return { events: [], more: false };
    const turnStart = oldest.turn_id
      ? (
          this.db
            .prepare("SELECT MIN(id) AS id FROM events WHERE conversation_id = ? AND turn_id = ?")
            .get(conversationId, oldest.turn_id) as { id: number }
        ).id
      : oldest.id;
    const start = Math.min(turnStart, oldest.id);
    const events = this.listEvents(conversationId, start - 1, -1, beforeId);
    const more = Boolean(
      this.db.prepare("SELECT 1 FROM events WHERE conversation_id = ? AND id < ? LIMIT 1").get(conversationId, start),
    );
    return { events, more };
  }

  /**
   * The phone, browser and Mac tool calls a conversation started, newest first, read lazily:
   * the caller usually stops at the first one.
   */
  *deviceToolCalls(conversationId: string): Generator<{ server?: string; tool?: string }> {
    const rows = this.db
      .prepare(
        `SELECT payload FROM events WHERE conversation_id=? AND type='item/started' AND (payload LIKE '%"server":"pa_phone"%' OR payload LIKE '%"server":"pa_tabs"%' OR payload LIKE '%"server":"pa_mac_native"%') ORDER BY id DESC`,
      )
      .iterate(conversationId) as Iterable<{ payload: string }>;
    for (const { payload } of rows) {
      yield (JSON.parse(payload) as { item?: { server?: string; tool?: string } }).item ?? {};
    }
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
  hasIdenticalItemEvent(conversationId: string, turnId: string | null, type: string, payload: unknown): boolean {
    const item = (payload as { item?: unknown } | null)?.item;
    const itemId = (item as { id?: unknown } | null)?.id;
    if (typeof itemId !== "string" || !itemId) return false;
    const row = this.db
      .prepare(
        `SELECT id FROM events
          WHERE conversation_id = ? AND type = ? AND turn_id IS ? AND payload = ?
          ORDER BY id DESC LIMIT 1`,
      )
      .get(conversationId, type, turnId, JSON.stringify(payload ?? null)) as { id: number } | undefined;
    return row !== undefined;
  }

  bufferDelta(
    route: { conversationId: string; turnId: string | null },
    method: string,
    params: Record<string, unknown>,
  ): void {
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
      this.#deltaTimer = setTimeout(() => this.flushDeltas(), 250);
      this.#deltaTimer.unref?.();
    }
  }

  flushDeltas(): void {
    if (this.#deltaTimer) {
      clearTimeout(this.#deltaTimer);
      this.#deltaTimer = null;
    }
    if (!this.#deltaBuffers.size) return;
    const buffered = [...this.#deltaBuffers.values()];
    this.#deltaBuffers.clear();
    for (const b of buffered) {
      this.appendEvent(b.conversationId, b.turnId, "stream.delta", {
        itemId: b.itemId,
        kind: b.kind,
        delta: b.text,
      });
    }
  }
}
