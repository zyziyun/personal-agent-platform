import { randomId } from "../../auth/passwords.js";
import type { TaskPlan, PlanningSchedule, ScheduleActionName } from "../planning.js";
import {
  describeSchedule,
  formatWhen,
  MAX_ACTIVE_SCHEDULES,
  nextRun,
  validateSchedule,
  type ScheduleSpec,
} from "../schedules.js";
import { validateCondition, type ConditionCheck, type ScheduleCondition } from "../scheduleCondition.js";
import { t } from "../../i18n/index.js";
import {
  TaskRow,
  ScheduleRow,
  DAILY_FEED,
  isDefaultFeedInstruction,
  FeedMemoryRow,
  SCHEDULE_MAX_FAILURES,
  RUN_UNFINISHED,
  ScheduleNotFoundError,
} from "./shared.js";
import type { TaskStore } from "./store.js";

/**
 * The account's schedules as rows: creating, changing, pausing and cancelling them,
 * and how they read on the schedules page. Firing due runs is ScheduleRunner's.
 */
export class ScheduleBook {
  constructor(private readonly store: TaskStore) {}
  /** A schedule's name as people read it: the built-in feed's (which nobody renames) is in their language. */
  scheduleTitle(s: ScheduleRow): string {
    return s.builtin === DAILY_FEED ? t().tasks.schedules.feedTitle : s.title;
  }
  /** What each run does, as people read it: the feed's default instruction is in their language. */
  scheduleInstruction(s: ScheduleRow): string {
    return s.builtin === DAILY_FEED && isDefaultFeedInstruction(s.instruction)
      ? t().tasks.schedules.feedInstruction
      : s.instruction;
  }
  scheduleLabel(
    s: ScheduleRow,
    run?: TaskRow,
  ): { id: string; title: string; rule: string; builtin?: string; autoPaused?: number } {
    // On the run that tipped it over: the schedule paused itself after this many unfinished runs in a row.
    const autoPaused =
      run &&
      s.status === "paused" &&
      s.paused_for === "failures" &&
      s.last_task_id === run.id &&
      RUN_UNFINISHED.has(run.status);
    return {
      id: s.id,
      title: this.scheduleTitle(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      ...(s.builtin ? { builtin: s.builtin } : {}),
      ...(autoPaused ? { autoPaused: SCHEDULE_MAX_FAILURES } : {}),
    };
  }
  /** Pause a schedule whose runs keep ending unfinished; whether it is paused for that now. */
  pauseIfFailing(id: string): boolean {
    const s = this.store.scheduleRow(id);
    if (!s || s.status !== "active" || this.store.scheduleFailures(s) < SCHEDULE_MAX_FAILURES) return false;
    this.store.db
      .prepare("UPDATE schedules SET status='paused',paused_for='failures',updated_at=? WHERE id=?")
      .run(Date.now(), id);
    return true;
  }
  /** What the daily feed keeps in mind for the account. */
  feedMemory(ownerId: string): FeedMemoryRow[] {
    return this.store.db
      .prepare("SELECT * FROM feed_memory WHERE owner_id=? ORDER BY created_at")
      .all(ownerId) as unknown as FeedMemoryRow[];
  }
  planningSchedules(ownerId: string): PlanningSchedule[] {
    return (
      this.store.db
        .prepare("SELECT * FROM schedules WHERE owner_id=? AND status IN ('active','paused') ORDER BY created_at")
        .all(ownerId) as unknown as ScheduleRow[]
    ).map((s) => ({
      id: s.id,
      title: this.scheduleTitle(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      status: s.status,
      instruction: s.instruction.slice(0, 400),
    }));
  }
  /** Store one schedule for the account (the cap applies however it was asked for); its id, or why not. */
  private insertSchedule(
    ownerId: string,
    s: {
      title: string;
      instruction: string;
      spec: ScheduleSpec;
      nextRunAt: number;
      resources: string[];
      sourceTaskId: string | null;
      condition?: ScheduleCondition | null;
    },
  ): { id: string } | { refused: string } {
    const active = (
      this.store.db
        .prepare("SELECT COUNT(*) AS n FROM schedules WHERE owner_id=? AND status='active' AND builtin IS NULL")
        .get(ownerId) as { n: number }
    ).n;
    if (active >= MAX_ACTIVE_SCHEDULES)
      return { refused: t().tasks.schedules.limitReached(active, MAX_ACTIVE_SCHEDULES) };
    const id = randomId("sched");
    const now = Date.now();
    this.store.db
      .prepare(
        "INSERT INTO schedules (id,owner_id,title,instruction,spec_json,timezone,resources_json,status,next_run_at,source_task_id,created_at,updated_at,condition_json) VALUES (?,?,?,?,?,?,?,'active',?,?,?,?,?)",
      )
      .run(
        id,
        ownerId,
        s.title,
        s.instruction,
        JSON.stringify(s.spec),
        this.store.cfg.browser.timezone,
        JSON.stringify(s.resources),
        s.nextRunAt,
        s.sourceTaskId,
        now,
        now,
        s.condition ? JSON.stringify(s.condition) : null,
      );
    return { id };
  }
  /** What was set up, for the person. */
  private scheduleCreated(
    title: string,
    instruction: string,
    spec: ScheduleSpec,
    nextRunAt: number,
    conditional = false,
  ): string {
    const tz = this.store.cfg.browser.timezone;
    const words = t().tasks.schedules;
    return [
      words.created(title, describeSchedule(spec), tz, formatWhen(nextRunAt, tz)),
      words.eachRun(instruction),
      ...(conditional ? [words.conditional] : []),
      words.manageHint,
    ].join("\n\n");
  }
  /** Store the schedule a plan asked for; the sentence that tells the person what was set up. */
  createSchedule(row: TaskRow, plan: TaskPlan, runningNow = false): string {
    const planned = plan.schedule!;
    const stored = this.insertSchedule(this.store.ownerId(row), {
      title: plan.title,
      instruction: planned.instruction,
      spec: planned.spec,
      nextRunAt: planned.nextRunAt,
      resources: plan.resources,
      sourceTaskId: row.id,
    });
    if ("refused" in stored) return stored.refused;
    if (runningNow)
      return t().tasks.schedules.createdRunningNow(
        describeSchedule(planned.spec),
        formatWhen(planned.nextRunAt, this.store.cfg.browser.timezone),
      );
    return this.scheduleCreated(plan.title, planned.instruction, planned.spec, planned.nextRunAt);
  }
  /**
   * An executor's schedule tool (scheduleTool.ts): set up a schedule for the account,
   * kept here and run as new tasks whatever conversation asked for it.
   */
  createScheduleFor(
    userId: string,
    input: { title?: unknown; instruction?: unknown; schedule?: unknown; needsBrowser?: unknown; condition?: unknown },
  ): { ok: true; message: string; schedule: ScheduleView } | { ok: false; error: string } {
    const words = t().tasks.schedules;
    const title = typeof input.title === "string" ? [...input.title.trim()].slice(0, 40).join("") : "";
    const instruction = typeof input.instruction === "string" ? input.instruction.trim().slice(0, 2000) : "";
    if (!title) return { ok: false, error: words.emptyTitle };
    if (!instruction) return { ok: false, error: words.emptyInstruction };
    const checked = validateSchedule(input.schedule, Date.now(), this.store.cfg.browser.timezone);
    if ("error" in checked) return { ok: false, error: checked.error };
    const condition = input.condition === undefined ? { condition: null } : validateCondition(input.condition);
    if ("error" in condition) return { ok: false, error: condition.error };
    const stored = this.insertSchedule(userId, {
      title,
      instruction,
      spec: checked.spec,
      nextRunAt: checked.next,
      resources: input.needsBrowser === false ? [] : ["browser"],
      sourceTaskId: null,
      condition: condition.condition,
    });
    if ("refused" in stored) return { ok: false, error: stored.refused };
    return {
      ok: true,
      message: this.scheduleCreated(title, instruction, checked.spec, checked.next, !!condition.condition),
      schedule: this.viewSchedule(this.store.scheduleRow(stored.id)!),
    };
  }
  /**
   * Change one of the account's schedules: its name, what each run does, its rule, whether
   * runs use the browser. A new rule counts its runs (maxRuns) afresh from now, and an ended
   * schedule with runs ahead starts again within the active cap. The built-in feed is
   * changed through its own settings instead.
   */
  updateScheduleFor(
    userId: string,
    input: {
      id?: unknown;
      title?: unknown;
      instruction?: unknown;
      schedule?: unknown;
      needsBrowser?: unknown;
      condition?: unknown;
    },
  ): { ok: true; message: string; schedule: ScheduleView } | { ok: false; error: string; code?: "not_found" } {
    const words = t().tasks.schedules;
    const s = this.store.scheduleRow(String(input.id ?? ""));
    if (!s || s.owner_id !== userId) return { ok: false, error: words.notFound, code: "not_found" };
    if (s.builtin) return { ok: false, error: words.builtinFeed(this.scheduleTitle(s)) };
    let title = s.title,
      instruction = s.instruction,
      resources = s.resources_json;
    if (input.title !== undefined) {
      title = typeof input.title === "string" ? [...input.title.trim()].slice(0, 40).join("") : "";
      if (!title) return { ok: false, error: words.emptyTitle };
    }
    if (input.instruction !== undefined) {
      instruction = typeof input.instruction === "string" ? input.instruction.trim().slice(0, 2000) : "";
      if (!instruction) return { ok: false, error: words.emptyInstruction };
    }
    if (typeof input.needsBrowser === "boolean") resources = JSON.stringify(input.needsBrowser ? ["browser"] : []);
    // A new or removed condition starts without the old one's last check.
    let condition = s.condition_json,
      lastCheck = s.last_check_json;
    if (input.condition !== undefined) {
      const checked = validateCondition(input.condition);
      if ("error" in checked) return { ok: false, error: checked.error };
      const next = checked.condition ? JSON.stringify(checked.condition) : null;
      if (next !== condition) {
        condition = next;
        lastCheck = null;
      }
    }
    const now = Date.now();
    let spec = JSON.parse(s.spec_json) as ScheduleSpec,
      next = s.next_run_at,
      status = s.status,
      runCount = s.run_count;
    if (input.schedule !== undefined) {
      const checked = validateSchedule(input.schedule, now, s.timezone);
      if ("error" in checked) return { ok: false, error: checked.error };
      ({ spec, next } = checked);
      runCount = 0;
      if (status === "done") {
        const active = (
          this.store.db
            .prepare("SELECT COUNT(*) AS n FROM schedules WHERE owner_id=? AND status='active' AND builtin IS NULL")
            .get(userId) as { n: number }
        ).n;
        if (active >= MAX_ACTIVE_SCHEDULES)
          return { ok: false, error: words.limitRestart(active, MAX_ACTIVE_SCHEDULES) };
        status = "active";
      }
    }
    // A changed schedule starts over: earlier unfinished runs no longer count against it.
    this.store.db
      .prepare(
        "UPDATE schedules SET title=?,instruction=?,spec_json=?,resources_json=?,status=?,next_run_at=?,run_count=?,condition_json=?,last_check_json=?,paused_for=?,streak_from=?,updated_at=? WHERE id=?",
      )
      .run(
        title,
        instruction,
        JSON.stringify(spec),
        resources,
        status,
        status === "done" ? null : next,
        runCount,
        condition,
        lastCheck,
        status === "paused" ? s.paused_for : null,
        now,
        now,
        s.id,
      );
    const tz = s.timezone;
    const when =
      status === "paused"
        ? words.updatedPaused
        : status === "done"
          ? words.updatedDone
          : words.updatedNext(formatWhen(next!, tz));
    return {
      ok: true,
      message: [
        words.updated(title, describeSchedule(spec), tz, when),
        words.eachRun(instruction),
        ...(condition ? [words.conditional] : []),
      ].join("\n\n"),
      schedule: this.viewSchedule(this.store.scheduleRow(s.id)!),
    };
  }
  /** Pause, resume or cancel one of the owner's schedules; the sentence that says what happened. */
  applyScheduleAction(ownerId: string, id: string, action: ScheduleActionName): string {
    const words = t().tasks.schedules;
    const s = this.store.scheduleRow(id);
    if (!s || s.owner_id !== ownerId) return words.missing;
    const now = Date.now();
    const title = this.scheduleTitle(s);
    if (action === "cancel" && s.builtin) {
      this.store.db
        .prepare("UPDATE schedules SET status='paused',paused_for=NULL,updated_at=? WHERE id=?")
        .run(now, id);
      return words.builtinClosed(title);
    }
    if (action === "cancel") {
      this.store.db.prepare("DELETE FROM schedules WHERE id=?").run(id);
      return words.cancelled(title);
    }
    if (action === "pause") {
      this.store.db
        .prepare("UPDATE schedules SET status='paused',paused_for=NULL,updated_at=? WHERE id=?")
        .run(now, id);
      return words.paused(title);
    }
    const next = nextRun(JSON.parse(s.spec_json) as ScheduleSpec, now, s.timezone);
    if (next === null) {
      this.store.db
        .prepare("UPDATE schedules SET status='done',next_run_at=NULL,paused_for=NULL,updated_at=? WHERE id=?")
        .run(now, id);
      return words.noNextRun(title);
    }
    // Resumed by the person: the unfinished runs before this no longer count.
    this.store.db
      .prepare(
        "UPDATE schedules SET status='active',next_run_at=?,paused_for=NULL,streak_from=?,updated_at=? WHERE id=?",
      )
      .run(next, now, now, id);
    return words.resumed(title, formatWhen(next, s.timezone));
  }
  viewSchedule(s: ScheduleRow) {
    const last = s.last_task_id ? this.store.get(s.last_task_id) : null;
    return {
      id: s.id,
      title: this.scheduleTitle(s),
      instruction: this.scheduleInstruction(s),
      rule: describeSchedule(JSON.parse(s.spec_json) as ScheduleSpec),
      spec: JSON.parse(s.spec_json) as ScheduleSpec,
      needsBrowser: (JSON.parse(s.resources_json) as string[]).includes("browser"),
      status: s.status,
      timezone: s.timezone,
      nextRunAt: s.next_run_at,
      nextRunText: s.next_run_at ? formatWhen(s.next_run_at, s.timezone) : null,
      lastRunAt: s.last_run_at,
      lastTask: last ? { id: last.id, status: last.status } : null,
      runCount: s.run_count,
      createdAt: s.created_at,
      builtin: s.builtin,
      condition: s.condition_json ? (JSON.parse(s.condition_json) as ScheduleCondition) : null,
      lastCheck: s.last_check_json ? (JSON.parse(s.last_check_json) as ConditionCheck) : null,
      // Its own mark: how many latest runs in a row ended unfinished, and whether it paused itself over that.
      failures: this.store.scheduleFailures(s),
      pausedFor: s.status === "paused" ? s.paused_for : null,
      ...(s.builtin === DAILY_FEED
        ? {
            feed: {
              customized: !isDefaultFeedInstruction(s.instruction),
              memory: this.feedMemory(s.owner_id).map((m) => ({
                id: m.id,
                kind: m.kind,
                text: m.text,
                source: m.source,
              })),
            },
          }
        : {}),
    };
  }
  listSchedules(userId: string) {
    return (
      this.store.db
        .prepare(
          "SELECT * FROM schedules WHERE owner_id=? ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, next_run_at, created_at DESC",
        )
        .all(userId) as unknown as ScheduleRow[]
    ).map((s) => this.viewSchedule(s));
  }
  /** Pause, resume or cancel from the schedules page. */
  changeSchedule(id: string, userId: string, action: ScheduleActionName) {
    const s = this.store.scheduleRow(id);
    if (!s || s.owner_id !== userId) throw new ScheduleNotFoundError();
    const message = this.applyScheduleAction(userId, id, action);
    const after = this.store.scheduleRow(id);
    return { message, schedule: after ? this.viewSchedule(after) : null };
  }
}

export type ScheduleView = ReturnType<ScheduleBook["viewSchedule"]>;
