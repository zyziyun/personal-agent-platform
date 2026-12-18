import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Request, Response } from "express";
import type { AppContext } from "../../src/control/context.js";
import type { RequestContext } from "../../src/control/http/security.js";
import { streamEvents } from "../../src/control/http/routes/events.js";

const STORED = 5_000; // three replay pages of at most 2000

function setup(writable: { ok: boolean }) {
  const events = Array.from({ length: STORED }, (_, i) => ({
    id: i + 1,
    conversationId: "c1",
    type: "item",
    turnId: null,
    createdAt: 0,
    payload: {},
  }));
  const agent = {
    events: new EventEmitter(),
    listEvents: (_c: string, after: number, limit: number) => events.filter((e) => e.id > after).slice(0, limit),
  };
  const context = {
    agent,
    sessions: { events: new EventEmitter(), isLive: () => true },
    log: { debug() {} },
    db: { prepare: () => ({ get: () => ({ id: "owner_1", username: "owner", role: "owner" }) }) },
  } as unknown as AppContext;
  const chunks: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead() {},
    write(chunk: string) {
      chunks.push(chunk);
      return writable.ok;
    },
    end() {
      res.writableEnded = true;
    },
  });
  const ctx = { session: { id: "s1", ownerId: "owner_1" } } as unknown as RequestContext;
  const run = () => streamEvents(context, {} as Request, res as unknown as Response, ctx, "c1", 0);
  const sent = () => chunks.filter((c) => c.startsWith("data: ")).length;
  const complete = () => chunks.some((c) => c.startsWith("event: replay.complete"));
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { res, run, sent, complete, tick, agent };
}

describe("SSE replay", () => {
  it("waits for drain between pages when the stream's buffer is full, instead of writing the whole backlog at once", async () => {
    const s = setup({ ok: false });
    const done = s.run();
    await s.tick();
    expect(s.sent()).toBe(2000);
    expect(s.complete()).toBe(false);
    s.res.emit("drain");
    await s.tick();
    expect(s.sent()).toBe(4000);
    s.res.emit("drain");
    await done;
    expect(s.sent()).toBe(STORED);
    expect(s.complete()).toBe(true);
    // Live events follow the replay once it is complete.
    expect(s.agent.events.listenerCount("event")).toBe(1);
    s.res.emit("close");
  });

  it("yields the event loop between pages even while the buffer has room", async () => {
    const s = setup({ ok: true });
    const done = s.run();
    expect(s.sent()).toBe(2000);
    await done;
    expect(s.sent()).toBe(STORED);
    expect(s.complete()).toBe(true);
    s.res.emit("close");
  });

  it("stops replaying when the client goes away while it waits", async () => {
    const s = setup({ ok: false });
    const done = s.run();
    await s.tick();
    s.res.destroyed = true;
    s.res.emit("close");
    await done;
    expect(s.sent()).toBe(2000);
    expect(s.agent.events.listenerCount("event")).toBe(0);
  });
});
