import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { EventLog } from "../../src/control/codex/agentManager/eventLog.js";
import type { AgentEvent } from "../../src/control/codex/agentManager/shared.js";
import type { Db } from "../../src/control/db.js";

// One collaborator of the agent manager built on its own: no SQLite, no Codex, no
// AgentManager. The database is a stub that records every insert in order.

function stubDb() {
  const inserts: Array<{ type: string; payload: unknown }> = [];
  const db = {
    prepare: (sql: string) => ({
      run: (...args: unknown[]) => {
        if (!sql.startsWith("INSERT INTO events")) throw new Error(`unexpected write: ${sql}`);
        inserts.push({ type: args[2] as string, payload: JSON.parse(args[3] as string) });
        return { lastInsertRowid: inserts.length, changes: 1 };
      },
    }),
  };
  return { db: db as unknown as Db, inserts };
}

describe("EventLog on its own", () => {
  it("writes an event before it emits it", () => {
    const { db, inserts } = stubDb();
    const emitter = new EventEmitter();
    const seen: Array<{ id: number; persisted: number }> = [];
    emitter.on("event", (event: AgentEvent) => seen.push({ id: event.id, persisted: inserts.length }));
    const log = new EventLog(db, emitter);
    const event = log.appendEvent("conv_1", "turn_1", "turn.started", { turnId: "turn_1" });
    expect(event).toMatchObject({ id: 1, conversationId: "conv_1", turnId: "turn_1", type: "turn.started" });
    expect(seen).toEqual([{ id: 1, persisted: 1 }]);
  });

  it("writes buffered text ahead of the next non-delta event, merged per item", () => {
    const { db, inserts } = stubDb();
    const log = new EventLog(db, new EventEmitter());
    const route = { conversationId: "conv_1", turnId: "turn_1" };
    log.bufferDelta(route, "item/agentMessage/delta", { itemId: "msg_1", delta: "Hel" });
    log.bufferDelta(route, "item/agentMessage/delta", { itemId: "msg_1", delta: "lo" });
    log.bufferDelta(route, "item/agentMessage/delta", { itemId: "msg_1", delta: "" });
    expect(inserts).toEqual([]);
    log.appendEvent("conv_1", "turn_1", "item/completed", { item: { id: "msg_1", text: "Hello" } });
    expect(inserts.map((e) => e.type)).toEqual(["stream.delta", "item/completed"]);
    expect(inserts[0]!.payload).toEqual({ itemId: "msg_1", kind: "item/agentMessage/delta", delta: "Hello" });
    // Nothing left to flush afterwards.
    log.flushDeltas();
    expect(inserts).toHaveLength(2);
  });
});
