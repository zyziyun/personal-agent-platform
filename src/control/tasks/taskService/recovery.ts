import type { AgentEvent } from "../../codex/manager.js";
import type { TaskPlan } from "../planning.js";
import { executorQuestion } from "../executorQuestion.js";
import { limitMessage } from "../../quota.js";
import { TaskRow, GADGET_PREFIX, RESTART_RESUMES } from "./shared.js";
import { TaskDispatch } from "./dispatch.js";

/**
 * Turn events and restart recovery: a task follows its executor turn, and a turn a
 * restart cut off carries on by itself a bounded number of times.
 */
export abstract class TaskRecovery extends TaskDispatch {
  protected onEvent = (event: AgentEvent) => {
    if (this.closed) return;
    // Multiple task reports can share one resumed conversation. Attribute
    // lifecycle events to the exact turn, never rewrite an earlier report.
    const row = this.db
      .prepare(
        "SELECT * FROM tasks WHERE COALESCE(execution_conversation_id,conversation_id)=? AND (turn_id=? OR (?='turn.queued' AND turn_id IS NULL AND status='queued')) ORDER BY created_at DESC LIMIT 1",
      )
      .get(event.conversationId, event.turnId, event.type) as unknown as TaskRow | undefined;
    if (!row) return;
    if (event.type === "turn.queued")
      this.db.prepare("UPDATE tasks SET status='queued',turn_id=? WHERE id=?").run(event.turnId, row.id);
    if (event.type === "turn.codex_started") this.schedule();
    if (event.type === "turn.started") this.db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(row.id);
    if (["turn.finished", "turn.failed", "turn.cancelled", "turn.reconciled"].includes(event.type)) {
      this.syncTurn(this.get(row.id)!);
      this.schedule();
      // The gadget session lives on across messages: compact it once it is quiet and nearly full.
      if (row.client_message_id.startsWith(GADGET_PREFIX)) this.agent.compactWhenIdle(event.conversationId);
    }
  };
  protected syncTurn(row: TaskRow) {
    // Replayed reconciliation for the earlier turn must not reopen a
    // question that a later execution turn has already answered.
    if (row.status === "completed" && row.plan_json && (JSON.parse(row.plan_json) as TaskPlan).answeredBy) return;
    const turn = this.db.prepare("SELECT status,error,completed_at FROM turns WHERE id=?").get(row.turn_id) as
      | {
          status: string;
          error: string | null;
          completed_at: number | null;
        }
      | undefined;
    if (!turn) return;
    if (turn.status === "unknown" && this.resumeAfterRestart(row)) return;
    const messages = this.db
      .prepare("SELECT payload FROM events WHERE turn_id=? AND type='item/completed' ORDER BY id")
      .all(row.turn_id) as {
      payload: string;
    }[];
    const items = messages
      .map((m) => JSON.parse(m.payload).item)
      .filter((i) => i?.type === "agentMessage" && typeof i.text === "string" && i.text.trim());
    // The last answer stands, also after a supplement mid-turn: the executor carries over
    // what still holds from an earlier answer and drops what the supplement overturned.
    // A scheduled run that ends on an empty final answer chose to say nothing: what it said on the way is not its result.
    const silent =
      !!row.schedule_id &&
      turn.status === "completed" &&
      messages
        .map((m) => JSON.parse(m.payload).item)
        .filter((i) => i?.type === "agentMessage" && i.phase === "final_answer")
        .at(-1)
        ?.text?.trim() === "";
    const last = silent ? undefined : (items.filter((i) => i.phase === "final_answer").at(-1) ?? items.at(-1));
    const question = turn.status === "completed" && !row.schedule_id && last?.text ? executorQuestion(last.text) : null;
    const plan = question && row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null;
    if (plan && question) {
      plan.clarification = question.question;
      plan.options = question.options ?? undefined;
      plan.form = question.form ?? undefined;
    }
    const status = question ? "needs_input" : turn.status;
    // The model gateway turned the turn away once the day's tokens ran out: say so, and when they come back.
    const resetsAt = turn.status === "failed" ? this.overQuota() : null;
    this.db
      .prepare("UPDATE tasks SET status=?,result=?,error=?,completed_at=?,plan_json=COALESCE(?,plan_json) WHERE id=?")
      .run(
        status,
        question ? question.result : silent ? "<!--nothing-to-report-->" : (last?.text ?? null),
        resetsAt !== null ? limitMessage(resetsAt, this.accountZone()) : turn.error,
        turn.completed_at,
        plan ? JSON.stringify(plan) : null,
        row.id,
      );
    if (status === "completed") {
      this.recordFeed(this.get(row.id)!);
      this.onCompleted?.(row.id);
    }
    this.notifyChange(row.id, row.status);
  }
  /**
   * A turn cut off by a restart or a lost connection (`unknown`) carries on in a new turn of the
   * same session instead of waiting for the person: the session holds what it already did, and the
   * executor checks what took effect before going on, so nothing is done twice. A turn that never
   * reached Codex is given its whole prompt again. False when the task has used its resumes, or is
   * the gadget's (a spoken answer that late is no use); its result then waits to be checked.
   */
  protected resumeAfterRestart(row: TaskRow): boolean {
    if (row.merged_into || !row.plan_json || row.client_message_id.startsWith(GADGET_PREFIX)) return false;
    const plan = JSON.parse(row.plan_json) as TaskPlan;
    const resumes = plan.restartResumes ?? 0;
    if (resumes >= RESTART_RESUMES) return false;
    const cut = this.db
      .prepare("SELECT codex_turn_id,input_text,attachments_json,browser_required,model,effort FROM turns WHERE id=?")
      .get(row.turn_id) as
      | {
          codex_turn_id: string | null;
          input_text: string;
          attachments_json: string;
          browser_required: number;
          model: string | null;
          effort: string | null;
        }
      | undefined;
    if (!cut) return false;
    const note =
      "The service running this session restarted while your previous turn was still working, so that turn was cut off partway. Carry on with the same task from where it stopped. First check what already took effect (this session's history, the task directory, browser tabs, anything sent, submitted, booked, bought or published) and do not do any of it again; then finish the task and give the complete final answer as usual.";
    const text = cut.codex_turn_id
      ? note
      : `${note}\n\nThe cut-off turn had not started yet, so here is its message in full:\n\n${cut.input_text}`;
    try {
      this.db
        .prepare("UPDATE tasks SET status='queued',turn_id=NULL,error=NULL,plan_json=? WHERE id=?")
        .run(JSON.stringify({ ...plan, restartResumes: resumes + 1 }), row.id);
      const { turn } = this.agent.submitTurn({
        conversationId: this.executor(row),
        clientMessageId: `task:${row.id}:resume${resumes + 1}`,
        text,
        attachments: cut.codex_turn_id ? [] : JSON.parse(cut.attachments_json),
        requiresBrowser: cut.browser_required === 1,
        frozenSettings: { model: cut.model ?? row.model!, effort: cut.effort ?? row.effort },
      });
      this.db.prepare("UPDATE tasks SET turn_id=? WHERE id=?").run(turn.id, row.id);
      return true;
    } catch {
      // Leave it as it was: the cut-off turn's unknown result, for the person to check.
      this.db
        .prepare("UPDATE tasks SET status=?,turn_id=?,plan_json=? WHERE id=?")
        .run(row.status, row.turn_id, row.plan_json, row.id);
      return false;
    }
  }

  // ------------------------------------------------------------- schedules
}
