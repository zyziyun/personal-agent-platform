import type { Request, Response, Router } from "express";
import { isMember, publicPayload } from "../../auth/policy.js";
import type { AppContext } from "../../context.js";
import type { AgentEvent } from "../../codex/manager.js";
import { t } from "../../i18n/index.js";
import type { RequestContext } from "../security.js";
import { asyncHandler, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** SSE stream of persisted conversation events with replay and revocation handling. */
export async function streamEvents(
  context: AppContext,
  req: Request,
  res: Response,
  ctx: RequestContext,
  conversationId: string,
  since: number,
): Promise<void> {
  const { agent, sessions, log } = context;
  // Written later from timers and other requests' events, so the request's language is taken now.
  const m = t().http.session;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");

  const member = isMember(context.db, ctx.session!.ownerId);
  let lastId = since;
  // Replay the full backlog in pages so long histories reconnect completely.
  const REPLAY_PAGE = 2000;
  const MAX_REPLAY = 50_000;
  let replayed = 0;
  for (;;) {
    const page = agent.listEvents(conversationId, lastId, REPLAY_PAGE);
    if (!page.length) break;
    let full = false;
    for (const event of page) {
      if (!writeEvent(res, member ? publicPayload(event) : event)) full = true;
      lastId = event.id;
      replayed++;
    }
    if (page.length < REPLAY_PAGE || replayed >= MAX_REPLAY) break;
    // Between pages, never after the last one (nothing may slip in between it and the listener below):
    // a full stream buffer waits for drain, and either way other requests get the event loop.
    await (full ? drained(res) : new Promise<void>((resolve) => setImmediate(resolve)));
    if (res.destroyed || res.writableEnded) return;
  }
  res.write(`event: replay.complete\ndata: ${JSON.stringify({ lastEventId: lastId, replayed })}\n\n`);

  const listener = (event: AgentEvent) => {
    if (event.conversationId !== conversationId) return;
    if (event.id <= lastId) return;
    lastId = event.id;
    writeEvent(res, member ? publicPayload(event) : event);
  };
  agent.events.on("event", listener);

  const heartbeat = setInterval(() => {
    if (!ctx.session || !sessions.isLive(ctx.session.id)) {
      res.write(`event: session.revoked\ndata: ${JSON.stringify({ message: m.expired })}\n\n`);
      cleanup();
      res.end();
      return;
    }
    res.write(`: ping ${Date.now()}\n\n`);
  }, 20_000);

  const onRevoked = (sessionId: string) => {
    if (sessionId !== ctx.session?.id) return;
    res.write(`event: session.revoked\ndata: ${JSON.stringify({ message: m.revoked })}\n\n`);
    cleanup();
    res.end();
  };
  sessions.events.on("revoked", onRevoked);

  function cleanup(): void {
    clearInterval(heartbeat);
    agent.events.off("event", listener);
    sessions.events.off("revoked", onRevoked);
  }

  res.on("close", () => {
    cleanup();
    log.debug("SSE client disconnected", { conversationId });
  });
}

/** Writes one event; false when the stream's buffer is past its highWaterMark and the caller should wait for drain. */
function writeEvent(res: Response, event: AgentEvent): boolean {
  res.write(`id: ${event.id}\n`);
  res.write(`event: ${event.type}\n`);
  return res.write(
    `data: ${JSON.stringify({ id: event.id, type: event.type, turnId: event.turnId, createdAt: event.createdAt, payload: event.payload })}\n\n`,
  );
}

/** Resolves once the response drains, or closes (a client gone never drains). */
function drained(res: Response): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.on("drain", done);
    res.on("close", done);
  });
}

/** A conversation's event stream: SSE with replay, or JSON pages. */
export function mountEventsRoutes(router: Router, scope: ApiScope): void {
  const { context, agent } = scope;
  router.get(
    "/conversations/:id/events",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const conversationId = param(req, "id");
      if (!agent.getConversation(conversationId)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      // An EventSource reconnects with its original URL; the header it adds says what it already has.
      const sinceParam = req.get("last-event-id") ?? req.query.since;
      const since = Number.parseInt(String(sinceParam ?? "0"), 10);
      if (req.query.format === "json" && req.query.tail !== undefined) {
        // A task's process opens at its latest turns and reads older ones as the person scrolls up.
        const tail = Number.parseInt(String(req.query.tail), 10);
        const before = Number.parseInt(String(req.query.before ?? ""), 10);
        res.json(
          agent.listEventsTail(
            conversationId,
            Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER,
            Math.min(Math.max(Number.isFinite(tail) ? tail : 200, 1), 1000),
          ),
        );
        return;
      }
      if (req.query.format === "json") {
        res.json({ events: agent.listEvents(conversationId, Number.isFinite(since) ? since : 0) });
        return;
      }
      await streamEvents(context, req, res, ctx, conversationId, Number.isFinite(since) ? since : 0);
    }),
  );
}
