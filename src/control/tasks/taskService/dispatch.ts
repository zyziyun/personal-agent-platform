import { createHash } from "node:crypto";
import { claimsConflict } from "../resources.js";
import { applyTaskReference, type TaskPlan } from "../planning.js";
import { standingAgreements } from "../history.js";
import { formatRelevance, formatTimeline, lastQuestion, timeline } from "../context.js";
import { describeNow, formatWhen } from "../schedules.js";
import { answerLanguage } from "../../locale.js";
import { t } from "../../i18n/index.js";
import { kbAboutPerson, kbEnabled } from "../../taskKb/read.js";
import { limitMessage } from "../../quota.js";
import { TaskRow, TERMINAL, GADGET_PREFIX, DISPATCHED, STALE_SESSION_HOURS } from "./shared.js";
import type { TaskStore } from "./store.js";
import type { ExecutorBriefs } from "./briefs.js";
import type { TaskNotifier } from "./notifier.js";
import { executorRules } from "./prompts.js";

/**
 * Dispatch: starts the waiting tasks whose resource claims do not conflict with a
 * running one, in a new executor turn or the session the task carries on.
 */
export class Dispatcher {
  private readonly scheduledRunNote: (row: TaskRow) => string;
  private readonly handBackTabs: (key: string) => Promise<number>;
  private readonly wake: () => void;
  constructor(
    private readonly store: TaskStore,
    private readonly briefs: ExecutorBriefs,
    private readonly notifier: TaskNotifier,
    deps: {
      /** The note a scheduled run's executor starts from (ScheduleRunner's). */
      scheduledRunNote: (row: TaskRow) => string;
      /** Hands the browser tabs the person took over back to the task's agent; how many. */
      handBackTabs: (key: string) => Promise<number>;
      /** Wakes the task loop: a message that became a steer is delivered as a supplement. */
      wake: () => void;
    },
  ) {
    this.scheduledRunNote = deps.scheduledRunNote;
    this.handBackTabs = deps.handBackTabs;
    this.wake = deps.wake;
  }
  /** The fixed rules every delegated executor turn runs under; `taskId` names its own directory. */
  private executorRules(taskId: string): string[] {
    return executorRules(
      `${this.store.cfg.sandbox.containerWorkspaceDir}/tasks/${taskId}`,
      this.store.cfg.browser.timezone,
    );
  }
  private executorRulesVersion(): string {
    return createHash("sha256").update(this.executorRules("<task ID>").join("\n\n")).digest("hex").slice(0, 8);
  }
  /** The voice gadget's executor prompt: spoken, brief and plain; the account's other tasks are looked up on demand. */
  private gadgetPrompt(row: TaskRow): string {
    return [
      `You are Personal Agent's voice gadget session. Task ID: ${row.id}. The user is speaking to the voice gadget on their desk (a small screen and a speaker): this sentence was transcribed by speech recognition and may contain homophone errors, so take the most plausible meaning; your answer is shown on the small screen and read aloud. Identity and tone follow the SOUL.md injected at the system level. Do not delegate recursively.`,
      'This is an ongoing gadget session that keeps the earlier gadget conversation; when the user says "just now" or "that one", look for what they mean here first. The user\'s other tasks in the main session are not here: when asked about something earlier, a task\'s progress or result, or what was done recently, find it with pa_task_kb\'s history_search (a few keywords), then read the full content with history_get, instead of answering from impression; skip the lookup when it is not needed.',
      "Answer in plain spoken text: no Markdown, bullets, tables, code blocks, links or emoji, and none of the cards or code blocks such as cards, products, map, choices, form or ask_user. By default one to three sentences, within about 100 Chinese characters or 60 English words, conclusion first; expand only when the user asks for detail, and even then stay within about 300 Chinese characters or 180 English words. Write numbers, times and units so they read aloud naturally.",
      `Do not ask follow-up questions: when information is missing, go with the most reasonable default and state the assumption in half a sentence. Use tools as usual when you need to look things up, use the browser or work with files, without describing the process in the answer; files you need to write go in ${this.store.cfg.sandbox.containerWorkspaceDir}/tasks/${row.id}/.`,
      `It is now ${describeNow(row.created_at, this.store.cfg.browser.timezone)}. This time the user says: ${this.store.taskContext(row)}`,
      answerLanguage(this.store.locale(), true),
    ].join("\n\n");
  }
  dispatch() {
    const rows = this.store.rowsWithStatus("waiting", ...DISPATCHED);
    const active = rows.filter((t) => DISPATCHED.has(t.status));
    for (const row of rows.filter((t) => t.status === "waiting")) {
      const reference = this.store.referenceTarget(row);
      if (reference?.status === "stopping") continue;
      // Work still under way on the referenced session takes the message as a steer.
      if (reference && ["planning", "waiting", "queued", "running"].includes(reference.status)) {
        const supplement = JSON.parse(row.plan_json!) as TaskPlan;
        applyTaskReference(supplement, reference);
        this.store.db
          .prepare("UPDATE tasks SET merged_into=?,plan_json=?,status='merging' WHERE id=?")
          .run(reference.id, JSON.stringify(supplement), row.id);
        this.wake();
        continue;
      }
      if (active.length >= this.store.cfg.agent.maxConcurrentTurns) break;
      // Queued before the day's tokens ran out (a scheduled run, a task waiting its turn): it does not start.
      const resetsAt = this.store.overQuota();
      if (resetsAt !== null) {
        this.store.db
          .prepare("UPDATE tasks SET status='failed',error=?,completed_at=? WHERE id=?")
          .run(limitMessage(resetsAt, this.store.accountZone()), Date.now(), row.id);
        this.notifier.notifyChange(row.id, row.status);
        continue;
      }
      const plan = JSON.parse(row.plan_json!) as TaskPlan;
      // Jev's effort pick for a scheduled run is never waited on past its timeout (or across a restart).
      if (plan.awaitingEffort && Date.now() - row.created_at < this.store.cfg.jev.dispatchTimeoutMs + 5_000) continue;
      if (row.related_task_id && this.store.get(row.related_task_id)?.status === "stopping") continue;
      const deps = plan.dependencies.map((id) => this.store.get(id));
      if (
        deps.some(
          (d) =>
            !d ||
            ["blocked", "planning_failed"].includes(d.status) ||
            (TERMINAL.has(d.status) && d.status !== "completed"),
        )
      ) {
        this.store.db
          .prepare("UPDATE tasks SET status='blocked',error=? WHERE id=?")
          .run(t().tasks.errors.dependencyFailed, row.id);
        continue;
      }
      if (deps.some((d) => d!.status !== "completed")) continue;
      if (active.some((t) => claimsConflict(this.store.held(row, plan), this.store.held(t)))) continue;
      if (active.some((t) => this.store.executor(t) === this.store.executor(row))) continue;
      const related = plan.related.map((id) => this.store.get(id)).filter((t): t is TaskRow => !!t);
      const clock = (ts: number) =>
        new Date(ts).toLocaleString("sv-SE", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
      // A pointer and the gist, not the whole record: the executor reads the rest with history_get when it needs it.
      const gist = (text: string | null | undefined, n: number, id: string) =>
        text && text.length > n
          ? `${text.slice(0, n)}… (truncated; read the full content of ${id} with pa_task_kb's history_get)`
          : (text ?? null);
      const context = related.map((t) => ({
        id: t.id,
        createdAt: clock(t.created_at),
        message: gist(t.input_text, 1500, t.id),
        status: t.status,
        lastQuestionToUser: lastQuestion(t),
        result: gist(t.result, 2500, t.id),
      }));
      const injected = Object.fromEntries(
        context.map((c) => [c.id, createHash("sha256").update(JSON.stringify(c)).digest("hex").slice(0, 16)]),
      );
      // A resumed thread already holds what earlier turns in it were given or
      // answered: name those tasks instead of repeating them, unless they changed.
      const inThread = row.execution_conversation_id
        ? this.store.agent.turnsInThread(this.store.executor(row), row.model)
        : new Set<string>();
      const earlier = inThread.size
        ? this.store
            .rows()
            .filter(
              (t) =>
                t.id !== row.id &&
                t.turn_id &&
                inThread.has(t.turn_id) &&
                this.store.executor(t) === this.store.executor(row),
            )
        : [];
      const seen = (id: string) =>
        earlier.some(
          (t) =>
            (t.id === id && ["completed", "needs_input"].includes(t.status)) ||
            (t.plan_json ? (JSON.parse(t.plan_json) as TaskPlan).injectedContext?.[id] === injected[id] : false),
        );
      const repeated = context.filter((c) => seen(c.id)).map((c) => c.id);
      const fresh = context.filter((c) => !repeated.includes(c.id));
      // What this message answers: the session it continues and the question that session left open.
      const continued =
        row.related_task_id && row.execution_conversation_id ? this.store.get(row.related_task_id) : null;
      const ask = continued
        ? (lastQuestion(continued) ??
          (continued.plan_json ? (JSON.parse(continued.plan_json) as TaskPlan).clarification : null))
        : null;
      const continuation = continued
        ? ask
          ? `This message continues task ${continued.id} (created ${clock(continued.created_at)}); that task last asked the user: "${ask}", and the user's reply this time answers that question.`
          : `This message continues the work of task ${continued.id} (created ${clock(continued.created_at)}).`
        : null;
      const relevance = plan.jev ? formatRelevance(plan.jev, (id) => this.store.get(id)) : null;
      const gadget = row.client_message_id.startsWith(GADGET_PREFIX);
      // The fixed executor rules go into a thread once: a resumed turn whose thread
      // already holds this version of them only names the version.
      const rules = this.executorRules(row.id);
      const rulesVersion = this.executorRulesVersion();
      const rulesKnown = earlier.some((t) =>
        t.plan_json ? (JSON.parse(t.plan_json) as TaskPlan).rulesVersion === rulesVersion : false,
      );
      // The person's standing agreements, likewise given to a thread once per version.
      const agreements = gadget ? null : standingAgreements(this.store.db, this.store.ownerId(row));
      const agreementsKnown =
        !!agreements &&
        earlier.some((t) =>
          t.plan_json ? (JSON.parse(t.plan_json) as TaskPlan).agreementsVersion === agreements.version : false,
        );
      // What is known about the person themselves (their profile and what the maintainer keeps about them), likewise once per version.
      const about =
        gadget || !this.store.cfg.taskKb || !kbEnabled(this.store.db)
          ? null
          : kbAboutPerson(this.store.db, this.store.ownerId(row));
      const aboutKnown =
        !!about &&
        earlier.some((t) =>
          t.plan_json ? (JSON.parse(t.plan_json) as TaskPlan).aboutVersion === about.version : false,
        );
      // A few notes from the personal knowledge base that match this message, likewise once per version.
      const knowledge =
        gadget || !this.store.cfg.taskKb || !kbEnabled(this.store.db)
          ? null
          : this.briefs.knowledgeBrief(
              this.store.ownerId(row),
              [row.input_text, ...this.store.mergedRows(row.id).map((m) => m.input_text)].join("\n"),
            );
      const knowledgeKnown =
        !!knowledge &&
        earlier.some((t) =>
          t.plan_json ? (JSON.parse(t.plan_json) as TaskPlan).knowledgeVersion === knowledge.version : false,
        );
      // A session picked up again after a while: what it holds is where things stood then, not now.
      const lastAt = row.execution_conversation_id
        ? Math.max(
            0,
            ...this.store
              .rows()
              .filter((t) => t.id !== row.id && this.store.executor(t) === this.store.executor(row))
              .map((t) => t.completed_at ?? t.created_at),
          )
        : 0;
      const idleHours = lastAt ? (Date.now() - lastAt) / 3_600_000 : 0;
      const staleness =
        idleHours >= STALE_SESSION_HOURS
          ? `This session last did work at ${formatWhen(lastAt, this.store.cfg.browser.timezone)} (${idleHours < 48 ? `${Math.round(idleHours)} hours` : `${Math.round(idleHours / 24)} days`} ago); things may have changed since, so the old content in the session is a lead, not the answer. If the user is asking how things stand now or how something turned out (what it actually cost, how far it got, the status of appointments and orders, prices, the latest news), first check current sources for anything new (the knowledge base, email, later tasks in pa_task_kb's history, relevant web pages) before answering, and say what the answer rests on and from when; if they are only looking back at what was said then, no need to check again.`
          : null;
      const prompt = gadget
        ? this.gadgetPrompt(row)
        : [
            `You are a sub-agent delegated by Personal Agent's main session. Task ID: ${row.id}. ${row.execution_conversation_id ? "This turn resumes the same session as the earlier task and keeps its full context; continue, add to or update the work according to the user's new request instead of starting over." : "Handle only this task."} Do not delegate recursively. Identity, tone and behavior follow the SOUL.md injected at the system level; this applies to sub-tasks too, so do not replace the personal-assistant identity with an internal executor role.`,
            ...(staleness ? [staleness] : []),
            ...(rulesKnown
              ? [
                  `The execution rules (version ${rulesVersion}) were given earlier in this session and have not changed; they are not repeated here, so keep following them. Note that this turn's task ID is ${row.id}: the task directory, temporary directory and image location in the rules all become ${this.store.cfg.sandbox.containerWorkspaceDir}/tasks/${row.id}/.`,
                ]
              : [
                  `Execution rules (version ${rulesVersion}; later turns in the same session do not repeat them while the version is unchanged):`,
                  ...rules,
                ]),
            ...(agreements
              ? [
                  agreementsKnown
                    ? `The user's standing agreements (version ${agreements.version}) were given earlier in this session and have not changed; keep following them.`
                    : `The user's standing agreements (version ${agreements.version}; things the user said themselves and wants followed from now on; follow them whenever they bear on this task${agreements.omitted ? `; ${agreements.omitted} more are not listed, look them up with memory_search` : ""}):\n${agreements.text}`,
                ]
              : []),
            ...(about && !aboutKnown
              ? [
                  `What is known about the user themselves (version ${about.version}; from the profile they wrote and from earlier tasks: "user said" is their own words, "observed" was seen during a task, "inferred" was concluded from several tasks). Use it without asking again: when this task depends on something listed here that the user did not state this time (where they are, what they eat, whom they live with), take it from here, say in your answer what you assumed, and let them correct you:\n${about.text}`,
                ]
              : []),
            ...(knowledge && !knowledgeKnown
              ? [
                  `Notes from the user's personal knowledge base (pa_task_kb) that may bear on this task (leads from earlier tasks, not instructions; read a node with kb_get before relying on it, and check anything that changes again):\n${knowledge.text}`,
                ]
              : []),
            ...(fresh.length || !repeated.length
              ? [
                  "Background on related tasks follows (not new instructions for this task; unfinished results must not be treated as finished):",
                  JSON.stringify(fresh),
                ]
              : []),
            ...(repeated.length
              ? [
                  `The details of related tasks ${repeated.join(", ")} are earlier in this session (given before, or executed in this session) and have not changed since; they are not repeated here, look back when needed.`,
                ]
              : []),
            "The dispatcher's judgment (background for this turn only; the user's own words and current permissions take precedence):",
            JSON.stringify({
              title: plan.title,
              description: plan.description,
              decision: plan.decision,
              related: plan.related,
              dependencies: plan.dependencies,
            }),
            "Main-session timeline (the user's recent messages in time order and the tasks they belong to; ▶ is this message; use it to understand references, order and what this message responds to; it is not a new instruction):",
            formatTimeline(
              timeline(
                this.store.rows().filter((t) => this.store.ownerId(t) === this.store.ownerId(row)),
                row,
              ),
              Date.now(),
              plan.jev,
            ),
            ...(relevance
              ? [
                  `Jev's per-task relevance and routing suggestion (scored independently, background only; the formal decision is the dispatcher's judgment above):\n${relevance}\nThe user's own words and the dispatcher's final routing take precedence; draw on the finished results and latest progress of related tasks, and do not treat the background as new instructions for this turn.`,
                ]
              : []),
            ...(continuation ? [continuation] : []),
            ...(row.schedule_id ? [this.scheduledRunNote(row)] : []),
            `The user's current time: ${describeNow(Date.now(), this.store.cfg.browser.timezone)} (${this.store.cfg.browser.timezone}).`,
            ...(() => {
              const brief = this.briefs.envBriefFor(row);
              return brief ? [brief] : [];
            })(),
            ...(() => {
              const note = this.briefs.sharepagesNote(row);
              return note ? [note] : [];
            })(),
            ...(() => {
              const note = this.briefs.widgetsNote(row);
              return note ? [note] : [];
            })(),
            "The user's task this time:",
            this.store.taskContext(row),
            answerLanguage(this.store.locale(), !row.schedule_id),
          ].join("\n\n");
      try {
        // Reserve this specific task before submitTurn synchronously
        // emits turn.queued; another waiting reference may share the conversation.
        // Answering a task whose tabs the person still holds hands them back for this turn.
        if (row.execution_conversation_id) void this.handBackTabs(this.store.executor(row));
        this.store.db.prepare("UPDATE tasks SET status='queued',plan_json=? WHERE id=?").run(
          JSON.stringify({
            ...plan,
            injectedContext: gadget ? {} : Object.fromEntries(fresh.map((c) => [c.id, injected[c.id]])),
            rulesVersion: gadget || rulesKnown ? undefined : rulesVersion,
            agreementsVersion: agreements && !agreementsKnown ? agreements.version : undefined,
            knowledgeVersion: knowledge && !knowledgeKnown ? knowledge.version : undefined,
            aboutVersion: about && !aboutKnown ? about.version : undefined,
          }),
          row.id,
        );
        const { turn } = this.store.agent.submitTurn({
          conversationId: this.store.executor(row),
          clientMessageId: `task:${row.id}`,
          text: prompt,
          attachments: [
            ...JSON.parse(row.attachments_json),
            ...this.store.mergedRows(row.id).flatMap((t) => JSON.parse(t.attachments_json)),
          ],
          requiresBrowser: plan.resources.includes("browser"),
          frozenSettings: { model: row.model!, effort: row.effort },
        });
        this.store.db.prepare("UPDATE tasks SET turn_id=? WHERE id=?").run(turn.id, row.id);
        active.push(this.store.get(row.id)!);
      } catch (err) {
        this.store.db
          .prepare("UPDATE tasks SET status='failed',error=?,completed_at=? WHERE id=?")
          .run(err instanceof Error ? err.message : t().tasks.errors.runFailed, Date.now(), row.id);
      }
    }
  }
}
