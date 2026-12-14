import { randomId } from "../../auth/passwords.js";
import type { Jev } from "../../jev.js";
import type { TaskPlan } from "../planning.js";
import type { ResourceSandbox } from "../resources.js";
import { describeSchedule, formatWhen, nextRun, type ScheduleSpec } from "../schedules.js";
import { checkCondition, type ConditionCheck, type ScheduleCondition } from "../scheduleCondition.js";
import { runInLocaleOr, t } from "../../i18n/index.js";
import { DailyLimitError } from "../../quota.js";
import {
  TaskRow,
  ScheduleRow,
  DAILY_FEED,
  SCHEDULES_IDLE_PAUSE_MS,
  RUN_SETTLED,
  ScheduleNotFoundError,
} from "./shared.js";
import type { TaskStore } from "./store.js";
import type { ScheduleBook } from "./scheduleBook.js";
import type { DailyFeed } from "./dailyFeed.js";
import type { TaskViews } from "./views.js";
import type { AskEffort } from "./effortAsk.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/**
 * Firing schedules: every tick it starts the runs that are due, checks a schedule's
 * condition in the sandbox first when it has one, and writes the note a scheduled
 * run's executor starts from.
 */
export class ScheduleRunner {
  /** Schedules whose condition is being checked right now. */
  private checking = new Set<string>();
  /** Starts a container stopped for idleness before a condition check (the idle manager's, when there is one). */
  private sandboxWake: (() => Promise<void>) | null = null;
  /** When the person last had the console open (their sessions, kept in the main database); null when unknown. */
  private lastOpened: (() => number | null) | null = null;
  private readonly resourceSandbox?: ResourceSandbox;
  private readonly jev?: Jev;
  private readonly askEffort: AskEffort;
  private readonly wake: () => void;
  constructor(
    private readonly store: TaskStore,
    private readonly book: ScheduleBook,
    private readonly feed: DailyFeed,
    private readonly views: TaskViews,
    deps: { resourceSandbox?: ResourceSandbox; jev?: Jev; askEffort: AskEffort; wake: () => void },
  ) {
    this.resourceSandbox = deps.resourceSandbox;
    this.jev = deps.jev;
    this.askEffort = deps.askEffort;
    this.wake = deps.wake;
  }
  setSandboxWake(wake: () => Promise<void>): void {
    this.sandboxWake = wake;
  }
  setLastOpened(at: (() => number | null) | null): void {
    this.lastOpened = at;
  }
  /** Start every run that is due; a run missed while the service was down is made up once. */
  runDueSchedules(): void {
    if (this.store.closed) return;
    const now = Date.now();
    const ownerId = this.store.cfg.runtimeUserId ?? OWNER_USER_ID;
    const due = this.store.db
      .prepare(
        "SELECT * FROM schedules WHERE owner_id=? AND status='active' AND next_run_at IS NOT NULL AND next_run_at<=? ORDER BY next_run_at",
      )
      .all(ownerId, now) as unknown as ScheduleRow[];
    if (due.length && this.lastOpened) {
      // Nobody opened the console (or sent a message, say from a gadget) for 14 days: every schedule is paused, not run.
      const opened = this.lastOpened();
      const spoke = (
        this.store.db
          .prepare(
            "SELECT MAX(created_at) AS at FROM tasks WHERE schedule_id IS NULL AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)",
          )
          .get(ownerId) as { at: number | null }
      ).at;
      const last = Math.max(opened ?? 0, spoke ?? 0);
      if (last && now - last > SCHEDULES_IDLE_PAUSE_MS) {
        this.store.db
          .prepare("UPDATE schedules SET status='paused',updated_at=? WHERE owner_id=? AND status='active'")
          .run(now, ownerId);
        return;
      }
    }
    for (const s of due) {
      if (this.checking.has(s.id)) continue;
      // Runs that settled out of sight (a restart, say) count as well: it pauses now instead of running again.
      if (this.book.pauseIfFailing(s.id)) continue;
      try {
        if (s.condition_json && !s.builtin) this.checkThenFire(s, now);
        else this.fireSchedule(s, now);
      } catch {
        // A run that cannot start (the model is unavailable, say) waits for the next beat.
        const next = nextRun(JSON.parse(s.spec_json) as ScheduleSpec, now, s.timezone);
        this.store.db
          .prepare("UPDATE schedules SET next_run_at=?,status=?,updated_at=? WHERE id=?")
          .run(next, next === null ? "done" : s.status, now, s.id);
      }
    }
    if (due.length) this.wake();
  }
  /** Start one run of a schedule (unless the previous one is still going) and move it on. */
  private fireSchedule(s: ScheduleRow, now: number, manual = false): string | null {
    const spec = JSON.parse(s.spec_json) as ScheduleSpec;
    const previous = s.last_task_id ? this.store.get(s.last_task_id) : null;
    // The daily feed stays quiet unless the person sent something in the past day.
    const quiet = s.builtin === DAILY_FEED && !manual && !this.feed.spokeSince(s.owner_id, now - 24 * 3600_000);
    const busy = quiet || (!!previous && !RUN_SETTLED.has(previous.status));
    const taskId = busy ? null : this.startScheduledRun(s, previous, manual ? `manual:${now}` : String(s.next_run_at));
    const runs = s.run_count + (taskId ? 1 : 0);
    const next = manual ? s.next_run_at : nextRun(spec, now, s.timezone);
    const done = next === null || (spec.maxRuns != null && runs >= spec.maxRuns);
    this.store.db
      .prepare(
        "UPDATE schedules SET run_count=?,last_run_at=?,last_task_id=?,next_run_at=?,status=?,updated_at=? WHERE id=?",
      )
      .run(
        runs,
        taskId ? now : s.last_run_at,
        taskId ?? s.last_task_id,
        done ? null : next,
        done ? "done" : s.status,
        now,
        s.id,
      );
    return taskId;
  }
  /**
   * A due run of a schedule with a condition: the schedule moves on to its next time at
   * once, then the condition runs in the sandbox (woken if it was stopped for idleness).
   * Only when it is met does the run start, as any other scheduled run; not met or an
   * error is recorded and nothing reaches a model. A previous run still going skips the
   * check itself. Manual runs ("run now") do not check.
   */
  private checkThenFire(s: ScheduleRow, now: number): void {
    const spec = JSON.parse(s.spec_json) as ScheduleSpec;
    const previous = s.last_task_id ? this.store.get(s.last_task_id) : null;
    const next = nextRun(spec, now, s.timezone);
    const key = String(s.next_run_at);
    this.store.db
      .prepare("UPDATE schedules SET next_run_at=?,status=?,updated_at=? WHERE id=?")
      .run(next, next === null ? "done" : s.status, now, s.id);
    if (previous && !RUN_SETTLED.has(previous.status)) return;
    const condition = JSON.parse(s.condition_json!) as ScheduleCondition;
    const unavailable = (): ConditionCheck & { fullOutput: string } => ({
      at: Date.now(),
      result: "error",
      error: "unavailable",
      fullOutput: "",
    });
    this.checking.add(s.id);
    void (async () => {
      const sandbox = this.resourceSandbox;
      const awake = sandbox
        ? await (this.sandboxWake?.() ?? Promise.resolve()).then(
            () => true,
            () => false,
          )
        : false;
      const check =
        sandbox && awake
          ? await checkCondition(sandbox, condition, this.store.cfg.sandbox.containerWorkspaceDir)
          : unavailable();
      if (this.store.closed) return;
      const { fullOutput, ...shown } = check;
      runInLocaleOr(
        () => this.store.locale(),
        () => {
          // Deleted, paused or given another condition while it ran: this check no longer counts.
          const current = this.store.scheduleRow(s.id);
          if (!current || current.status === "paused" || current.condition_json !== s.condition_json) return;
          const taskId = check.result === "fired" ? this.startScheduledRun(current, previous, key, fullOutput) : null;
          const runs = current.run_count + (taskId ? 1 : 0);
          const done = current.status === "done" || (spec.maxRuns != null && runs >= spec.maxRuns);
          this.store.db
            .prepare(
              "UPDATE schedules SET last_check_json=?,run_count=?,last_run_at=?,last_task_id=?,next_run_at=?,status=?,updated_at=? WHERE id=?",
            )
            .run(
              JSON.stringify(shown),
              runs,
              taskId ? check.at : current.last_run_at,
              taskId ?? current.last_task_id,
              done ? null : current.next_run_at,
              done ? "done" : current.status,
              Date.now(),
              s.id,
            );
          if (taskId) this.wake();
        },
      );
    })()
      .catch(() => undefined)
      .finally(() => this.checking.delete(s.id));
  }
  /** A scheduled run is already planned: the schedule's instruction, resources and the previous run as background. */
  private startScheduledRun(
    s: ScheduleRow,
    previous: TaskRow | null,
    key: string,
    conditionOutput?: string,
  ): string | null {
    const clientMessageId = `schedule:${s.id}:${key}`;
    if (this.store.db.prepare("SELECT 1 FROM tasks WHERE client_message_id=?").get(clientMessageId)) return null;
    // With the day's tokens used up a run is skipped, as a run whose condition is not met is: no task, no notification.
    if (this.store.overQuota() !== null) return null;
    // Scheduled runs are on Terra at Auto: Jev picks the effort from the instruction before the run starts.
    const frozen = this.store.agent.scheduleSettings(s.owner_id, {
      conversationId: "main",
      text: s.instruction,
      clientMessageId,
    });
    const auto = this.jev?.enabled ? frozen.auto : null;
    const id = randomId("task");
    const plan: TaskPlan = {
      title: s.title,
      description: t().tasks.schedules.runDescription(describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec)),
      related: previous && s.builtin !== DAILY_FEED ? [previous.id] : [],
      dependencies: [],
      resources: JSON.parse(s.resources_json) as string[],
      appendTo: null,
      resume: null,
      clarification: null,
      ...(conditionOutput !== undefined ? { conditionOutput } : {}),
      ...(auto ? { awaitingEffort: true } : {}),
    };
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const conv = this.store.agent.createConversation({
        ownerId: s.owner_id,
        title: t().tasks.conversations.scheduled(this.book.scheduleTitle(s)),
        model: frozen.model,
      });
      const last = this.store.db.prepare("SELECT MAX(created_at) AS n FROM tasks").get() as { n: number | null };
      const now = Math.max(Date.now(), (last.n ?? 0) + 1);
      this.store.db
        .prepare(
          "INSERT INTO tasks (id,client_message_id,conversation_id,title,input_text,attachments_json,model,effort,created_at,status,plan_json,schedule_id) VALUES (?,?,?,?,?,'[]',?,?,?,'waiting',?,?)",
        )
        .run(
          id,
          clientMessageId,
          conv.id,
          s.title,
          s.instruction,
          frozen.model,
          frozen.effort,
          now,
          JSON.stringify(plan),
          s.id,
        );
      this.store.db.exec("COMMIT");
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
    if (auto)
      void this.askEffort(auto, s.instruction, [], Date.now()).then((effort) => {
        const row = this.store.get(id);
        if (this.store.closed || row?.status !== "waiting") return;
        const { awaitingEffort: _, ...rest } = JSON.parse(row.plan_json!) as TaskPlan;
        this.store.db
          .prepare("UPDATE tasks SET effort=?,plan_json=? WHERE id=?")
          .run(effort.source === "jev" ? effort.effort : row.effort, JSON.stringify({ ...rest, effort }), id);
        this.wake();
      });
    return id;
  }
  scheduledRunNote(row: TaskRow): string {
    const blind = row.schedule_id ? this.store.blindStreak(row.schedule_id, row.created_at - 1) : 0;
    const s = row.schedule_id ? this.store.scheduleRow(row.schedule_id) : null;
    if (s?.builtin === DAILY_FEED) return this.feed.feedBrief(row);
    const n = (
      this.store.db
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE schedule_id=? AND created_at<=?")
        .get(row.schedule_id, row.created_at) as { n: number }
    ).n;
    const rule = s ? ` (${describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec)})` : "";
    const plan = JSON.parse(row.plan_json!) as TaskPlan;
    const condition =
      plan.conditionOutput === undefined
        ? ""
        : ` It started because its condition check (a script run in the sandbox before each due time) was met${plan.conditionOutput ? `; the check printed:\n\`\`\`\n${plan.conditionOutput}\n\`\`\`\nUse this as the reason it fired.` : " (the check printed nothing)."}`;
    return `This is run ${n} of the scheduled task "${row.title}"${rule}, started automatically at ${formatWhen(row.created_at, s?.timezone ?? this.store.cfg.browser.timezone)}. The user is not in the conversation right now: finish the work and report the result directly, write anything that needs the user's decision or confirmation into the result, do not ask a question and wait, and do not create another schedule. When the task or the user's standing agreements say to stay quiet unless something is found (a threshold not reached, nothing new), and this run found nothing to tell: do the whole check all the same, then make the final answer one or two lines on what you checked and found, ending with a line that is exactly <!--nothing-to-report-->. The user is then not notified and the run is kept in the schedule's history only. A check you could not do is not nothing found: when the site refused access, the page would not load or the figure could not be read even after the other sources the task allows, say in one or two lines what could not be checked and what the user could do about it (another store or link, opening the site once themselves), and end with a line that is exactly <!--could-not-check--> instead; the system decides whether this run notifies the user.${blind ? ` The previous ${blind === 1 ? "run" : `${blind} runs in a row`} could not do the check either.` : ""} Never end with an empty final answer.${plan.related.length ? " The background includes the previous run's result, so you can say what changed since then." : ""}${condition}`;
  }
  /** One extra run right now; the regular rhythm is unchanged. */
  runScheduleNow(id: string, userId: string) {
    const s = this.store.scheduleRow(id);
    if (!s || s.owner_id !== userId) throw new ScheduleNotFoundError();
    if (s.status === "done") throw new Error(t().tasks.schedules.ended);
    const resetsAt = this.store.overQuota();
    if (resetsAt !== null) throw new DailyLimitError(resetsAt, this.store.accountZone());
    const taskId = this.fireSchedule(s, Date.now(), true);
    if (!taskId) throw new Error(t().tasks.schedules.stillRunning);
    this.wake();
    return {
      task: this.views.view(this.store.get(taskId)!),
      schedule: this.book.viewSchedule(this.store.scheduleRow(id)!),
    };
  }
}
