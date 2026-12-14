import type { Jev } from "../jev.js";
import type { Db } from "../db.js";
import type { Config } from "../config.js";
import type { AgentManager, CodexSessionLike } from "../codex/manager.js";
import type { ResourceSandbox } from "./resources.js";
import type { ScheduleActionName } from "./planning.js";
import { TaskRecall } from "./recall.js";
import type { Locale } from "../locale.js";
import type { SharePage } from "../share/share.js";
import type { Widget } from "../widgets/widgets.js";
import type { QuotaStatus } from "../../common/usage.js";
import type { EnvInfo } from "../envs/catalog.js";
import type { TaskFilter } from "../../common/taskList.js";
import { runInLocaleOr, t } from "../i18n/index.js";
import { SCHEDULE_TICK_MS, TERMINAL, type TaskInput, type TaskRow } from "./taskService/shared.js";
import { TaskStore } from "./taskService/store.js";
import { ScheduleBook } from "./taskService/scheduleBook.js";
import { TaskViews, type TaskView } from "./taskService/views.js";
import { TaskNotifier } from "./taskService/notifier.js";
import { DailyFeed } from "./taskService/dailyFeed.js";
import { ScheduleRunner } from "./taskService/scheduleRunner.js";
import { effortAsker } from "./taskService/effortAsk.js";
import { ExecutorBriefs } from "./taskService/briefs.js";
import { Submitter } from "./taskService/submit.js";
import { SupplementRouter } from "./taskService/supplements.js";
import { Planner } from "./taskService/planner.js";
import { Dispatcher } from "./taskService/dispatch.js";
import { RecoveryService } from "./taskService/recovery.js";
import { HistorySearch } from "./taskService/historySearch.js";

export {
  feedTimeFor,
  SCHEDULE_MAX_FAILURES,
  ScheduleNotFoundError,
  TaskCursorError,
  type TaskInput,
} from "./taskService/shared.js";

/**
 * The task service: the one object the rest of the control plane holds. It builds
 * the collaborators under ./taskService around one TaskStore, hands each only what
 * it uses, runs the task loop that wakes them, and passes each public call on.
 */
export class TaskService {
  readonly recall: TaskRecall;
  private readonly store: TaskStore;
  private readonly book: ScheduleBook;
  private readonly views: TaskViews;
  private readonly notifier: TaskNotifier;
  private readonly feed: DailyFeed;
  private readonly runner: ScheduleRunner;
  private readonly briefs: ExecutorBriefs;
  private readonly submitter: Submitter;
  private readonly supplements: SupplementRouter;
  private readonly planner: Planner;
  private readonly dispatcher: Dispatcher;
  private readonly recovery: RecoveryService;
  private readonly history: HistorySearch;
  private scheduled = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private releaseHumanTabs: ((key: string) => Promise<number>) | null = null;
  constructor(
    db: Db,
    cfg: Config,
    agent: AgentManager,
    codex: CodexSessionLike,
    resourceSandbox?: ResourceSandbox,
    jev?: Jev,
  ) {
    this.recall = new TaskRecall(db);
    const store = (this.store = new TaskStore(db, cfg, agent));
    const wake = () => this.wake();
    const handBackTabs = (key: string) => this.handBackTabs(key);
    const askEffort = effortAsker(cfg, jev);
    this.book = new ScheduleBook(store);
    this.views = new TaskViews(store, this.book);
    this.notifier = new TaskNotifier(store, this.book, this.views);
    this.feed = new DailyFeed(store, this.book, this.views, wake);
    this.runner = new ScheduleRunner(store, this.book, this.feed, this.views, {
      resourceSandbox,
      jev,
      askEffort,
      wake,
    });
    this.briefs = new ExecutorBriefs(store);
    this.submitter = new Submitter(store, this.views, wake);
    this.supplements = new SupplementRouter(store, wake, handBackTabs);
    this.planner = new Planner(store, this.book, this.notifier, {
      codex,
      jev,
      resourceSandbox,
      recall: this.recall,
      askEffort,
      wake,
    });
    this.dispatcher = new Dispatcher(store, this.briefs, this.notifier, {
      scheduledRunNote: (row) => this.runner.scheduledRunNote(row),
      handBackTabs,
      wake,
    });
    this.recovery = new RecoveryService(store, this.notifier, {
      recordFeed: (row) => this.feed.recordFeed(row),
      wake,
    });
    this.history = new HistorySearch(store, this.views, this.recall);
  }

  // ------------------------------------------------------------- the task loop

