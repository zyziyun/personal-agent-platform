import { DELTA_METHODS, ITEM_LIFECYCLE_METHODS } from "./shared.js";
import type { EventLog } from "./eventLog.js";
import type { TurnRouter } from "./routing.js";
import type { TurnCompletions } from "./completions.js";
import type { IdleCompactor } from "./compaction.js";

/** Every Codex notification: a turn's completion, buffered streamed text, and the events written to its conversation. */
export class NotificationHandler {
  constructor(
    private readonly eventLog: EventLog,
    private readonly router: TurnRouter,
    private readonly completions: TurnCompletions,
    private readonly compactor: IdleCompactor,
  ) {}

  handleNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>;

    if (method === "turn/completed") {
      const turn = p.turn as
        { id?: string; status?: string; error?: { message?: unknown; codexErrorInfo?: unknown } | null } | undefined;
      if (turn?.id) {
        this.eventLog.flushDeltas();
        this.completions.turnCompleted({ ...turn, id: turn.id });
      }
    }

    if (DELTA_METHODS.has(method)) {
      const route = this.router.routeContext(p);
      if (route) this.eventLog.bufferDelta(route, method, p);
      return;
    }

    const route = this.router.routeContext(p);
    if (!route) return;
    if (method === "thread/tokenUsage/updated") {
      const usage = p.tokenUsage as { last?: { totalTokens?: unknown }; modelContextWindow?: unknown } | undefined;
      const used = usage?.last?.totalTokens,
        window = usage?.modelContextWindow;
      if (typeof used === "number" && typeof window === "number" && window > 0)
        this.compactor.noteContextUse(route.conversationId, used / window);
    }
    // Flush buffered deltas first: they arrived before this event, so they must get
    // lower sequence ids. Otherwise a client that applied the completed item first
    // would append stale deltas afterwards and duplicate the text.
    //
    // The flush must happen even when this notification turns out to be an exact
    // duplicate (see below): pending deltas for the same item still have to be
    // persisted ahead of the (dropped) started/completed marker.
    this.eventLog.flushDeltas();
    if (
      ITEM_LIFECYCLE_METHODS.has(method) &&
      this.eventLog.hasIdenticalItemEvent(route.conversationId, route.turnId, method, params)
    ) {
      return;
    }
    this.eventLog.appendEvent(route.conversationId, route.turnId, method, params);
  }
}
