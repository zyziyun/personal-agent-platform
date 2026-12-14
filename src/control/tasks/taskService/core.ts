import { createHash } from "node:crypto";
import type { Jev } from "../../jev.js";
import type { Db } from "../../db.js";
import type { Config } from "../../config.js";
import { AgentManager, type CodexSessionLike, type TurnAttachment } from "../../codex/manager.js";
import { claimsConflict, type Claims, type ResourceSandbox } from "../resources.js";
import type { TaskPlan } from "../planning.js";
import { isSupportCard } from "../support.js";
import { TaskRecall } from "../recall.js";
import { formatTimeline, type TimelineEntry } from "../context.js";
import { decideEffort, EFFORT_QUESTION, effortQuestion, type AutoEffort, type EffortDecision } from "../effort.js";
import { describeSchedule, formatWhen, type ScheduleSpec } from "../schedules.js";
import { readLocale, writeLocale, type Locale } from "../../locale.js";
import type { SharePage } from "../../share/share.js";
import type { Widget } from "../../widgets/widgets.js";
import { t } from "../../i18n/index.js";
import { kbBrief } from "../../taskKb/read.js";
import { accountTimezone } from "../../quota.js";
import type { QuotaStatus } from "../../../common/usage.js";
import type { EnvInfo } from "../../envs/catalog.js";
import { envBrief } from "../../envs/policy.js";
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
  ScheduleRow,
  DAILY_FEED,
  isDefaultFeedInstruction,
  FEED_EMPTY,
  NOTHING_TO_REPORT,
  COULD_NOT_CHECK,
  isBlind,
  tellsBlindRun,
  FEED_MARKERS,
  SCHEDULE_MAX_FAILURES,
  RUN_UNFINISHED,
  TERMINAL,
  WIDGETS_SHOWN,
  SHAREPAGES_SHOWN,
  encodeCursor,
  decodeCursor,
  GADGET_PREFIX,
  HANDBACK_PREFIX,
  DISPATCHED,
} from "./shared.js";

/**
 * The task service's state and its reads: task rows, the views the console gets, the
 * account's settings the service is given, and the schedule rows a task view names.
 * The layers above add behaviour in the order a message moves through them.
 */