  /** Wakes the task loop: one microtask however many wake it, then supplements, dispatch and planning. */
  private wake(): void {
    if (this.store.closed || this.scheduled) return;
    this.scheduled = true;
    // Started from a timer (no request), tasks run and write their errors in the account's language.
    queueMicrotask(() =>
      runInLocaleOr(
        () => this.store.locale(),
        () => {
          this.scheduled = false;
          if (this.store.closed) return;
          void this.supplements.deliverSupplements();
          this.dispatcher.dispatch();
          void this.planner.planNext();
        },
      ),
    );
  }
  /** Starts the waiting tasks that may run now. */
  protected dispatch(): void {
    this.dispatcher.dispatch();
  }
  /** Starts every scheduled run that is due. */
  protected runDueSchedules(): void {
    this.runner.runDueSchedules();
  }
  init(): void {
    // AgentManager reconciles in-flight turns before this runs. Never replay an
    // executor with uncertain side effects. Unsubmitted planning is safe to resume.
    this.store.db
      .prepare("UPDATE tasks SET status='merge_unknown',error=? WHERE status='steering'")
      .run(t().tasks.errors.steeringAfterRestart);
    // Listening first: a task a restart cut off carries on in a new turn right here.
    this.store.agent.events.on("event", this.recovery.onEvent);
    for (const row of this.store.rows()) {
      if (row.turn_id && !row.merged_into && !TERMINAL.has(row.status)) this.recovery.syncTurn(row);
    }
    this.wake();
    this.feed.ensureDailyFeed();
    // Timers keep the language of whatever started them: scheduled runs are written in the account's.
    this.ticker = setInterval(
      () =>
        runInLocaleOr(
          () => this.store.locale(),
          () => this.runDueSchedules(),
        ),
      SCHEDULE_TICK_MS,
    );
    this.ticker.unref?.();
    this.runDueSchedules();
  }
  close(): void {
    this.store.closed = true;
    this.store.agent.events.off("event", this.recovery.onEvent);
    if (this.ticker) clearInterval(this.ticker);
  }

  // ------------------------------------------------------------- task rows

  get(id: string): TaskRow | null {
    return this.store.get(id);
  }
  ownerId(row: TaskRow): string {
    return this.store.ownerId(row);
  }
  belongsTo(id: string, userId: string): boolean {
    return this.store.belongsTo(id, userId);
  }
  /** The identity a task's browser tabs are recorded under: its execution conversation. */
  browserKey(id: string): string | null {
    const row = this.store.get(id);
    return row ? this.store.executor(row) : null;
  }

  // ------------------------------------------------------------- the account's settings

  /** The account's console language: what its user-visible model output is written in. */
  locale(): Locale {
    return this.store.locale();
  }
  /** A choice on the settings page. */
  setLocale(locale: Locale): void {
    this.store.setLocale(locale);
  }
  /** The language a console opened in: taken once per account, and never over a choice. */
  syncLocale(locale: Locale): boolean {
    return this.store.syncLocale(locale);
  }
  /** A member's daily tokens (src/control/quota.ts): once used up, no new turn starts until the day turns over. */
  setQuota(status: (() => QuotaStatus) | null): void {
    this.store.setQuota(status);
  }
  /** Today's use of the daily tokens; null for an account without a limit (the owner). */
  quota(): QuotaStatus | null {
    return this.store.quota();
  }
  /** When the person last had the console open (their sessions, kept in the main database); null when unknown. */
  setLastOpened(at: (() => number | null) | null): void {
    this.runner.setLastOpened(at);
  }
  setSandboxWake(wake: () => Promise<void>): void {
    this.runner.setSandboxWake(wake);
  }
  /** Told of every task that finished as completed (the knowledge maintainer reads them). */
  onTaskCompleted(listener: (taskId: string) => void): void {
    this.recovery.onTaskCompleted(listener);
  }
  /** How to hand a task's browser tabs back from the person to its agent (set where the tab server lives). */
  setHumanTabRelease(release: (key: string) => Promise<number>): void {
    this.releaseHumanTabs = release;
  }
  /**
   * A message to a task means the person is back with its agent: tabs they took over
   * are handed back, or the agent would keep waiting for a hand-back nobody gives.
   */
  private async handBackTabs(key: string): Promise<number> {
    try {
      return (await this.releaseHumanTabs?.(key)) ?? 0;
    } catch {
      return 0;
    }
  }
  setNotifier(notifier: ((task: TaskView) => void) | null): void {
    this.notifier.setNotifier(notifier);
  }
  /** The personal knowledge base's best matches, then each shared library's, under its name. */
  knowledgeBrief(userId: string, query: string): { text: string; version: string } | null {
    return this.briefs.knowledgeBrief(userId, query);
  }
  setSharepages(list: ((userId: string) => SharePage[]) | null): void {
    this.briefs.setSharepages(list);
  }
  /** The shared knowledge bases an account reads (docs/SHARED-KB.md), for the notes a task starts with. */
  setSharedLibraries(list: ((userId: string) => Array<{ db: Db; id: string; name: string }>) | null): void {
    this.briefs.setSharedLibraries(list);
  }
  /** The account's execution environments as they are now (EnvRegistry.snapshot), when the runtime runs with them (PA_EXEC_ENVS). */
  setEnvs(list: ((ownerId: string) => EnvInfo[]) | null): void {
    this.briefs.setEnvs(list);
  }
  setWidgets(list: ((userId: string) => Widget[]) | null): void {
    this.briefs.setWidgets(list);
  }

