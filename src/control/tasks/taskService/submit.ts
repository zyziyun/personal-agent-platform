import { isMember } from "../../auth/policy.js";
import { randomId } from "../../auth/passwords.js";
import { TurnConflictError } from "../../codex/manager.js";
import type { TaskPlan } from "../planning.js";
import { isLocale, writeLocale } from "../../locale.js";
import { t } from "../../i18n/index.js";
import { MAX_ATTACHMENTS } from "../../../common/attachments.js";
import { DailyLimitError } from "../../quota.js";
import { TaskRow, TaskInput, PLATFORMS, TERMINAL, GADGET_PREFIX, HANDBACK_PREFIX } from "./shared.js";
import type { TaskStore } from "./store.js";
import type { TaskViews } from "./views.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/**
 * How a message becomes a task: typed in the console or said to the voice gadget,
 * plus stopping, archiving and retrying one.
 */
export class Submitter {
  constructor(
    private readonly store: TaskStore,
    private readonly views: TaskViews,
    /** Wakes the task loop: a new or changed task may be planned or dispatched now. */
    private readonly wake: () => void,
  ) {}
  /**
   * The person took over a browser page of a task that had ended its turn waiting for
   * them (needs_input), and handed it back: the task carries on by itself, as a reply
   * would carry it on, instead of waiting for them to type that they are done. Only the
   * newest task of its session while nothing has followed it yet (a reply, an earlier
   * hand-back), so one hand-back continues it once; never a task stopped or finished.
   * The continuation's task, or null when nothing was continued.
   */
  continueAfterHandBack(id: string, userId: string, url: string | null) {
    const row = this.store.get(id);
    if (!row || this.store.ownerId(row) !== userId) return null;
    const latest = this.store.sessionRows(this.store.executor(row)).at(-1);
    if (!latest || latest.merged_into || latest.status !== "needs_input" || !latest.turn_id) return null;
    const page = url ? ` (the page is now at ${url.slice(0, 500)})` : "";
    const text = `(Sent automatically when the user handed the browser back; they did not type this.) The user took over this task's browser page, did what was needed there and handed it back to you${page}. Continue the task: first read the page again to see what they did (for example whether they are signed in now), then carry on from where you stopped. Do not redo an action whose result is uncertain; if something is still needed from them, say exactly what.`;
    return this.submit({
      userId,
      text,
      clientMessageId: `${HANDBACK_PREFIX}${latest.id}:${Date.now()}`,
      relatedTaskId: latest.id,
    }).task;
  }
  submit(input: TaskInput) {
    const userId = input.userId ?? OWNER_USER_ID;
    const text = input.text.trim();
    const attachments = input.attachments ?? [];
    const requestedRelated = input.relatedTaskId ? this.store.get(input.relatedTaskId) : null;
    const related = requestedRelated?.merged_into ?? input.relatedTaskId ?? null;
    if (!text && !attachments.length) throw new Error(t().tasks.errors.emptyMessage);
    if (
      text.length > 64000 ||
      attachments.length > MAX_ATTACHMENTS ||
      !input.clientMessageId ||
      input.clientMessageId.length > 200
    )
      throw new Error(t().tasks.errors.messageTooLarge);
    const existing = this.store.db
      .prepare("SELECT * FROM tasks WHERE client_message_id = ?")
      .get(input.clientMessageId) as unknown as TaskRow | undefined;
    if (existing) {
      if (this.store.ownerId(existing) !== userId) throw new TurnConflictError(t().tasks.errors.idTaken);
      if (
        existing.input_text !== text ||
        existing.attachments_json !== JSON.stringify(attachments) ||
        existing.related_task_id !== related
      )
        throw new TurnConflictError(t().tasks.errors.idOtherTask);
      return { task: this.views.view(existing), duplicate: true };
    }
    if (related && !this.store.belongsTo(related, userId)) throw new Error(t().tasks.errors.relatedMissing);
    const resetsAt = this.store.overQuota();
    if (resetsAt !== null) throw new DailyLimitError(resetsAt, this.store.accountZone());
    if (isLocale(input.locale)) writeLocale(this.store.db, input.locale, "message");
    const frozen = isMember(this.store.db, userId)
      ? this.store.agent.memberSettings()
      : this.store.agent.resolveSubmitSettings({
          conversationId: "main",
          text,
          clientMessageId: input.clientMessageId,
        });
    const id = randomId("task");
    const title = [...(text || attachments.map((a) => a.name ?? a.path).join(t().tasks.titleSeparator))]
      .slice(0, 40)
      .join("");
    // One transaction prevents a failed admission leaving an orphan child.
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const conv = this.store.agent.createConversation({
        ownerId: userId,
        title: t().tasks.conversations.task(title),
        model: frozen.model,
      });
      const last = this.store.db.prepare("SELECT MAX(created_at) AS n FROM tasks").get() as {
        n: number | null;
      };
      const now = Math.max(Date.now(), (last.n ?? 0) + 1);
      this.store.db
        .prepare(
          "INSERT INTO tasks (id,client_message_id,conversation_id,title,input_text,attachments_json,related_task_id,model,effort,created_at,client_platform) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.clientMessageId,
          conv.id,
          title,
          text,
          JSON.stringify(attachments),
          related,
          frozen.model,
          frozen.effort,
          now,
          input.platform && PLATFORMS.has(input.platform) ? input.platform : null,
        );
      if (related)
        this.store.db
          .prepare("UPDATE tasks SET execution_conversation_id=? WHERE id=?")
          .run(this.store.executor(this.store.get(related)!), id);
      this.store.db.exec("COMMIT");
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
    this.wake();
    return { task: this.views.view(this.store.get(id)!), duplicate: false };
  }
  /**
   * A message from the voice gadget (the desk device): no dispatcher, straight to
   * the account's one gadget session (the owner's at medium effort, a member's at
   * its assigned model and effort), answered briefly in plain text.
   */
  submitGadget(input: { userId: string; text: string; clientMessageId: string }) {
    const text = input.text.trim();
    if (!text) throw new Error(t().tasks.errors.emptyMessage);
    if (text.length > 4000 || !input.clientMessageId || input.clientMessageId.length > 200)
      throw new Error(t().tasks.errors.gadgetTooLarge);
    const clientMessageId = GADGET_PREFIX + input.clientMessageId;
    const existing = this.store.db
      .prepare("SELECT * FROM tasks WHERE client_message_id = ?")
      .get(clientMessageId) as unknown as TaskRow | undefined;
    if (existing) {
      if (this.store.ownerId(existing) !== input.userId || existing.input_text !== text)
        throw new TurnConflictError(t().tasks.errors.idOtherTask);
      return existing;
    }
    const resetsAt = this.store.overQuota();
    if (resetsAt !== null) throw new DailyLimitError(resetsAt, this.store.accountZone());
    const frozen = isMember(this.store.db, input.userId)
      ? this.store.agent.memberSettings()
      : this.store.agent.resolveSubmitSettings({ conversationId: "main", text, clientMessageId, effort: "medium" });
    const previous = this.store.db
      .prepare(
        "SELECT * FROM tasks WHERE client_message_id LIKE 'gadget:%' AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) ORDER BY created_at DESC LIMIT 1",
      )
      .get(input.userId) as unknown as TaskRow | undefined;
    const id = randomId("task");
    const title = [...text].slice(0, 40).join("");
    const plan: TaskPlan = {
      title,
      description: t().tasks.notes.gadget,
      related: [],
      dependencies: [],
      resources: [],
      appendTo: null,
      resume: null,
      clarification: null,
    };
    this.store.db.exec("BEGIN IMMEDIATE");
    try {
      const conv = this.store.agent.createConversation({
        ownerId: input.userId,
        title: t().tasks.conversations.gadget(title),
        model: frozen.model,
      });
      const last = this.store.db.prepare("SELECT MAX(created_at) AS n FROM tasks").get() as { n: number | null };
      const now = Math.max(Date.now(), (last.n ?? 0) + 1);
      this.store.db
        .prepare(
          "INSERT INTO tasks (id,client_message_id,conversation_id,execution_conversation_id,title,input_text,attachments_json,model,effort,created_at,status,plan_json) VALUES (?,?,?,?,?,?,'[]',?,?,?,'waiting',?)",
        )
        .run(
          id,
          clientMessageId,
          conv.id,
          previous ? this.store.executor(previous) : null,
          title,
          text,
          frozen.model,
          frozen.effort,
          now,
          JSON.stringify(plan),
        );
      this.store.db.exec("COMMIT");
    } catch (err) {
      this.store.db.exec("ROLLBACK");
      throw err;
    }
    this.wake();
    return this.store.get(id)!;
  }
  /** The account's gadget exchanges, newest first, older than `before` (for the owner's read-only view). */
  gadgetHistory(userId: string, before: number | null, limit: number) {
    const rows = this.store.db
      .prepare(
        "SELECT * FROM tasks WHERE client_message_id LIKE 'gadget:%' AND (? IS NULL OR created_at < ?) AND conversation_id IN (SELECT id FROM conversations WHERE owner_id=?) ORDER BY created_at DESC LIMIT ?",
      )
      .all(before, before, userId, limit + 1) as unknown as TaskRow[];
    return {
      messages: rows.slice(0, limit).map((row) => ({
        ...this.gadgetReply(row.id, userId)!,
        text: row.input_text,
        createdAt: row.created_at,
        completedAt: row.completed_at,
      })),
      more: rows.length > limit,
    };
  }
  /** What the gadget polls: whether its message is answered, and the answer. */
  gadgetReply(id: string, userId: string) {
    const row = this.store.get(id);
    if (!row || !row.client_message_id.startsWith(GADGET_PREFIX) || this.store.ownerId(row) !== userId) return null;
    const plan = row.plan_json ? (JSON.parse(row.plan_json) as TaskPlan) : null;
    const done = TERMINAL.has(row.status) || row.status === "needs_input";
    return {
      id: row.id,
      status: row.status,
      done,
      reply: done ? (row.result ?? plan?.clarification ?? null) : null,
      error: row.error,
    };
  }
  async stop(id: string) {
    const row = this.store.get(id);
    if (!row) throw new Error(t().tasks.errors.notFound);
    if (row.merged_into && row.status !== "merging") throw new Error(t().tasks.errors.stopSupplement);
    if (TERMINAL.has(row.status)) return;
    if (!row.turn_id || row.status === "needs_input") {
      this.store.db.prepare("UPDATE tasks SET status='interrupted',completed_at=? WHERE id=?").run(Date.now(), id);
    } else {
      const result = await this.store.agent.interrupt(this.store.executor(row));
      if (!result.ok) throw new Error(result.message);
      // An interrupt may complete synchronously; never replace a settled result.
      if (!TERMINAL.has(this.store.get(id)!.status))
        this.store.db.prepare("UPDATE tasks SET status='stopping' WHERE id=?").run(id);
    }
    this.wake();
  }
  /**
   * The person sets aside a task whose result was never confirmed (`unknown`): it moves to
   * the stopped ones, saying so. Nothing is replayed; only a task left unconfirmed can be archived.
   */
  archive(id: string) {
    const row = this.store.get(id);
    if (!row || row.merged_into) throw new Error(t().tasks.errors.notFound);
    if (row.status !== "unknown") throw new Error(t().tasks.errors.archiveOnlyUnknown);
    const note = t().tasks.notes.archived;
    this.store.db
      .prepare(
        "UPDATE tasks SET status='interrupted',error=?,completed_at=COALESCE(completed_at,?) WHERE id=? AND status='unknown'",
      )
      .run(row.error ? `${row.error}\n${note}` : note, Date.now(), id);
  }
  retryPlanning(id: string) {
    const row = this.store.get(id);
    if (!row || row.status !== "planning_failed" || row.turn_id) throw new Error(t().tasks.errors.retryOnlyUnplanned);
    this.store.db.prepare("UPDATE tasks SET status='planning',error=NULL WHERE id=?").run(id);
    this.wake();
  }
}