export abstract class TaskServiceCore {
  protected closed = false;
  protected planning = false;
  protected merging = false;
  protected mergeAgain = false;
  protected scheduled = false;
  protected ticker: ReturnType<typeof setInterval> | null = null;
  /** Schedules whose condition is being checked right now. */
  protected checking = new Set<string>();
  /** Starts a container stopped for idleness before a condition check (the idle manager's, when there is one). */
  protected sandboxWake: (() => Promise<void>) | null = null;
  /** Told when a task finishes, fails or needs an answer (phone notifications). */
  protected notifier: ((task: ReturnType<TaskServiceCore["view"]>) => void) | null = null;
  readonly recall: TaskRecall;
  constructor(
    protected db: Db,
    protected cfg: Config,
    protected agent: AgentManager,
    protected codex: CodexSessionLike,
    protected resourceSandbox?: ResourceSandbox,
    protected jev?: Jev,
  ) {
    this.recall = new TaskRecall(db);
  }
  protected rows(): TaskRow[] {
    return this.db
      .prepare(
        "SELECT * FROM tasks WHERE (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) ORDER BY created_at, id",
      )
      .all(this.cfg.runtimeUserId ?? null, this.cfg.runtimeUserId ?? null) as unknown as TaskRow[];
  }
  /** rows() narrowed to some statuses (idx_tasks_status): the scheduler and the feed's wait reasons run often and need only these. */
  protected rowsWithStatus(...statuses: string[]): TaskRow[] {
    return this.db
      .prepare(
        `SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) AND (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) ORDER BY created_at, id`,
      )
      .all(...statuses, this.cfg.runtimeUserId ?? null, this.cfg.runtimeUserId ?? null) as unknown as TaskRow[];
  }
  /** The supplements merged into a task (idx_tasks_merged). */
  protected mergedRows(id: string): TaskRow[] {
    return this.db
      .prepare("SELECT * FROM tasks WHERE merged_into=? AND status='merged' ORDER BY created_at, id")
      .all(id) as unknown as TaskRow[];
  }
  /** rows() of one executor session (idx_tasks_execution). */
  protected sessionRows(executor: string): TaskRow[] {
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
  protected executor(row: TaskRow): string {
    return row.execution_conversation_id ?? row.conversation_id;
  }
  protected releaseHumanTabs: ((key: string) => Promise<number>) | null = null;
  setSandboxWake(wake: () => Promise<void>): void {
    this.sandboxWake = wake;
  }
  protected onCompleted: ((taskId: string) => void) | null = null;
  /** Told of every task that finished as completed (the knowledge maintainer reads them). */
  onTaskCompleted(listener: (taskId: string) => void): void {
    this.onCompleted = listener;
  }
  /** How to hand a task's browser tabs back from the person to its agent (set where the tab server lives). */
  setHumanTabRelease(release: (key: string) => Promise<number>): void {
    this.releaseHumanTabs = release;
  }
  /**
   * A message to a task means the person is back with its agent: tabs they took over
   * are handed back, or the agent would keep waiting for a hand-back nobody gives.
   */
  protected async handBackTabs(key: string): Promise<number> {
    try {
      return (await this.releaseHumanTabs?.(key)) ?? 0;
    } catch {
      return 0;
    }
  }
  /** The identity a task's browser tabs are recorded under: its execution conversation. */
  browserKey(id: string): string | null {
    const row = this.get(id);
    return row ? this.executor(row) : null;
  }
  /** Referencing an old result while its resumed turn runs supplements that turn. */
  protected referenceTarget(row: TaskRow): TaskRow | null {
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
  setNotifier(notifier: ((task: ReturnType<TaskServiceCore["view"]>) => void) | null): void {
    this.notifier = notifier;
  }
  /** The account's sharepages, so its executor knows what it already built and what their data holds. */
  /** The personal knowledge base's best matches, then each shared library's, under its name. */
  knowledgeBrief(userId: string, query: string): { text: string; version: string } | null {
    const parts: string[] = [];
    const own = kbBrief(this.db, userId, query);
    if (own) parts.push(own.text);
    let libraries: Array<{ db: Db; id: string; name: string }> = [];
    try {
      libraries = this.libraries?.(userId) ?? [];
    } catch {
      /* a library that cannot be read adds nothing */
    }
    for (const lib of libraries) {
      const brief = kbBrief(lib.db, lib.id, query, 400);
      if (brief) parts.push(`From the shared knowledge base "${lib.name}" (kept with other people):\n${brief.text}`);
    }
    if (!parts.length) return null;
    const text = parts.join("\n");
    return { text, version: createHash("sha256").update(text).digest("hex").slice(0, 8) };
  }
  setSharepages(list: ((userId: string) => SharePage[]) | null): void {
    this.sharepages = list;
  }
  /** The shared knowledge bases an account reads (docs/SHARED-KB.md), for the notes a task starts with. */
  setSharedLibraries(list: ((userId: string) => Array<{ db: Db; id: string; name: string }>) | null): void {
    this.libraries = list;
  }
  protected libraries: ((userId: string) => Array<{ db: Db; id: string; name: string }>) | null = null;
  protected sharepages: ((userId: string) => SharePage[]) | null = null;
  /** The account's sharepages for an execution prompt: the most recently active first, each with its tables. */
  protected sharepagesNote(row: TaskRow): string | null {
    let pages: SharePage[];
    try {
      pages = this.sharepages?.(this.ownerId(row)) ?? [];
    } catch {
      return null;
    }
    if (!pages.length) return null;
    const active = (p: SharePage) => Math.max(p.updatedAt, ...p.tables.map((t) => t.updatedAt));
    const when = (ts: number) => formatWhen(ts, this.cfg.browser.timezone);
    const shown = [...pages].sort((a, b) => active(b) - active(a)).slice(0, SHAREPAGES_SHOWN);
    const lines = shown.map(
      (p) =>
        `- ${p.name} "${p.title}" ${p.url} (published ${when(p.updatedAt)}${p.updatedBy ? ` by collaborator "${p.updatedBy}"` : ""}${p.restoredFrom ? `, restored from the version of ${when(p.restoredFrom)}` : ""}${p.collaborators ? `; ${p.collaborators} collaborator${p.collaborators > 1 ? "s" : ""}` : ""}${p.offlineAt ? `; OFFLINE since ${when(p.offlineAt)}: the user took it down in the console, so its link answers 404; publishing keeps it offline, and only the user can put it back online there` : ""})${
          p.tables.length
            ? `; tables: ${p.tables.map((t) => `${t.name} (${t.permission}, ${t.records} records${t.records ? `, last change ${when(t.updatedAt)}` : ""})`).join(", ")}`
            : "; no data tables"
        }`,
    );
    return [
      `The user's sharepages (web pages and mini apps published for them; ${pages.length} in all${pages.length > shown.length ? `, the ${shown.length} most recently active listed` : ""}). When this message is about one of them, work on that sharepage with the sharepages skill: read or change its data with its data commands, and to change the page, pull it, edit, and publish again under the same name so the link stays. The data reflects what visitors and the user did since; it is the user's, so do not delete or overwrite it unless asked. A page with collaborators is also changed by other people's agents: pull it before changing it:`,
      ...lines,
    ].join("\n");
  }
  /** The account's widgets, so its executor reuses and improves them instead of building another. */
  /** The account's execution environments as they are now (EnvRegistry.snapshot), when the runtime runs with them (PA_EXEC_ENVS). */
  setEnvs(list: ((ownerId: string) => EnvInfo[]) | null): void {
    this.envs = list;
  }
  protected envs: ((ownerId: string) => EnvInfo[]) | null = null;
  /** What is online now and the device the user typed on (docs/EXEC-ENVS.md); none for a gadget, or with the environments off. */
  protected envBriefFor(row: TaskRow): string | null {
    if (!this.envs || !this.cfg.env) return null;
    return envBrief(this.envs(this.ownerId(row)), row.schedule_id ? null : row.client_platform) || null;
  }
  /** A member's daily tokens (src/control/quota.ts): once used up, no new turn starts until the day turns over. */
  setQuota(status: (() => QuotaStatus) | null): void {
    this.quotaSource = status;
  }
  /** When the person last had the console open (their sessions, kept in the main database); null when unknown. */
  setLastOpened(at: (() => number | null) | null): void {
    this.lastOpened = at;
  }
  protected lastOpened: (() => number | null) | null = null;
  protected quotaSource: (() => QuotaStatus) | null = null;
  /** Today's use of the daily tokens; null for an account without a limit (the owner). */
  quota(): QuotaStatus | null {
    return this.quotaSource?.() ?? null;
  }
  /** The day's tokens are used up: when they come back. */
  protected overQuota(): number | null {
    const status = this.quotaSource?.();
    return status?.exceeded ? status.resetsAt : null;
  }
  /** The zone the account signed in from, for saying when the day's tokens come back. */
  protected accountZone(): string {
    return accountTimezone(this.db) ?? this.cfg.browser.timezone;
  }
  setWidgets(list: ((userId: string) => Widget[]) | null): void {
    this.widgets = list;
  }
  protected widgets: ((userId: string) => Widget[]) | null = null;
  protected widgetsNote(row: TaskRow): string | null {
    if (!this.widgets) return null;
    let widgets: Widget[];
    try {
      widgets = this.widgets(this.ownerId(row));
    } catch {
      return null;
    }
    const intro =
      "Widgets: when content would read better as an interactive or visual component than as text (a board, timeline, comparison, tracker, calculator, live view), show it with a widget block in your reply; the widgets skill says how to build, publish and embed one.";
    if (!widgets.length) return intro;
    const shown = widgets.slice(0, WIDGETS_SHOWN);
    return [
      `${intro} The user's widgets (${widgets.length}${widgets.length > shown.length ? `, the ${shown.length} most recently changed listed` : ""}); reuse or improve one that fits before building a new one:`,
      ...shown.map((w) => `- ${w.name} "${w.title}": ${w.description.replace(/\s+/g, " ").slice(0, 300)}`),
    ].join("\n");
  }
  /** Tell the notifier about a status this task just reached, if it is news for the person. */
  protected notifyChange(id: string, before: string): void {
    const row = this.get(id);
    if (!row || row.status === before || row.merged_into) return;
    // Before the news goes out: a run that tips its schedule into a pause is told as that.
    if (row.schedule_id) this.pauseIfFailing(row.schedule_id);
    if (!this.notifier) return;
    // A daily feed with nothing to say stays silent on the phone.
    if (
      row.schedule_id &&
      FEED_EMPTY.test(row.result ?? "") &&
      this.scheduleRow(row.schedule_id)?.builtin === DAILY_FEED
    )
      return;
    // A scheduled check with nothing to tell does not ring either.
    if (this.quietRun(row)) return;
    // The gadget speaks its own answers; the phone stays quiet.
    if (row.client_message_id.startsWith(GADGET_PREFIX)) return;
    if (["completed", "failed", "unknown", "needs_input"].includes(row.status)) {
      try {
        this.notifier(this.view(row));
      } catch {
        /* a notification never breaks the task flow */
      }
    }
  }
  /** The task whose execution session this conversation is (the newest one sharing it). */
  taskForConversation(conversationId: string): { id: string; title: string } | null {
    const row = this.db
      .prepare(
        "SELECT id,title FROM tasks WHERE COALESCE(execution_conversation_id,conversation_id)=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(conversationId) as { id: string; title: string } | undefined;
    return row ?? null;
  }
  /** Polled every few seconds (vault autofill, push): one indexed lookup, not the whole table. */
  hasRunning(): boolean {
    const owner = this.cfg.runtimeUserId ?? null;
    return !!this.db
      .prepare(
        `SELECT 1 FROM tasks WHERE status IN (${[...DISPATCHED].map(() => "?").join(",")}) AND (? IS NULL OR conversation_id IN (SELECT id FROM conversations WHERE owner_id=?)) LIMIT 1`,
      )
      .get(...DISPATCHED, owner, owner);
  }
  ownsConversation(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tasks WHERE conversation_id=?").get(id);
  }
  view(row: TaskRow) {
    const plan = row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null;
    const turn = row.turn_id
      ? (this.db.prepare("SELECT started_at FROM turns WHERE id=?").get(row.turn_id) as
          { started_at: number | null } | undefined)
      : undefined;
    const parent = row.merged_into ? this.get(row.merged_into) : null;
    const s = row.schedule_id ? this.scheduleRow(row.schedule_id) : null;
    return {
      // A feed run is named after the feed, in the language it is shown in.
      id: row.id,
      revision: row.revision,
      title: s?.builtin === DAILY_FEED && row.title === s.title ? this.scheduleTitle(s) : row.title,
      text: row.input_text,
      conversationId: this.executor(parent ?? row),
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
      relatedTaskTitle: row.related_task_id ? (this.get(row.related_task_id)?.title ?? null) : null,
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
          ? this.scheduleLabel(s, row)
          : { id: row.schedule_id, title: row.title, rule: t().tasks.schedules.deleted }
        : null,
      // A support card (support.ts): nobody typed it, so the console shows a support note instead.
      support: isSupportCard(row.client_message_id),
      // Sent by handing the browser back (continueAfterHandBack): the console shows a note, not the person's message.
      handBack: row.client_message_id.startsWith(HANDBACK_PREFIX),
      approvals: TERMINAL.has(row.status) ? 0 : this.agent.listPendingRequests(this.executor(row)).length,
    };
  }
  protected claims(row: TaskRow, plan?: TaskPlan): string[] {
    const { declared, own } = this.held(row, plan);
    return [...new Set([...declared, ...own])];
  }
  /** The dispatcher's claims, apart from what the server reserves for the task alone. */
  protected held(row: TaskRow, plan?: TaskPlan): Claims {
    const p = plan ?? (row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null);
    if (!p) return { declared: ["all"], own: [] };
    return { declared: p.resources ?? [], own: [`write:${this.cfg.sandbox.containerWorkspaceDir}/tasks/${row.id}`] };
  }
  protected waitReason(row: TaskRow): { label: string; message: string } | null {
    if (!["waiting", "merging"].includes(row.status) || !row.plan_json) return null;
    const words = t().tasks.waiting;
    const plan = JSON.parse(row.plan_json) as TaskPlan;
    const reference = this.referenceTarget(row);
    if (reference?.status === "stopping")
      return { label: words.stopping, message: words.stoppingMessage(reference.title) };
    const dependency = plan.dependencies.map((id) => this.get(id)).find((t) => t && t.status !== "completed");
    if (dependency) return { label: words.dependency, message: words.dependencyMessage(dependency.title) };
    const parent = row.merged_into ? this.get(row.merged_into) : null;
    const claims = parent ? [...this.claims(parent), ...this.claims(row)] : this.claims(row);
    const active = this.rowsWithStatus(...DISPATCHED).filter((t) => t.id !== parent?.id);
    const blocker = active.find((t) =>
      (parent ? [parent, row] : [row]).some((mine) => claimsConflict(this.held(mine), this.held(t))),
    );
    if (blocker) {
      const browser = claims.includes("browser") && this.claims(blocker).includes("browser");
      return {
        label: browser ? words.browser : words.files,
        message: words.busyMessage(this.ownerId(blocker) === this.ownerId(row) ? blocker.title : null, browser),
      };
    }
    if (!parent && active.length >= this.cfg.agent.maxConcurrentTurns)
      return { label: words.slot, message: words.slotMessage(this.cfg.agent.maxConcurrentTurns) };
    return {
      label: parent ? words.appending : words.starting,
      message: parent ? words.appendingMessage : words.startingMessage,
    };
  }
  /** One page of the main feed: the latest `limit` tasks (the first screen shows only these), older ones by `before`. */
  list(before = Number.MAX_SAFE_INTEGER, userId = "owner_1", limit = 20) {
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND created_at < ? ORDER BY created_at DESC LIMIT ?",
      )
      .all(userId, before, limit + 1) as unknown as TaskRow[];
    const page = rows.slice(0, limit);
    const nextBefore = rows.length > limit ? page.at(-1)!.created_at : null;
    // Polls must also update older unfinished work after a long burst of messages.
    const pending =
      before === Number.MAX_SAFE_INTEGER
        ? (this.db
            .prepare(
              "SELECT * FROM tasks WHERE conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) AND status NOT IN ('completed','failed','interrupted','unknown','merged')",
            )
            .all(userId) as unknown as TaskRow[])
        : [];
    // An old running task can finish outside the admission-time page. Keep
    // recent reports in the live feed too, so it never gets stuck at Working.
    const finished =
      before === Number.MAX_SAFE_INTEGER
        ? (this.db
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
    const named = `%${this.cfg.sandbox.containerWorkspaceDir.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
    const rows = this.db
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
  }): TaskListPage<ReturnType<TaskServiceCore["view"]>> {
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
    for (const row of this.db.prepare(`SELECT bucket, COUNT(*) AS n FROM (${base}) GROUP BY bucket`).all(params) as {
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
    const rows = this.db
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
  /** Jev's effort question on its own (no routing question to ride along with); never throws. */
  protected async askEffort(
    auto: AutoEffort,
    message: string,
    entries: TimelineEntry[],
    at: number,
  ): Promise<EffortDecision> {
    try {
      const r = await this.jev!.decide(
        {
          now: new Date(at).toISOString(),
          main_session_timeline: formatTimeline(entries, at),
          message: message.slice(0, 2000),
        },
        { [EFFORT_QUESTION]: effortQuestion(auto.levels) },
        { timeoutMs: this.cfg.jev.dispatchTimeoutMs, optional: [EFFORT_QUESTION] },
      );
      return decideEffort(auto, r.answers[EFFORT_QUESTION]);
    } catch (err) {
      return decideEffort(auto, null, err instanceof Error ? err.message : String(err));
    }
  }
  /** The text messages an executor wrote during a turn, before its final answer (the last few). */
  protected interimMessages(turnId: string): string[] {
    const events = this.db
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
  protected latestAgentMessage(turnId: string): string | null {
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
  protected scheduleRow(id: string): ScheduleRow | null {
    return (
      (this.db.prepare("SELECT * FROM schedules WHERE id=?").get(id) as unknown as ScheduleRow | undefined) ?? null
    );
  }
  protected scheduleLabel(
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
  /** How many of the schedule's latest runs in a row ended unfinished, since it was last resumed or changed. */
  protected scheduleFailures(s: ScheduleRow): number {
    const runs = this.db
      .prepare(
        "SELECT status FROM tasks WHERE schedule_id=? AND created_at>=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT ?",
      )
      .all(s.id, s.streak_from, SCHEDULE_MAX_FAILURES) as Array<{ status: string }>;
    const finished = runs.findIndex((r) => !RUN_UNFINISHED.has(r.status));
    return finished < 0 ? runs.length : finished;
  }
  /** Pause a schedule whose runs keep ending unfinished; whether it is paused for that now. */
  protected pauseIfFailing(id: string): boolean {
    const s = this.scheduleRow(id);
    if (!s || s.status !== "active" || this.scheduleFailures(s) < SCHEDULE_MAX_FAILURES) return false;
    this.db
      .prepare("UPDATE schedules SET status='paused',paused_for='failures',updated_at=? WHERE id=?")
      .run(Date.now(), id);
    return true;
  }
  /** A schedule's name as people read it: the built-in feed's (which nobody renames) is in their language. */
  protected scheduleTitle(s: ScheduleRow): string {
    return s.builtin === DAILY_FEED ? t().tasks.schedules.feedTitle : s.title;
  }
  /** What each run does, as people read it: the feed's default instruction is in their language. */
  protected scheduleInstruction(s: ScheduleRow): string {
    return s.builtin === DAILY_FEED && isDefaultFeedInstruction(s.instruction)
      ? t().tasks.schedules.feedInstruction
      : s.instruction;
  }
  /** A feed run's machine lines (topics, nothing-today) stay out of what the person reads. */
  protected shownResult(row: TaskRow): string | null {
    if (!row.result || !row.schedule_id) return row.result;
    if (this.scheduleRow(row.schedule_id)?.builtin !== DAILY_FEED)
      return row.result.replace(NOTHING_TO_REPORT, "\n").replace(COULD_NOT_CHECK, "\n").trim() || null;
    return row.result.replace(FEED_MARKERS, "\n").trim();
  }
  /**
   * A scheduled run (not the daily feed) that finished with nothing to tell the person: it said so
   * with the marker (an empty final answer is recorded as the marker alone). It is kept in the schedule's history only.
   */
  protected quietRun(row: TaskRow): boolean {
    if (!row.schedule_id || row.status !== "completed" || this.scheduleRow(row.schedule_id)?.builtin === DAILY_FEED)
      return false;
    if (isBlind(row.result)) return !tellsBlindRun(this.blindStreak(row.schedule_id, row.created_at));
    NOTHING_TO_REPORT.lastIndex = 0;
    return NOTHING_TO_REPORT.test(row.result ?? "");
  }
  /** How many of the schedule's runs up to this time in a row could not do their check. */
  protected blindStreak(scheduleId: string, until: number): number {
    const runs = this.db
      .prepare(
        "SELECT status,result FROM tasks WHERE schedule_id=? AND created_at<=? AND merged_into IS NULL ORDER BY created_at DESC LIMIT 60",
      )
      .all(scheduleId, until) as Array<{ status: string; result: string | null }>;
    const seen = runs.findIndex((r) => r.status !== "completed" || !isBlind(r.result));
    return seen < 0 ? runs.length : seen;
  }
  /** Wakes the planner: implemented by TaskPlanner. */
  protected abstract schedule(): void;
  /** Starts the waiting tasks that may run now: implemented by TaskDispatch. */
  protected abstract dispatch(): void;
}