  // ------------------------------------------------------------- what the console reads

  /** The task whose execution session this conversation is (the newest one sharing it). */
  taskForConversation(conversationId: string): { id: string; title: string } | null {
    return this.views.taskForConversation(conversationId);
  }
  /** Polled every few seconds (vault autofill, push): one indexed lookup, not the whole table. */
  hasRunning(): boolean {
    return this.views.hasRunning();
  }
  ownsConversation(id: string): boolean {
    return this.views.ownsConversation(id);
  }
  view(row: TaskRow): TaskView {
    return this.views.view(row);
  }
  /** One page of the main feed: the latest `limit` tasks (the first screen shows only these), older ones by `before`. */
  list(before = Number.MAX_SAFE_INTEGER, userId = "owner_1", limit = 20) {
    return this.views.list(before, userId, limit);
  }
  /** The files page: the main session's replies that name a path in the workspace, newest first. */
  files(userId: string, before = Number.MAX_SAFE_INTEGER, limit = 40) {
    return this.views.files(userId, before, limit);
  }
  /** The task list: counts over all of the account's tasks and one page of the filtered list. */
  page(opts: {
    userId: string;
    filter: TaskFilter;
    query?: string;
    cursor?: string | null;
    limit?: number;
    asking?: string[];
  }) {
    return this.views.page(opts);
  }

  // ------------------------------------------------------------- schedules and the daily feed

  /** The daily feed runs on the clock of the place the person last signed in from. False when nothing changed. */
  followFeedTimezone(ownerId: string, tz: string): boolean {
    return this.feed.followFeedTimezone(ownerId, tz);
  }
  /** The daily feed as the person's tasks see and change it. */
  feedSettings(userId: string) {
    return this.feed.feedSettings(userId);
  }
  /** Change what the daily feed does: its instruction, its time, and what it keeps in mind. All or nothing. */
  updateFeed(userId: string, args: Record<string, unknown>): string {
    return this.feed.updateFeed(userId, args);
  }
  /** An executor's schedule tool (scheduleTool.ts): set up a schedule for the account. */
  createScheduleFor(userId: string, input: Parameters<ScheduleBook["createScheduleFor"]>[1]) {
    return this.book.createScheduleFor(userId, input);
  }
  /** Change one of the account's schedules: its name, what each run does, its rule, whether runs use the browser. */
  updateScheduleFor(userId: string, input: Parameters<ScheduleBook["updateScheduleFor"]>[1]) {
    return this.book.updateScheduleFor(userId, input);
  }
  listSchedules(userId: string) {
    return this.book.listSchedules(userId);
  }
  /** Pause, resume or cancel from the schedules page. */
  changeSchedule(id: string, userId: string, action: ScheduleActionName) {
    return this.book.changeSchedule(id, userId, action);
  }
  /** One extra run right now; the regular rhythm is unchanged. */
  runScheduleNow(id: string, userId: string) {
    return this.runner.runScheduleNow(id, userId);
  }

  // ------------------------------------------------------------- messages in

  /** The person handed back a browser page of a task waiting for them: it carries on by itself. */
  continueAfterHandBack(id: string, userId: string, url: string | null) {
    return this.submitter.continueAfterHandBack(id, userId, url);
  }
  submit(input: TaskInput) {
    return this.submitter.submit(input);
  }
  /** A message from the voice gadget: straight to the account's one gadget session. */
  submitGadget(input: { userId: string; text: string; clientMessageId: string }) {
    return this.submitter.submitGadget(input);
  }
  /** The account's gadget exchanges, newest first, older than `before`. */
  gadgetHistory(userId: string, before: number | null, limit: number) {
    return this.submitter.gadgetHistory(userId, before, limit);
  }
  /** What the gadget polls: whether its message is answered, and the answer. */
  gadgetReply(id: string, userId: string) {
    return this.submitter.gadgetReply(id, userId);
  }
  stop(id: string) {
    return this.submitter.stop(id);
  }
  /** The person sets aside a task whose result was never confirmed (`unknown`). */
  archive(id: string) {
    this.submitter.archive(id);
  }
  retryPlanning(id: string) {
    this.submitter.retryPlanning(id);
  }

  // ------------------------------------------------------------- history

  /** The account's past tasks for an executor searching them (pa_task_kb history_search). */
  searchHistoryFor(userId: string, opts: { query?: string; limit?: number; status?: string } = {}) {
    return this.history.searchHistoryFor(userId, opts);
  }
  /** One of the account's tasks in full (pa_task_kb history_get); null if it isn't theirs. */
  historyDetailFor(userId: string, id: string, opts: { process?: boolean } = {}) {
    return this.history.historyDetailFor(userId, id, opts);
  }
}
