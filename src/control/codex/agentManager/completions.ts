import { modelServiceFailed } from "../sandboxCodex.js";
import { t } from "../../i18n/index.js";
import type { AgentStore } from "./store.js";

/**
 * How a started Codex turn ends. A turn waits here for its `turn/completed`; a
 * stopped turn that never reports back is released as `unknown` after a grace
 * period, and every waiter is released as `unknown` when the Codex connection
 * dies, so no turn is ever left waiting or retried silently.
 */
export class TurnCompletions {
  #completionWaiters = new Map<string, () => void>();
  /** Codex turn id -> the timer that releases a stopped turn which never completes. */
  #stopTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #stopGraceMs: number;
  #completedTurns = new Map<string, { status: string }>();
  /** Failure reason a harness reported on `turn/completed`, keyed by its turn id. */
  #turnErrors = new Map<string, string>();
  /**
   * Incremented whenever the sandbox Codex connection dies. A turn captures the
   * value before starting; if it changed, the outcome is unknown and must not be
   * waited on (the completion notification can never arrive).
   */
  #codexGeneration = 0;
  constructor(
    private readonly store: AgentStore,
    stopGraceMs: number,
  ) {
    this.#stopGraceMs = stopGraceMs;
  }

  /** Captured before a turn starts: a change means the connection died meanwhile. */
  get generation(): number {
    return this.#codexGeneration;
  }

  waitForTurn(codexTurnId: string, generation: number): Promise<string> {
    // The connection may have died between startTurn returning and this call.
    if (this.#codexGeneration !== generation) return Promise.resolve("unknown");
    const done = this.#completedTurns.get(codexTurnId);
    if (done) {
      this.#completedTurns.delete(codexTurnId);
      return Promise.resolve(done.status);
    }
    return new Promise<string>((resolve) => {
      this.#completionWaiters.set(codexTurnId, () => {
        const info = this.#completedTurns.get(codexTurnId);
        this.#completedTurns.delete(codexTurnId);
        resolve(info?.status ?? "unknown");
      });
    });
  }

  /** Release a stopped turn's waiter as `unknown` if it has not completed within the grace period. */
  armStopGrace(codexTurnId: string): void {
    if (this.#stopTimers.has(codexTurnId)) return;
    const timer = setTimeout(() => {
      this.#stopTimers.delete(codexTurnId);
      const waiter = this.#completionWaiters.get(codexTurnId);
      if (!waiter) return;
      this.#completionWaiters.delete(codexTurnId);
      this.#completedTurns.set(codexTurnId, { status: "unknown" });
      this.#turnErrors.set(codexTurnId, t().agent.turn.stopTimedOut(Math.round(this.#stopGraceMs / 60_000)));
      waiter();
    }, this.#stopGraceMs);
    timer.unref?.();
    this.#stopTimers.set(codexTurnId, timer);
  }

  /** A turn's outcome was recorded: its stop timer goes, and the failure reason Codex gave, if any, is handed over once. */
  settled(codexTurnId: string): string | undefined {
    const reason = this.#turnErrors.get(codexTurnId);
    this.#turnErrors.delete(codexTurnId);
    clearTimeout(this.#stopTimers.get(codexTurnId));
    this.#stopTimers.delete(codexTurnId);
    return reason;
  }

  /** `turn/completed` arrived for this Codex turn. */
  turnCompleted(turn: {
    id: string;
    status?: string;
    error?: { message?: unknown; codexErrorInfo?: unknown } | null;
  }): void {
    // A failure of the model service (usage limit, rate limit, outage): the person is only told the service is under
    // maintenance; what it was goes to the log. A turn too long for the model is the person's to act on and keeps its words.
    const info = turn.error?.codexErrorInfo;
    if (modelServiceFailed(info)) {
      this.store.log.warn("model service failed a turn", {
        turnId: turn.id,
        info: JSON.stringify(info).slice(0, 200),
        error: String(turn.error?.message ?? "").slice(0, 300),
      });
      this.#turnErrors.set(turn.id, t().agent.turn.maintenance);
    } else if (typeof turn.error?.message === "string" && turn.error.message)
      this.#turnErrors.set(turn.id, turn.error.message);
    this.#completedTurns.set(turn.id, { status: turn.status ?? "completed" });
    const waiter = this.#completionWaiters.get(turn.id);
    if (waiter) {
      this.#completionWaiters.delete(turn.id);
      waiter();
    }
  }

  /** The sandbox Codex process died: every waiter is released as `unknown`. */
  abandonAll(): void {
    this.#codexGeneration += 1;
    for (const [turnId] of this.#completionWaiters) {
      this.#completedTurns.set(turnId, { status: "unknown" });
    }
    const waiters = [...this.#completionWaiters.values()];
    this.#completionWaiters.clear();
    for (const waiter of waiters) waiter();
  }

  /** A turn carried over a restart was lost with the app-server it ran on. */
  giveUp(codexTurnId: string, reason: string): void {
    const waiter = this.#completionWaiters.get(codexTurnId);
    if (!waiter) return;
    this.#completionWaiters.delete(codexTurnId);
    this.#completedTurns.set(codexTurnId, { status: "unknown" });
    this.#turnErrors.set(codexTurnId, reason);
    waiter();
  }
}
