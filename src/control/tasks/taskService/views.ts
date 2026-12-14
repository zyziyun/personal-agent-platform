import type { TurnAttachment } from "../../codex/manager.js";
import { claimsConflict } from "../resources.js";
import type { TaskPlan } from "../planning.js";
import { isSupportCard } from "../support.js";
import { t } from "../../i18n/index.js";
import {
  ATTENTION_STATUSES,
  DONE_STATUSES,
  WORKING_STATUSES,
  type TaskBucket,
  type TaskCounts,
  type TaskFilter,
  type TaskListPage,
} from "../../../common/taskList.js";
import {
  TaskRow,
  DAILY_FEED,
  FEED_MARKERS,
  NOTHING_TO_REPORT,
  COULD_NOT_CHECK,
  isBlind,
  tellsBlindRun,
  TERMINAL,
  encodeCursor,
  decodeCursor,
  HANDBACK_PREFIX,
  DISPATCHED,
} from "./shared.js";
import type { TaskStore } from "./store.js";
import type { ScheduleBook } from "./scheduleBook.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/** What the console reads about tasks: one task's card, the feed, the files page and the task list. */
export class TaskViews {
  constructor(
    private readonly store: TaskStore,
    private readonly book: ScheduleBook,
  ) {}
  /** The task whose execution session this conversation is (the newest one sharing it). */
  taskForConversation(conversationId: string): { id: string; title: string } | null {
    const row = this.store.db
      .prepare(
        "SELECT id,title FROM tasks WHERE COALESCE(execution_conversation_id,conversation_id)=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(conversationId) as { id: string; title: string } | undefined;
    return row ?? null;
  }
  /** Polled every few seconds (vault autofill, push): one indexed lookup, not the whole table. */
  hasRunning(): boolean {
    const owner = this.store.cfg.runtimeUserId ?? null;
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM tasks WHERE status IN (${[...DISPATCHED].map(() => "?").join(",")}) AND (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) LIMIT 1`,
      )
      .get(...DISPATCHED, owner, owner);
  }
  ownsConversation(id: string): boolean {
    return !!this.store.db.prepare("SELECT 1 FROM tasks WHERE conversation_id=?").get(id);
  }
  view(row: TaskRow) {
    const plan = row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null;
    const turn = row.turn_id
      ? (this.store.db.prepare("SELECT started_at FROM turns WHERE id=?").get(row.turn_id) as
          { started_at: number | null } | undefined)
      : undefined;
    const parent = row.merged_into ? this.store.get(row.merged_into) : null;
    const s = row.schedule_id ? this.store.scheduleRow(row.schedule_id) : null;
    return {
      // A feed run is named after the feed, in the language it is shown in.
      id: row.id,
      revision: row.revision,
      title: s?.builtin === DAILY_FEED && row.title === s.title ? this.book.scheduleTitle(s) : row.title,
      text: row.input_text,
      conversationId: this.store.executor(parent ?? row),
      mergedInto: row.merged_into,
      mergedTitle: parent?.title ?? null,
      // The id the console sent it under: a message shown before the server answered is matched by it.
      clientMessageId: row.client_message_id,
      // A task waiting for the person carries what its executor wrote before the question (the draft it asks about).
      status: row.status,
      result: TERMINAL.has(row.status) || row.status === "needs_input" ? this.shownResult(row) : null,
      error: row.error,
      // A scheduled run with nothing to tell: the feed leaves it out, the schedule's history keeps it.
      quiet: this.quietRun(row),
      attachments: JSON.parse(row.attachments_json) as TurnAttachment[],
      relatedTaskId: row.related_task_id,
      relatedTaskTitle: row.related_task_id ? (this.store.get(row.related_task_id)?.title ?? null) : null,
      description: plan?.description ?? null,
      // What its executor has said so far in this run: the card shows it while the task works.
      messages: ["running", "stopping"].includes(row.status) && row.turn_id ? this.interimMessages(row.turn_id) : [],
      waitReason: this.waitReason(row),
      clarification: row.status === "needs_input" ? (plan?.clarification ?? null) : null,
      options: row.status === "needs_input" ? (plan?.options ?? null) : null,
      form: row.status === "needs_input" ? (plan?.form ?? null) : null,
      dependencies: plan?.dependencies ?? [],
      createdAt: row.created_at,
      startedAt: turn?.started_at ?? null,
      completedAt: row.completed_at,
      schedule: row.schedule_id
        ? s
          ? this.book.scheduleLabel(s, row)
          : { id: row.schedule_id, title: row.title, rule: t().tasks.schedules.deleted }
        : null,
      // A support card (support.ts): nobody typed it, so the console shows a support note instead.
      support: isSupportCard(row.client_message_id),
      // Sent by handing the browser back (continueAfterHandBack): the console shows a note, not the person's message.
      handBack: row.client_message_id.startsWith(HANDBACK_PREFIX),
      approvals: TERMINAL.has(row.status) ? 0 : this.store.agent.listPendingRequests(this.store.executor(row)).length,
    };
  }
  private waitReason(row: TaskRow): { label: string; message: string } | null {
    if (!["waiting", "merging"].includes(row.status) || !row.plan_json) return null;
    const words = t().tasks.waiting;
    const plan = JSON.parse(row.plan_json) as TaskPlan;
    const reference = this.store.referenceTarget(row);
    if (reference?.status === "stopping")
      return { label: words.stopping, message: words.stoppingMessage(reference.title) };
    const dependency = plan.dependencies.map((id) => this.store.get(id)).find((t) => t && t.status !== "completed");
    if (dependency) return { label: words.dependency, message: words.dependencyMessage(dependency.title) };
    const parent = row.merged_into ? this.store.get(row.merged_into) : null;
    const claims = parent ? [...this.store.claims(parent), ...this.store.claims(row)] : this.store.claims(row);
    const active = this.store.rowsWithStatus(...DISPATCHED).filter((t) => t.id !== parent?.id);
    const blocker = active.find((t) =>
      (parent ? [parent, row] : [row]).some((mine) => claimsConflict(this.store.held(mine), this.store.held(t))),
    );
    if (blocker) {
      const browser = claims.includes("browser") && this.store.claims(blocker).includes("browser");
      return {
        label: browser ? words.browser : words.files,
        message: words.busyMessage(
          this.store.ownerId(blocker) === this.store.ownerId(row) ? blocker.title : null,
          browser,
        ),
      };
    }
    if (!parent && active.length >= this.store.cfg.agent.maxConcurrentTurns)
      return { label: words.slot, message: words.slotMessage(this.store.cfg.agent.maxConcurrentTurns) };
    return {
      label: parent ? words.appending : words.starting,
      message: parent ? words.appendingMessage : words.startingMessage,
    };
  }
  /** One page of the main feed: the latest `limit` tasks (the first screen shows only these), older ones by `before`. */
  list(before = Number.MAX_SAFE_INTEGER, userId = OWNER_USER_ID, limit = 20) {
    const rows = this.store.db
      .prepare(
        "SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND created_at < ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(userId, before, limit + 1) as unknown as TaskRow[];
    const page = rows.slice(0, limit);
    const nextBefore = rows.length > limit ? page.at(-1)!.created_at : null;
    // Polls must also update older unfinished work after a long burst of messages.
    const pending =
      before === Number.MAX_SAFE_INTEGER
        ? (this.store.db
            .prepare(
              "SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND status NOT IN ('completed','failed','interrupted','unknown','merged')",
            )
            .all(userId) as unknown as TaskRow[])
        : [];
    // An old running task can finish outside the admission-time page. Keep
    // recent reports in the live feed too, so it never gets stuck at Working.
    const finished =
      before === Number.MAX_SAFE_INTEGER
        ? (this.store.db
            .prepare(
              "SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND completed_at IS NOT NULL ORDER BY completed_at DESC LIMIT ?",
            )
            .all(userId, limit) as unknown as TaskRow[])
        : [];
    const merged = new Map([...page, ...pending, ...finished].map((r) => [r.id, r]));
    return {
      tasks: [...merged.values()].sort((a, b) => a.created_at - b.created_at).map((r) => this.view(r)),
      nextBefore,
    };
  }
  /**
   * The files page: the main session's replies that name a path in the workspace, newest
   * first, `limit` at a time (older ones by `before`). Only replies already shown count.
   * The console picks the files out of each reply with the same Markdown parser it shows
   * the reply with, so the page lists exactly the files the conversation shows as cards
   * (web links are not files), and leaves out what the person sent.
   */
  files(userId: string, before = Number.MAX_SAFE_INTEGER, limit = 40) {
    const shown = [...TERMINAL, "needs_input"];
    const named = `%${this.store.cfg.sandbox.containerWorkspaceDir.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND created_at < ?
            AND status IN (${shown.map(() => "?").join(",")}) AND result LIKE ? ESCAPE '\\'
            ORDER BY created_at DESC LIMIT ?`,
      )
      .all(userId, before, ...shown, named, limit + 1) as unknown as TaskRow[];
    const page = rows.slice(0, limit);
    return {
      messages: page.map((row) => ({
        taskId: row.id,
        title: row.title,
        createdAt: row.created_at,
        completedAt: row.completed_at,
        result: this.shownResult(row) ?? "",
      })),
      nextBefore: rows.length > limit ? page.at(-1)!.created_at : null,
    };
  }
  /**
   * The task list: counts over all of the account's tasks (narrowed only by the
   * search) and one page of the filtered list. Under "all", the person's turn and
   * running work come first; everything else is newest first by when it finished,
   * else when it was asked. `asking` names the task conversations whose browser
   * waits on the person (that state lives in the tab record, not in this table).
   */
  page(opts: {
    userId: string;
    filter: TaskFilter;
    query?: string;
    cursor?: string | null;
    limit?: number;
    asking?: string[];
  }): TaskListPage<TaskView> {
    const quoted = (statuses: readonly string[]) => statuses.map((s) => `'${s}'`).join(",");
    const query = (opts.query ?? "").trim();
    const params: Record<string, string | number> = { user: opts.userId, asking: JSON.stringify(opts.asking ?? []) };
    let search = "";
    if (query) {
      params.like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      search = ` AND (${["t.title", "t.input_text", "t.result", "json_extract(t.plan_json,'$.description')", "json_extract(t.plan_json,'$.clarification')", "s.title"].map((c) => `${c} LIKE @like ESCAPE '\\'`).join(" OR ")})`;
    }
    const base = `SELECT t.*, COALESCE(t.completed_at, t.created_at) AS at,
            CASE WHEN t.status IN (${quoted(ATTENTION_STATUSES)}) OR COALESCE(t.execution_conversation_id, t.conversation_id) IN (SELECT value FROM json_each(@asking)) THEN 'attention'
                 WHEN t.status IN (${quoted(WORKING_STATUSES)}) THEN 'working'
                 WHEN t.status IN (${quoted(DONE_STATUSES)}) THEN 'done' ELSE 'stopped' END AS bucket
            FROM tasks t LEFT JOIN schedules s ON s.id = t.schedule_id
            WHERE t.merged_into IS NULL AND t.conversation_id IN (SELECT id FROM conversations WHERE owner_id = @user)${search}`;
    const counts: TaskCounts = { all: 0, attention: 0, working: 0, done: 0, stopped: 0 };
    for (const row of this.store.db
      .prepare(`SELECT bucket, COUNT(*) AS n FROM (${base}) GROUP BY bucket`)
      .all(params) as {
      bucket: TaskBucket;
      n: number;
    }[]) {
      counts[row.bucket] = row.n;
      counts.all += row.n;
    }
    const rank = opts.filter === "all" ? "CASE bucket WHEN 'attention' THEN 0 WHEN 'working' THEN 1 ELSE 2 END" : "0";
    let where = opts.filter === "all" ? "1" : "bucket = @filter";
    if (opts.filter !== "all") params.filter = opts.filter;
    if (opts.cursor) {
      const [rk, at, id] = decodeCursor(opts.cursor);
      Object.assign(params, { rk, at, id });
      where += " AND (rk > @rk OR (rk = @rk AND (at < @at OR (at = @at AND id < @id))))";
    }
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 30), 1), 200);
    params.limit = limit + 1;
    const rows = this.store.db
      .prepare(
        `SELECT * FROM (SELECT b.*, ${rank} AS rk FROM (${base}) b) WHERE ${where} ORDER BY rk, at DESC, id DESC LIMIT @limit`,
      )
      .all(params) as unknown as (TaskRow & { rk: number; at: number })[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      counts,
      tasks: page.map((r) => this.view(r)),
      nextCursor: rows.length > limit && last ? encodeCursor([last.rk, last.at, last.id]) : null,
    };
  }
  /** The text messages an executor wrote during a turn, before its final answer (the last few). */
  private interimMessages(turnId: string): string[] {
    const events = this.store.db
      .prepare(
        "SELECT payload FROM events WHERE turn_id=? AND type='item/completed' AND payload LIKE '%\"agentMessage\"%' ORDER BY id DESC LIMIT 3",
      )
      .all(turnId) as Array<{ payload: string }>;
    const texts: string[] = [];
    for (const event of events) {
      try {
        const item = JSON.parse(event.payload).item as { type?: string; text?: string; phase?: string };
        if (
          item.type === "agentMessage" &&
          item.phase !== "final_answer" &&
          typeof item.text === "string" &&
          item.text.trim()
        )
          texts.unshift(item.text.trim().slice(0, 1000));
      } catch {
        /* a malformed historical event is skipped */
      }
    }
    return texts;
  }
  /** A feed run's machine lines (topics, nothing-today) stay out of what the person reads. */
  shownResult(row: TaskRow): string | null {
    if (!row.result || !row.schedule_id) return row.result;
    if (this.store.scheduleRow(row.schedule_id)?.builtin !== DAILY_FEED)
      return row.result.replace(NOTHING_TO_REPORT, "\n").replace(COULD_NOT_CHECK, "\n").trim() || null;
    return row.result.replace(FEED_MARKERS, "\n").trim();
  }
  /**
   * A scheduled run (not the daily feed) that finished with nothing to tell the person: it said so
   * with the marker (an empty final answer is recorded as the marker alone). It is kept in the schedule's history only.
   */
  quietRun(row: TaskRow): boolean {
    if (
      !row.schedule_id ||
      row.status !== "completed" ||
      this.store.scheduleRow(row.schedule_id)?.builtin === DAILY_FEED
    )
      return false;
    if (isBlind(row.result)) return !tellsBlindRun(this.store.blindStreak(row.schedule_id, row.created_at));
    NOTHING_TO_REPORT.lastIndex = 0;
    return NOTHING_TO_REPORT.test(row.result ?? "");
  }
}

/** A task as the console sees it. */
export type TaskView = ReturnType<TaskViews["view"]>;
