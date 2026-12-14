import type { Db } from "../../db.js";
import type { Config } from "../../config.js";
import type { AgentManager } from "../../codex/manager.js";
import type { Claims } from "../resources.js";
import type { TaskPlan } from "../planning.js";
import { readLocale, writeLocale, type Locale } from "../../locale.js";
import { accountTimezone } from "../../quota.js";
import type { QuotaStatus } from "../../../common/usage.js";
import { TaskRow, ScheduleRow, SCHEDULE_MAX_FAILURES, RUN_UNFINISHED, isBlind } from "./shared.js";

/**
 * The one piece every collaborator of the task service shares: the database handle,
 * the reads of task rows, and the little state that is truly common (whether the
 * service is closed, the account's language and its daily tokens). It holds no
 * behaviour of its own; the collaborators decide what a row means and what to write.
 */
export class TaskStore {
  /** Set once by TaskService.close(); every collaborator stops starting new work. */
  closed = false;
  private quotaSource: (() => QuotaStatus) | null = null;
  constructor(
    readonly db: Db,
    readonly cfg: Config,
    readonly agent: AgentManager,
  ) {}
  rows(): TaskRow[] {
    return this.db
      .prepare(
        "SELECT * FROM tasks WHERE (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) ORDER BY created_at, id",
      )
      .all(this.cfg.runtimeUserId ?? null, this.cfg.runtimeUserId ?? null) as unknown as TaskRow[];
  }
  /** rows() narrowed to some statuses (idx_tasks_status): the scheduler and the feed's wait reasons run often and need only these. */
  rowsWithStatus(...statuses: string[]): TaskRow[] {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) AND (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) ORDER BY created_at, id`,
      )
      .all(...statuses, this.cfg.runtimeUserId ?? null, this.cfg.runtimeUserId ?? null) as unknown as TaskRow[];
  }
  /** The supplements merged into a task (idx_tasks_merged). */
  mergedRows(id: string): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM tasks WHERE merged_into=? AND status='merged' ORDER BY created_at, id")
      .all(id) as unknown as TaskRow[];
  }
  /** rows() of one executor session (idx_tasks_execution). */
  sessionRows(executor: string): TaskRow[] {
    return this.db
      .prepare(
        "SELECT * FROM tasks WHERE COALESCE(execution_conversation_id, conversation_id)=? AND (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) ORDER BY created_at, id",
      )
      .all(executor, this.cfg.runtimeUserId ?? null, this.cfg.runtimeUserId ?? null) as unknown as TaskRow[];
  }
  get(id: string): TaskRow | null {
    return (this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as TaskRow) ?? null;
  }
  ownerId(row: TaskRow): string {
    return this.agent.getConversation(row.conversation_id)!.owner_id;
  }
  belongsTo(id: string, userId: string): boolean {
    const row = this.get(id);
    return !!row && this.ownerId(row) === userId;
  }
  executor(row: TaskRow): string {
    return row.execution_conversation_id ?? row.conversation_id;
  }
  /** Referencing an old result while its resumed turn runs supplements that turn. */
  referenceTarget(row: TaskRow): TaskRow | null {
    const ref = row.related_task_id ? this.get(row.related_task_id) : null;
    if (!ref) return null;
    const same = this.sessionRows(this.executor(ref)).filter(
      (t) => t.id !== row.id && t.created_at < row.created_at && !t.merged_into,
    );
    return (
      same
        .filter((t) => ["planning", "needs_input", "waiting", "queued", "running", "stopping"].includes(t.status))
        .at(-1) ?? ref
    );
  }
  /** A task's message with its earlier question and the supplements merged into it. */
  taskContext(row: TaskRow): string {
    const supplements = this.db
      .prepare("SELECT input_text FROM tasks WHERE merged_into=? AND status='merged' ORDER BY created_at")
      .all(row.id) as { input_text: string }[];
    const question = row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan).clarification : null;
    return [
      row.input_text,
      ...(question ? [`This task's earlier question: ${question}`] : []),
      ...supplements.map((r) => `User supplement: ${r.input_text}`),
    ].join("\n\n");
  }
  latestAgentMessage(turnId: string): string | null {
    const events = this.db
      .prepare("SELECT payload FROM events WHERE turn_id=? AND type='item/completed' ORDER BY id DESC LIMIT 20")
      .all(turnId) as Array<{ payload: string }>;
    for (const event of events) {
      try {
        const item = JSON.parse(event.payload).item as { type?: string; text?: string };
        if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim())
          return item.text.trim().slice(-4000);
      } catch {
        /* malformed historical event is not a recall document */
      }
    }
    return null;
  }
  claims(row: TaskRow, plan?: TaskPlan): string[] {
    const { declared, own } = this.held(row, plan);
    return [...new Set([...declared, ...own])];
  }
  /** The dispatcher's claims, apart from what the server reserves for the task alone. */
  held(row: TaskRow, plan?: TaskPlan): Claims {
    const p = plan ?? (row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null);
    if (!p) return { declared: ["all"], own: [] };
    return { declared: p.resources ?? [], own: [`write:${this.cfg.sandbox.containerWorkspaceDir}/tasks/${row.id}`] };
  }
  /** The schedule a task row names (a scheduled run's), when it still exists. */
  scheduleRow(id: string): ScheduleRow | null {
    return (
      (this.db.prepare("SELECT * FROM schedules WHERE id=?").get(id) as unknown as ScheduleRow | undefined) ?? null
    );
  }
  /** How many of the schedule's latest runs in a row ended unfinished, since it was last resumed or changed. */
  scheduleFailures(s: ScheduleRow): number {
    const runs = this.db
      .prepare(
        "SELECT status FROM tasks WHERE schedule_id=? AND created_at>=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT ?",
      )
      .all(s.id, s.streak_from, SCHEDULE_MAX_FAILURES) as Array<{ status: string }>;
    const finished = runs.findIndex((r) => !RUN_UNFINISHED.has(r.status));
    return finished < 0 ? runs.length : finished;
  }
  /** How many of the schedule's runs up to this time in a row could not do their check. */
  blindStreak(scheduleId: string, until: number): number {
    const runs = this.db
      .prepare(
        "SELECT status,result FROM tasks WHERE schedule_id=? AND created_at<=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT 60",
      )
      .all(scheduleId, until) as Array<{ status: string; result: string | null }>;
    const seen = runs.findIndex((r) => r.status !== "completed" || !isBlind(r.result));
    return seen < 0 ? runs.length : seen;
  }
  /** The account's console language: what its user-visible model output is written in. */
  locale(): Locale {
    return readLocale(this.db);
  }
  /** A choice on the settings page. */
  setLocale(locale: Locale): void {
    writeLocale(this.db, locale, "manual");
  }
  /** The language a console opened in: taken once per account, and never over a choice. */
  syncLocale(locale: Locale): boolean {
    return writeLocale(this.db, locale, "open");
  }
  /** A member's daily tokens (src/control/quota.ts): once used up, no new turn starts until the day turns over. */
  setQuota(status: (() => QuotaStatus) | null): void {
    this.quotaSource = status;
  }
  /** Today's use of the daily tokens; null for an account without a limit (the owner). */
  quota(): QuotaStatus | null {
    return this.quotaSource?.() ?? null;
  }
  /** The day's tokens are used up: when they come back. */
  overQuota(): number | null {
    const status = this.quotaSource?.();
    return status?.exceeded ? status.resetsAt : null;
  }
  /** The zone the account signed in from, for saying when the day's tokens come back. */
  accountZone(): string {
    return accountTimezone(this.db) ?? this.cfg.browser.timezone;
  }
}
