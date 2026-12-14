import type { TaskPlan } from "../planning.js";
import { tokenize } from "../recall.js";
import { processSteps } from "../history.js";
import { describeNow } from "../schedules.js";
import { TaskRow, TERMINAL, GADGET_PREFIX, DISPATCHED } from "./shared.js";
import type { TaskRecall } from "../recall.js";
import type { TaskStore } from "./store.js";
import type { TaskViews } from "./views.js";

/**
 * What an executor can look up about the account's earlier tasks: search and detail.
 */
export class HistorySearch {
  constructor(
    private readonly store: TaskStore,
    private readonly views: TaskViews,
    private readonly recall: TaskRecall,
  ) {}
  /**
   * The account's past tasks for an executor searching them (pa_task_kb history_search):
   * ranked by the same BM25 index the dispatcher recalls with (any of the words, titles
   * weigh double), newest first without a query. Each hit says which execution session it
   * belongs to and where in it, so a chain of follow-ups can be read in order.
   */
  searchHistoryFor(userId: string, opts: { query?: string; limit?: number; status?: string } = {}) {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 10), 1), 30);
    const own = this.store.rows().filter((t) => this.store.ownerId(t) === userId);
    const standing = own.filter((t) => !t.merged_into);
    this.recall.forget(own.filter((t) => t.merged_into).map((t) => t.id));
    this.recall.sync(
      standing.map((t) => ({
        id: t.id,
        ownerId: userId,
        title: t.title,
        body: this.store.taskContext(t),
        result: t.result,
        latestMessage:
          t.result ?? (t.turn_id && DISPATCHED.has(t.status) ? this.store.latestAgentMessage(t.turn_id) : null),
      })),
    );
    const byId = new Map(standing.map((t) => [t.id, t]));
    const statusOk = (t: TaskRow) =>
      !opts.status || (opts.status === "open" ? !TERMINAL.has(t.status) : t.status === opts.status);
    const query = opts.query?.trim() ?? "";
    let found: TaskRow[];
    if (query) {
      found = this.recall
        .rank(userId, query, 200)
        .map((h) => byId.get(h.id))
        .filter((t): t is TaskRow => !!t && statusOk(t));
      // A single character, or a symbol the index drops: match it literally.
      if (!found.length)
        found = [...standing]
          .reverse()
          .filter(
            (t) => statusOk(t) && [t.title, this.store.taskContext(t), t.result ?? ""].some((x) => x.includes(query)),
          );
    } else found = [...standing].reverse().filter(statusOk);
    const terms = tokenize(query);
    return found.slice(0, limit).map((t) => this.historyEntry(t, standing, terms));
  }
  /** One task in a search result: a summary, and where the query hit when it did. */
  private historyEntry(t: TaskRow, standing: TaskRow[], terms: string[]) {
    const tz = this.store.cfg.browser.timezone;
    const cut = (text: string | null, n: number) => {
      const c = [...(text ?? "").replace(/\s+/g, " ").trim()];
      return c.length > n ? c.slice(0, n - 1).join("") + "…" : c.join("");
    };
    const result = this.views.shownResult(t) ?? "";
    // Where the query shows up in the result, when it does: that part, not the opening lines.
    const lower = result.toLowerCase();
    const at = terms
      .map((term) => lower.indexOf(term))
      .filter((i) => i >= 0)
      .sort((a, b) => a - b)[0];
    const excerpt = at === undefined || at < 60 ? cut(result, 200) : "…" + cut(result.slice(Math.max(0, at - 60)), 200);
    const chain = standing.filter((x) => this.store.executor(x) === this.store.executor(t));
    return {
      id: t.id,
      date: describeNow(t.created_at, tz),
      title: t.title,
      status: t.status,
      request: cut(this.store.taskContext(t), 120),
      result: excerpt,
      ...(chain.length > 1
        ? { session: `task ${chain.indexOf(t) + 1} of ${chain.length} in the same execution session` }
        : {}),
      ...(t.client_message_id.startsWith(GADGET_PREFIX)
        ? { from: "voice gadget" }
        : t.schedule_id
          ? { from: "scheduled task" }
          : {}),
    };
  }
  /**
   * One of the account's tasks in full (pa_task_kb history_get), with the tasks of its
   * execution session in order, and on request what it actually did; null if it isn't theirs.
   */
  historyDetailFor(userId: string, id: string, opts: { process?: boolean } = {}) {
    const row = this.store.get(id);
    if (!row || row.merged_into || this.store.ownerId(row) !== userId) return null;
    const tz = this.store.cfg.browser.timezone;
    const supplements = (
      this.store.db
        .prepare("SELECT input_text FROM tasks WHERE merged_into=? AND status='merged' ORDER BY created_at")
        .all(row.id) as { input_text: string }[]
    ).map((r) => r.input_text);
    const plan = row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null;
    const chain = this.store
      .rows()
      .filter(
        (t) =>
          !t.merged_into && this.store.ownerId(t) === userId && this.store.executor(t) === this.store.executor(row),
      );
    const process = opts.process && row.turn_id ? processSteps(this.store.db, row.turn_id) : null;
    return {
      id: row.id,
      date: describeNow(row.created_at, tz),
      title: row.title,
      status: row.status,
      request: row.input_text.slice(0, 6000),
      ...(supplements.length ? { supplements } : {}),
      ...(row.status === "needs_input" && plan?.clarification ? { question: plan.clarification } : {}),
      result:
        TERMINAL.has(row.status) || row.status === "needs_input"
          ? (this.views.shownResult(row)?.slice(0, 16000) ?? null)
          : null,
      error: row.error,
      ...(chain.length > 1
        ? {
            session: chain.map((t) => ({
              id: t.id,
              date: describeNow(t.created_at, tz),
              title: t.title,
              status: t.status,
              ...(t.id === row.id ? { current: true } : {}),
            })),
          }
        : {}),
      ...(process
        ? {
            process: process.steps,
            ...(process.more ? { processOmitted: `${process.more} earlier steps not listed` } : {}),
          }
        : {}),
    };
  }
}
