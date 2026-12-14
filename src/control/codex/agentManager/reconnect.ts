import { CLAUDE_CODE_PROVIDER_ID } from "../../claudeCode.js";
import { t } from "../../i18n/index.js";
import type { ActiveTurn, TurnRow } from "./shared.js";
import type { AgentStore } from "./store.js";
import type { EventLog } from "./eventLog.js";
import type { TurnCompletions } from "./completions.js";
import type { TurnQueue } from "./turnQueue.js";
import type { TurnRunner } from "./turnRunner.js";
import type { Approvals } from "./approvals.js";

/**
 * The control plane and the sandbox Codex coming apart and back together: work
 * a restart cut off is marked or carried on through the bridged app-server, and
 * a Codex process that dies leaves every turn and approval it held `unknown` or expired.
 */
export class BridgeReconnect {
  constructor(
    private readonly store: AgentStore,
    private readonly eventLog: EventLog,
    private readonly completions: TurnCompletions,
    private readonly queue: TurnQueue,
    private readonly runner: TurnRunner,
    private readonly approvals: Approvals,
  ) {}

  /**
   * Anything left running/queued after a restart is marked explicitly instead of
   * being silently retried, so the user always sees what happened. A turn cut off
   * while running never told the tab server it ended: its tabs are marked finished
   * now, or they would count as a running task's forever (a stopped sandbox has
   * no tab server left to tell).
   */
  reconcileInterrupted(cold: boolean): TurnRow[] {
    const all = this.store.db
      .prepare("SELECT * FROM turns WHERE status IN ('running','queued')")
      .all() as unknown as TurnRow[];
    // A Codex turn under the bridge may still be running in the sandbox: it is picked up, not written off.
    const carryOn =
      cold || !this.store.codex.reattaches
        ? []
        : all.filter((turn) => {
            if (turn.status !== "running" || !turn.codex_turn_id) return false;
            const conversation = this.store.getConversation(turn.conversation_id);
            return !!conversation?.codex_thread_id && conversation.model_provider !== CLAUDE_CODE_PROVIDER_ID;
          });
    const stale = all.filter((turn) => !carryOn.includes(turn));
    for (const turn of stale) {
      if (turn.status === "running") {
        // Outcome is genuinely unknown: the sandbox may have already performed
        // side effects. Never auto-retry this; make the user verify first.
        this.store.db
          .prepare("UPDATE turns SET status = 'unknown', error = ?, completed_at = ? WHERE id = ?")
          .run(t().agent.turn.restartedWhileRunning, Date.now(), turn.id);
        this.eventLog.appendEvent(turn.conversation_id, turn.id, "turn.reconciled", {
          turnId: turn.id,
          reason: "server_restart_while_running",
          status: "unknown",
          message: t().agent.turn.restartedWhileRunningNotice,
        });
        if (this.store.tabs && !cold)
          void this.store.tabs
            .finish(turn.conversation_id)
            .catch((err) => this.store.log.warn("tab finish failed", { error: String(err) }));
      } else {
        this.store.db
          .prepare("UPDATE turns SET status = 'interrupted', error = ?, completed_at = ? WHERE id = ?")
          .run(t().agent.turn.restartedWhileQueued, Date.now(), turn.id);
        this.eventLog.appendEvent(turn.conversation_id, turn.id, "turn.reconciled", {
          turnId: turn.id,
          reason: "server_restart_before_start",
          status: "interrupted",
          message: t().agent.turn.restartedWhileQueuedNotice,
        });
      }
    }
    const pending = this.store.db
      .prepare("SELECT id, conversation_id FROM server_requests WHERE status = 'pending'")
      .all() as {
      id: string;
      conversation_id: string;
    }[];
    for (const req of pending) {
      this.store.db
        .prepare("UPDATE server_requests SET status = 'expired', resolved_at = ? WHERE id = ?")
        .run(Date.now(), req.id);
      this.eventLog.appendEvent(req.conversation_id, null, "approval.resolved", {
        requestId: req.id,
        decision: "expired",
      });
    }
    const going = carryOn.map((turn) => turn.conversation_id);
    this.store.db
      .prepare(
        `UPDATE conversations SET status = 'idle' WHERE status = 'running' AND id NOT IN (${going.map(() => "?").join(",")})`,
      )
      .run(...going);
    if (stale.length || pending.length) {
      this.store.log.warn("reconciled interrupted work after restart", {
        turns: stale.length,
        approvals: pending.length,
      });
    }
    return carryOn;
  }

  /**
   * Turns that were running on the bridged app-server when the control plane restarted go on:
   * their slots, browser holds and completion waiters are taken again before Codex is joined,
   * so a completion it replays on joining is not missed. When the app-server did not survive,
   * or lost some of what it sent, they end `unknown` as before (their tasks carry on in a new turn).
   */
  carryOn(turns: TurnRow[]): void {
    const generation = this.completions.generation;
    const runs = turns.map((turn) => {
      const conversation = this.store.getConversation(turn.conversation_id)!;
      const ctx: ActiveTurn = {
        conversationId: turn.conversation_id,
        turnId: turn.id,
        codexTurnId: turn.codex_turn_id,
        threadId: conversation.codex_thread_id,
      };
      this.store.activeTurns.set(turn.conversation_id, ctx);
      return { turn, conversation, status: this.completions.waitForTurn(turn.codex_turn_id!, generation) };
    });
    const joined = (async () => {
      await this.store.ensureSandbox();
      await this.store.codex.start();
      return this.store.codex.reattached === true;
    })().catch((err) => {
      this.store.log.warn("could not join the running sandbox codex", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    });
    void joined.then((ok) => {
      this.store.log.info(
        ok ? "picked up turns still running in the sandbox" : "turns running before the restart were lost",
        { turns: turns.length },
      );
      if (ok) return;
      for (const { turn } of runs) this.completions.giveUp(turn.codex_turn_id!, t().agent.turn.restartedWhileRunning);
    });
    for (const { turn, conversation, status } of runs) {
      let releaseBrowser: () => void;
      try {
        releaseBrowser = this.store.browser ? this.store.browser.reserveTurn() : () => {};
      } catch {
        releaseBrowser = () => {};
      }
      this.queue.track(
        turn,
        this.runner.settleTurn(turn, conversation.id, turn.codex_turn_id!, status),
        releaseBrowser,
      );
    }
  }

  /**
   * The sandbox Codex process died. Release any pending completion waiter with an
   * explicit `unknown` outcome so the active turn is never silently retried.
   */
  handleCodexClosed(reason: string): void {
    this.store.log.warn("sandbox codex closed; marking in-flight work unknown", { reason });
    this.store.lastError = t().agent.turn.connectionLostBecause(reason);
    this.completions.abandonAll();
    this.approvals.expireAll();
  }
}
