import { JsonRpcResponseError } from "../../codex/jsonrpc.js";
import { claimsConflict } from "../resources.js";
import type { TaskPlan } from "../planning.js";
import { formatRelevance, formatTimeline, timeline } from "../context.js";
import { answerLanguage } from "../../locale.js";
import { t } from "../../i18n/index.js";
import { TaskRow, TERMINAL, DISPATCHED } from "./shared.js";
import type { TaskStore } from "./store.js";

/**
 * Supplements and steer: a message that adds to a running task is delivered into
 * its executor turn, or kept for the next one when the turn cannot be steered.
 */
export class SupplementRouter {
  private merging = false;
  private mergeAgain = false;
  constructor(
    private readonly store: TaskStore,
    /** Wakes the task loop: a supplement that fell back is planned or dispatched as its own task. */
    private readonly wake: () => void,
    /** Hands the browser tabs the person took over back to the task's agent; how many. */
    private readonly handBackTabs: (key: string) => Promise<number>,
  ) {}
  private fallbackSupplement(row: TaskRow) {
    const plan = JSON.parse(row.plan_json!) as TaskPlan;
    plan.appendTo = null;
    plan.decision = { kind: "new", taskId: null };
    this.store.db
      .prepare("UPDATE tasks SET merged_into=NULL,status='waiting',plan_json=?,error=NULL WHERE id=?")
      .run(JSON.stringify(plan), row.id);
  }
  async deliverSupplements() {
    if (this.store.closed) return;
    if (this.merging) {
      this.mergeAgain = true;
      return;
    }
    this.merging = true;
    try {
      for (const candidate of this.store.rowsWithStatus("merging")) {
        if (this.store.closed) return;
        const row = this.store.get(candidate.id);
        if (!row || row.status !== "merging") continue;
        const parent = row.merged_into ? this.store.get(row.merged_into) : null;
        if (!parent || TERMINAL.has(parent.status) || ["blocked", "planning_failed"].includes(parent.status)) {
          this.fallbackSupplement(row);
          this.wake();
          continue;
        }
        if (parent.status === "stopping" || !parent.plan_json) continue;
        const plan = JSON.parse(row.plan_json!) as TaskPlan;
        const dependencies = plan.dependencies.map((id) => this.store.get(id));
        if (
          dependencies.some(
            (t) =>
              !t ||
              ["blocked", "planning_failed"].includes(t.status) ||
              (TERMINAL.has(t.status) && t.status !== "completed"),
          )
        ) {
          this.store.db
            .prepare("UPDATE tasks SET status='merge_failed',error=? WHERE id=?")
            .run(t().tasks.errors.supplementDependency, row.id);
          continue;
        }
        if (dependencies.some((t) => t!.status !== "completed")) continue;
        const parentPlan = JSON.parse(parent.plan_json) as TaskPlan;
        const resources = [...new Set([...parentPlan.resources, ...plan.resources])];
        const otherActive = this.store.rowsWithStatus(...DISPATCHED).filter((t) => t.id !== parent.id);
        if (
          otherActive.some(
            (t) =>
              claimsConflict(this.store.held(parent, parentPlan), this.store.held(t)) ||
              claimsConflict(this.store.held(row, plan), this.store.held(t)),
          )
        )
          continue;
        // Reserve the expanded resource set before sending the update.
        parentPlan.resources = resources;
        parentPlan.related = [...new Set([...parentPlan.related, ...plan.related.filter((id) => id !== parent.id)])];
        this.store.db.prepare("UPDATE tasks SET plan_json=? WHERE id=?").run(JSON.stringify(parentPlan), parent.id);
        if (!parent.turn_id) {
          this.store.db.prepare("UPDATE tasks SET status='merged',completed_at=? WHERE id=?").run(Date.now(), row.id);
          continue;
        }
        this.store.db.prepare("UPDATE tasks SET status='steering' WHERE id=?").run(row.id);
        try {
          const handed = await this.handBackTabs(this.store.executor(parent));
          if (this.store.closed) return;
          const result = await this.store.agent.appendTurnInput(
            this.store.executor(parent),
            parent.turn_id,
            `${handed ? `When the user sent this supplement, ${handed} browser tab(s) were still waiting on them (taken over, or where you had asked them to act); they have now been handed back to you automatically, and a browser_request_human that was waiting has returned, so you can carry on directly as the supplement says. Ask for a takeover again only if they really must act by hand.\n\n` : ""}This is the user's supplement to the current task, sent at ${new Date(row.created_at).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit" })} (the same matter, not a new task). First work out what they mean, then carry on: if they corrected something or changed a condition (date, place, subject, quantity, etc.), adjust to the new requirement, and the approach and conclusions based on the old condition no longer hold; if they added a requirement or information, fold it in and complete everything together; if they ask you to stop or do something else, do so. Parts already done that are still valid need not be redone. The final reply follows the latest requirement and gives the complete result: carry over content you sent before that is still valid, and leave out anything that has been overturned. Use whatever files, browser and tools the user's request needs; the dispatcher's resource hints do not limit you.\n\nRecent conversation in the main session (in time order; ▶ is this supplement):\n${formatTimeline(
              timeline(
                this.store.rows().filter((t) => this.store.ownerId(t) === this.store.ownerId(row)),
                row,
                6,
              ),
              Date.now(),
              plan.jev,
            )}${plan.jev ? `\n\nJev's per-task relevance and routing suggestion (background only):\n${formatRelevance(plan.jev, (id) => this.store.get(id)) ?? "none"}` : ""}\n\nThe dispatcher's judgment (background only): ${JSON.stringify({ title: plan.title, description: plan.description, decision: plan.decision })}${dependencies.length ? `\n\nResults of the completed tasks this supplement needs: ${JSON.stringify(dependencies.map((t) => ({ id: t!.id, result: t!.result?.slice(0, 16000) })))}` : ""}\n\nThe user's supplement:\n\n${row.input_text}\n\n${answerLanguage(this.store.locale(), true)}`,
            JSON.parse(row.attachments_json),
            resources.includes("browser"),
          );
          if (this.store.closed) return;
          if (result === "browser_unavailable")
            this.store.db
              .prepare("UPDATE tasks SET status='merge_failed',error=? WHERE id=?")
              .run(t().tasks.errors.supplementNeedsBrowser, row.id);
          else if (result === "not_active") {
            this.fallbackSupplement(row);
            this.wake();
          } else {
            // The task keeps its own title: a supplement adds to it, it does not take it over.
            this.store.db
              .prepare("UPDATE tasks SET status=?,completed_at=? WHERE id=?")
              .run(result === "accepted" ? "merged" : "merging", result === "accepted" ? Date.now() : null, row.id);
          }
        } catch (err) {
          if (this.store.closed) return;
          // Only an explicit RPC rejection proves that it was not delivered.
          if (err instanceof JsonRpcResponseError && TERMINAL.has(this.store.get(parent.id)!.status)) {
            this.fallbackSupplement(row);
            this.wake();
          } else
            this.store.db
              .prepare("UPDATE tasks SET status=?,error=? WHERE id=?")
              .run(
                err instanceof JsonRpcResponseError ? "merge_failed" : "merge_unknown",
                err instanceof JsonRpcResponseError
                  ? t().tasks.errors.supplementRejected(err.message)
                  : t().tasks.errors.supplementUnknown,
                row.id,
              );
        }
      }
    } finally {
      this.merging = false;
      if (this.mergeAgain) {
        this.mergeAgain = false;
        this.wake();
      }
    }
  }
}
