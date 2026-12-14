import { isMember } from "../../auth/policy.js";
import { readSoul } from "../../soul.js";
import type { Jev } from "../../jev.js";
import type { CodexSessionLike, TurnAttachment } from "../../codex/manager.js";
import { resolveResources, type ResourceSandbox } from "../resources.js";
import {
  applyTaskReference,
  cleanTitle,
  jevPlan,
  parsePlan,
  planningPrompt,
  titlePrompt,
  type PlanningTask,
  type PlanReport,
  type TaskPlan,
} from "../planning.js";
import {
  RECALL_CAP,
  recordRecall,
  STEP_ANSWER_CHARS,
  STEP_PROMPT_CHARS,
  type RecallEvent,
  type RecallSource,
} from "../recall.js";
import type { DispatchTimingSink } from "../../codex/dispatchTiming.js";
import {
  dispatchAdvice,
  formatTimeline,
  lastQuestion,
  routingQuestion,
  timeline,
  type JevRelevance,
} from "../context.js";
import { decideEffort, EFFORT_QUESTION, effortQuestion, type EffortDecision } from "../effort.js";
import { describeNow } from "../schedules.js";
import { messageLocale } from "../../locale.js";
import { t } from "../../i18n/index.js";
import { limitMessage } from "../../quota.js";
import {
  ACTIVE_CANDIDATES,
  RECENT_CANDIDATES,
  RECENT_SCHEDULED_CANDIDATES,
  MAX_CANDIDATES,
  RECALLED,
  TaskRow,
  HANDBACK_PREFIX,
  MAX_RELATED_TURNS,
  DISPATCHED,
} from "./shared.js";
import type { TaskRecall } from "../recall.js";
import type { TaskStore } from "./store.js";
import type { ScheduleBook } from "./scheduleBook.js";
import type { TaskNotifier } from "./notifier.js";
import type { AskEffort } from "./effortAsk.js";

/**
 * Planning: Jev decides whether a new message is its own task, a supplement to one
 * or a schedule change, and the plan is admitted.
 */
export class Planner {
  private planning = false;
  private readonly codex: CodexSessionLike;
  private readonly jev?: Jev;
  private readonly resourceSandbox?: ResourceSandbox;
  private readonly recall: TaskRecall;
  private readonly askEffort: AskEffort;
  private readonly wake: () => void;
  constructor(
    private readonly store: TaskStore,
    private readonly book: ScheduleBook,
    private readonly notifier: TaskNotifier,
    deps: {
      codex: CodexSessionLike;
      jev?: Jev;
      resourceSandbox?: ResourceSandbox;
      recall: TaskRecall;
      askEffort: AskEffort;
      /** Wakes the task loop once a plan is admitted or has failed. */
      wake: () => void;
    },
  ) {
    this.codex = deps.codex;
    this.jev = deps.jev;
    this.resourceSandbox = deps.resourceSandbox;
    this.recall = deps.recall;
    this.askEffort = deps.askEffort;
    this.wake = deps.wake;
  }
  async planNext() {
    if (this.store.closed || this.planning) return;
    const row = this.store.rowsWithStatus("planning")[0];
    if (!row) return;
    this.planning = true;
    const started = Date.now();
    let measured = false;
    const trace: RecallEvent = {
      taskId: row.id,
      ownerId: this.store.ownerId(row),
      candidates: [],
      searches: [],
      rounds: 0,
      chosen: { related: [], appendTo: null },
      gold: null,
      latencyMs: 0,
      promptChars: 0,
      failed: true,
      steps: [],
    };
    const steps = trace.steps!;
    try {
      const owner = this.store.ownerId(row);
      const everything = this.store.rows().filter((t) => this.store.ownerId(t) === owner);
      // Auto effort: Jev also says how much reasoning this message needs (see effort.ts).
      const auto = this.jev?.enabled ? this.store.agent.autoEffort(owner, row.model) : null;
      const all = everything
        .filter((t) => !t.merged_into && t.created_at < row.created_at)
        .map((t) => ({
          ...t,
          input_text: this.store.taskContext(t),
          clarification:
            t.status === "needs_input" && t.plan_json
              ? ((JSON.parse(t.plan_json) as TaskPlan).clarification ?? null)
              : null,
          latestMessage:
            t.result ?? (t.turn_id && DISPATCHED.has(t.status) ? this.store.latestAgentMessage(t.turn_id) : null),
        }));
      const byId = new Map(all.map((t) => [t.id, t]));
      // Dispatch is per session: a task and the tasks that resumed it share one execution session,
      // so they are one candidate, represented by the session's latest task (what a steer or resume
      // reaches), with how the session began. Otherwise Jev and the dispatcher split one continuation
      // between a session's turns.
      const sessions = new Map<string, Array<(typeof all)[number]>>();
      for (const t of all) sessions.set(this.store.executor(t), [...(sessions.get(this.store.executor(t)) ?? []), t]);
      const covered = new Set<string>();
      const candidates = new Map<string, PlanningTask & { source: RecallSource; rank?: number; score?: number }>();
      const add = (t: PlanningTask, source: RecallSource, hit?: { rank: number; score: number }): boolean => {
        const turns = sessions.get(this.store.executor(byId.get(t.id) ?? (t as TaskRow))) ?? [];
        const lead = turns.at(-1) ?? t,
          first = turns[0];
        for (const turn of turns) covered.add(turn.id);
        covered.add(t.id);
        if (candidates.has(lead.id)) return false;
        candidates.set(lead.id, {
          ...lead,
          source,
          ...(hit ? { rank: hit.rank, score: Math.round(hit.score * 100) / 100 } : {}),
          ...(first && turns.length > 1
            ? { session: { turns: turns.length, title: first.title, request: first.input_text } }
            : {}),
        });
        return true;
      };
      // Separate live work from finished work before inverted-document
      // search, so a burst in one group cannot evict the other.
      const activeTasks = all.filter(
        (t) => ["planning", "needs_input", "waiting", "blocked"].includes(t.status) || DISPATCHED.has(t.status),
      );
      const finishedTasks = all.filter((t) => !activeTasks.includes(t));
      for (const t of activeTasks.slice(-ACTIVE_CANDIDATES)) add(t, "active");
      // Newest first; a daily run must not push the person's own recent work out of view.
      // It stays reachable through recall and an explicit reference (a reply to a push).
      let recent = 0,
        scheduledRecent = 0;
      for (const t of [...finishedTasks].reverse()) {
        if (recent >= RECENT_CANDIDATES) break;
        if (byId.get(t.id)?.schedule_id && ++scheduledRecent > RECENT_SCHEDULED_CANDIDATES) continue;
        if (add(t, "recent")) recent += 1;
      }
      const windowIds = new Set(candidates.keys());
      const explicit = row.related_task_id ? this.store.get(row.related_task_id) : null;
      const inputContext = this.store.taskContext(row);
      this.recall.forget(everything.filter((t) => t.merged_into).map((t) => t.id));
      this.recall.sync(
        all.map((t) => ({
          id: t.id,
          ownerId: trace.ownerId,
          title: t.title,
          body: t.input_text,
          result: t.result,
          latestMessage: t.latestMessage,
        })),
      );
      const recalled = (query: string, source: RecallSource) => {
        const take = Math.min(RECALL_CAP, MAX_CANDIDATES - candidates.size);
        if (take <= 0) return;
        trace.searches.push(query);
        for (const hit of this.recall.search(trace.ownerId, query, {
          exclude: new Set([row.id, ...covered]),
          cap: take,
        })) {
          const t = byId.get(hit.id);
          if (t) add(t, source, hit);
        }
      };
      if (explicit) {
        // A task pointed at by hand is the answer search should have found: measure where it ranks.
        const rank = this.recall.rank(trace.ownerId, inputContext).find((h) => h.id === explicit.id)?.rank ?? null;
        trace.gold = { id: explicit.id, rank, inWindow: windowIds.has(explicit.id) };
        // A quoted task fixes the route by its own state (a steer while it works, a resume once
        // it finished), so no dispatcher model runs: the message keeps that task's title.
        const plan: TaskPlan = {
          title: explicit.title,
          related: [],
          dependencies: [],
          resources: [],
          clarification: null,
        };
        applyTaskReference(plan, this.store.referenceTarget(row)!);
        // A steer joins a turn already running at its own effort; a resume starts a new turn.
        const effort =
          auto && !plan.appendTo
            ? await this.askEffort(auto, inputContext, timeline(everything, row), row.created_at)
            : undefined;
        if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
        if (effort) steps.push({ kind: "effort", at: Date.now(), decision: effort });
        trace.candidates = [{ id: explicit.id, source: "explicit" }];
        trace.repairs = [];
        trace.failReason = null;
        trace.failed = false;
        measured = true;
        steps.push({ kind: "plan", at: Date.now(), plan, repairs: [] });
        await this.admitPlan(row, plan, inputContext, effort);
        return;
      }
      recalled(inputContext, "recall");
      // Terse follow-ups can omit the entity; query the inverted index
      // once more with the adjacent task titles, still before Jev.
      if (inputContext.trim().length < 30 && candidates.size < MAX_CANDIDATES)
        recalled(
          `${inputContext}\n${all
            .filter((t) => !t.schedule_id)
            .slice(-3)
            .map((t) => t.title)
            .join("\n")}`,
          "context",
        );
      const files = [row, ...this.store.mergedRows(row.id)].flatMap(
        (t) => JSON.parse(t.attachments_json) as TurnAttachment[],
      );
      const planningInput = [
        inputContext,
        ...(files.length ? [`Attachments so far (the executor can read them): ${JSON.stringify(files)}`] : []),
      ]
        .filter(Boolean)
        .join("\n\n");
      const soul = readSoul(this.store.cfg).content;
      // A member's dispatcher runs on its assigned model; the owner's on the default dispatch model.
      const ask = (prompt: string, onTiming: DispatchTimingSink) =>
        isMember(this.store.db, this.store.ownerId(row))
          ? this.codex.planTask?.(prompt, soul, this.store.agent.memberSettings().model, onTiming)
          : this.codex.planTask?.(prompt, soul, undefined, onTiming);
      const askWithTiming = async (prompt: string, round: number) => {
        const phaseStarted = Date.now();
        const contextAt = steps.find((s) => s.kind === "context")?.at;
        const jevAt = steps.find((s) => s.kind === "jev")?.at;
        const step: Extract<(typeof steps)[number], { kind: "timing" }> = {
          kind: "timing",
          at: phaseStarted,
          round,
          timing: {
            queueMs: Math.max(0, Number(started - row.created_at)),
            ...(contextAt ? { contextMs: contextAt - started } : {}),
            ...(contextAt && jevAt ? { jevMs: jevAt - contextAt } : {}),
          },
        };
        steps.push(step);
        try {
          // A parked sandbox must wake before the classifier starts.
          await this.store.agent.ensureSandbox();
          step.timing.sandboxMs = Date.now() - phaseStarted;
          return await ask(prompt, (timing) => Object.assign(step.timing, timing));
        } finally {
          step.timing.totalMs = Date.now() - phaseStarted;
        }
      };
      // The conversation in order, and Jev's second opinion on which task this message continues.
      // The timeline names each message's session by the same task the candidates use.
      const lines = timeline(everything, row).map((entry) => {
        const owner = byId.get(entry.taskId);
        const lead = owner ? sessions.get(this.store.executor(owner))?.at(-1) : undefined;
        return lead && lead.id !== entry.taskId
          ? {
              ...entry,
              taskId: lead.id,
              title: lead.title,
              status: lead.status,
              ask: lastQuestion(lead),
              session: true,
            }
          : entry;
      });
      const timelineText = formatTimeline(lines, row.created_at);
      const scheduling = {
        now: Date.now(),
        timezone: this.store.cfg.browser.timezone,
        schedules: this.book.planningSchedules(trace.ownerId),
      };
      steps.push({ kind: "context", at: Date.now(), timeline: timelineText, candidates: candidates.size });
      let relevance: JevRelevance | null = null;
      let effort: EffortDecision | undefined;
      // Without a routing question, the effort question goes alone, alongside the dispatcher.
      const effortAsk = auto && !candidates.size ? this.askEffort(auto, inputContext, lines, row.created_at) : null;
      if (candidates.size && this.jev?.enabled) {
        const pool = [...candidates.values()].map((t) => ({
          ...byId.get(t.id)!,
          ...t,
          recalled: RECALLED.has(t.source),
        }));
        const q = routingQuestion(inputContext, pool, lines, row.created_at);
        const criteria = q.questions.route!.criteria;
        // One request: the effort answer rides along and, being optional, never fails the routing.
        if (auto) q.questions[EFFORT_QUESTION] = effortQuestion(auto.levels);
        try {
          const r = await this.jev.decide(q.state, q.questions, {
            timeoutMs: this.store.cfg.jev.dispatchTimeoutMs,
            optional: [EFFORT_QUESTION],
          });
          const { [EFFORT_QUESTION]: effortAnswer, ...routing } = r.answers;
          if (auto) effort = decideEffort(auto, effortAnswer);
          relevance = dispatchAdvice(routing, pool);
          const advice = relevance.suggestion!;
          trace.jev = {
            choice: relevance.choice,
            probability: advice.probability,
            confident: relevance.confident,
            latencyMs: r.latencyMs,
            scores: relevance.scores!,
            suggestion: advice,
            answers: r.answers,
          };
          const probabilities = Object.fromEntries(
            Object.entries(r.answers.route!.probabilities).map(([key, p]) => [
              key === "NEW" ? "NEW" : key.split(":", 2)[1]!,
              p,
            ]),
          );
          steps.push({
            kind: "jev",
            at: Date.now(),
            criteria,
            result: {
              choice: relevance.choice,
              probabilities,
              confident: relevance.confident,
              latencyMs: r.latencyMs,
              scores: relevance.scores!,
              suggestion: advice,
              answers: r.answers,
            },
          });
        } catch (err) {
          trace.jev = { error: err instanceof Error ? err.message : String(err) };
          steps.push({ kind: "jev", at: Date.now(), criteria, error: trace.jev.error });
          if (auto) effort = decideEffort(auto, null, trace.jev.error);
        }
        if (effort) steps.push({ kind: "effort", at: Date.now(), decision: effort });
        if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
        if (this.store.taskContext(this.store.get(row.id)!) !== inputContext) return;
      }
      const previous: PlanningTask[] = [...candidates.values()];
      // Jev sure of the route (it agrees with the dispatcher ~97% of the time there): take it as the
      // plan, start the executor now and name the task on the side, without waiting for a dispatcher.
      const direct =
        relevance?.suggestion && relevance.suggestion.probability > this.store.cfg.jev.directProbability
          ? jevPlan(relevance, previous, row.title)
          : null;
      if (direct) {
        trace.candidates = [...candidates.values()].map((c) => ({
          id: c.id,
          source: c.source,
          ...(c.rank ? { rank: c.rank, score: c.score } : {}),
        }));
        trace.repairs = [];
        trace.failReason = null;
        trace.failed = false;
        measured = true;
        steps.push({ kind: "plan", at: Date.now(), plan: direct, repairs: [] });
        await this.admitPlan(row, direct, inputContext, effort);
        // A supplement keeps the title of the task it joins.
        if (!direct.appendTo && this.store.get(row.id)?.status === "waiting") void this.nameTask(row.id, inputContext);
        return;
      }
      // Jev's displayed 0% means the task cannot help the dispatcher classify this
      // message. Keep the full candidate set in the dispatch log, but do
      // not send that task's input/result/latest message (or its timeline
      // excerpt) to the dispatcher.
      const zeroIds = new Set(previous.filter((t) => relevance?.scores?.[t.id] === 0).map((t) => t.id));
      const lunaCandidates = previous.filter((t) => !zeroIds.has(t.id));
      const lunaTimeline = zeroIds.size
        ? formatTimeline(
            lines.filter((entry) => entry.current || !zeroIds.has(entry.taskId)),
            row.created_at,
          )
        : timelineText;
      trace.rounds = 1;
      const prompt = planningPrompt(planningInput, lunaCandidates, row.related_task_id, {
        timeline: lunaTimeline,
        jev: relevance,
        now: describeNow(scheduling.now, scheduling.timezone),
        timezone: scheduling.timezone,
        schedules: scheduling.schedules,
        locale: this.store.locale(),
      });
      trace.promptChars += prompt.length;
      let raw = await askWithTiming(prompt, 1);
      if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
      if (this.store.taskContext(this.store.get(row.id)!) !== inputContext) return;
      steps.push({
        kind: "ask",
        at: Date.now(),
        round: 1,
        prompt: prompt.slice(0, STEP_PROMPT_CHARS),
        answer: raw?.slice(0, STEP_ANSWER_CHARS) ?? null,
      });
      const report: PlanReport = { repairs: [] };
      let plan = parsePlan(
        raw ?? null,
        lunaCandidates,
        row.related_task_id,
        this.store.cfg.sandbox.containerWorkspaceDir,
        report,
        scheduling,
      );
      // One more chance with the reason, instead of failing the message outright.
      // (A dispatcher that gave no answer in time throws instead: re-asking would only wait again.)
      if (!plan) {
        trace.rounds += 1;
        const prompt = planningPrompt(planningInput, lunaCandidates, row.related_task_id, {
          correction: report.error ?? t().tasks.planning.unusable,
          timeline: lunaTimeline,
          jev: relevance,
          now: describeNow(scheduling.now, scheduling.timezone),
          timezone: scheduling.timezone,
          schedules: scheduling.schedules,
          locale: this.store.locale(),
        });
        trace.promptChars += prompt.length;
        raw = await askWithTiming(prompt, trace.rounds);
        if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
        if (this.store.taskContext(this.store.get(row.id)!) !== inputContext) return;
        const first = report.error;
        steps.push({
          kind: "ask",
          at: Date.now(),
          round: trace.rounds,
          prompt: prompt.slice(0, STEP_PROMPT_CHARS),
          answer: raw?.slice(0, STEP_ANSWER_CHARS) ?? null,
          correction: first ?? t().tasks.planning.unusable,
        });
        report.error = undefined;
        plan = parsePlan(
          raw ?? null,
          lunaCandidates,
          row.related_task_id,
          this.store.cfg.sandbox.containerWorkspaceDir,
          report,
          scheduling,
        );
        report.repairs.unshift(t().tasks.planning.retried(first ?? t().tasks.planning.unusable));
      }
      // Old model output may still contain a preflight question. The
      // executor has the tools and history needed to decide whether to ask.
      if (plan) {
        plan.clarification = null;
        delete plan.options;
        // An executor's finished turn cannot accept a steer. The answer
        // must resume that same thread as a new turn.
        const target = plan.appendTo ? this.store.get(plan.appendTo) : null;
        if (target?.status === "needs_input" && target.turn_id) {
          plan.appendTo = null;
          plan.resume = target.id;
          plan.decision = { kind: "resume", taskId: target.id };
          plan.related = [...new Set([...plan.related, target.id])];
          plan.dependencies = plan.dependencies.filter((id) => id !== target.id);
        }
        if (relevance) plan.jev = relevance;
      }
      trace.candidates = [...candidates.values()].map((c) => ({
        id: c.id,
        source: c.source,
        ...(c.rank ? { rank: c.rank, score: c.score } : {}),
      }));
      trace.repairs = report.repairs;
      trace.failReason = report.error ?? null;
      measured = true;
      trace.latencyMs = Date.now() - started;
      if (plan) {
        trace.failed = false;
        trace.chosen = { related: plan.related, appendTo: plan.appendTo ?? null, resume: plan.resume ?? null };
        steps.push({ kind: "plan", at: Date.now(), plan, repairs: report.repairs });
      }
      if (!plan) throw new Error(t().tasks.errors.planningFailed(report.error ?? t().tasks.planning.unusable));
      // Setting up or changing a schedule needs no executor: answer right here.
      if (plan.scheduleAction || (plan.schedule && !plan.schedule.runNow)) {
        if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
        if (this.store.taskContext(this.store.get(row.id)!) !== inputContext) return;
        let answer: string;
        if (plan.scheduleAction?.action === "update") {
          const changed = this.book.updateScheduleFor(trace.ownerId, {
            id: plan.scheduleAction.id,
            title: plan.title,
            instruction: plan.schedule!.instruction,
            schedule: plan.schedule!.spec,
          });
          answer = changed.ok ? changed.message : t().tasks.schedules.notUpdated(changed.error);
        } else {
          // Cancelling one schedule and setting up another in the same message does both.
          const action = plan.scheduleAction?.action;
          answer = [
            action ? this.book.applyScheduleAction(trace.ownerId, plan.scheduleAction!.id, action) : null,
            plan.schedule ? this.book.createSchedule(row, plan) : null,
          ]
            .filter(Boolean)
            .join("\n\n");
        }
        this.store.db
          .prepare("UPDATE tasks SET title=?,plan_json=?,status='completed',result=?,completed_at=? WHERE id=?")
          .run(plan.title, JSON.stringify(plan), answer, Date.now(), row.id);
        this.store.agent.renameConversation(row.conversation_id, plan.title);
        return;
      }
      if (effortAsk) {
        effort = await effortAsk;
        if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
        steps.push({ kind: "effort", at: Date.now(), decision: effort });
      }
      await this.admitPlan(row, plan, inputContext, effort);
    } catch (err) {
      if (!this.store.closed && this.store.get(row.id)?.status === "planning") {
        const reason = err instanceof Error ? err.message : t().tasks.errors.planningFailedGeneric;
        // The dispatcher is turned away too once the day's tokens run out: the person is told when they come back.
        const resetsAt = this.store.overQuota();
        this.store.db
          .prepare("UPDATE tasks SET status='planning_failed',error=? WHERE id=?")
          .run(resetsAt !== null ? limitMessage(resetsAt, this.store.accountZone()) : reason, row.id);
        measured = true;
        trace.failed = true;
        trace.failReason ??= reason;
        steps.push({ kind: "failed", at: Date.now(), reason });
      }
    } finally {
      this.planning = false;
      // Only a dispatch that reached a decision (or failed to) is measured; a superseded one is not.
      if (measured) {
        trace.latencyMs = Date.now() - started;
        const finalPlan = steps.findLast((s) => s.kind === "plan");
        if (!trace.failed && finalPlan?.kind === "plan") {
          const plan = finalPlan.plan as TaskPlan;
          trace.chosen = { related: plan.related, appendTo: plan.appendTo ?? null, resume: plan.resume ?? null };
        }
        try {
          recordRecall(this.store.db, trace);
        } catch {
          /* monitoring never blocks dispatch */
        }
      }
      this.wake();
    }
  }
  /**
   * Related tasks with the sessions they lead: dispatch sees a session as its latest turn, but its first turn
   * usually holds the main result, so the executor gets the first and the latest two (the rest via history_get).
   */
  private sessionTurns(related: string[], row: TaskRow): string[] {
    const rows = this.store.rows().filter((t) => t.created_at < row.created_at && !t.merged_into);
    const out = related.flatMap((id) => {
      const t = this.store.get(id);
      if (!t) return [id];
      const turns = rows.filter(
        (r) => this.store.executor(r) === this.store.executor(t) && r.created_at <= t.created_at,
      );
      return [...new Set([turns[0]?.id, ...turns.slice(-2).map((r) => r.id), id].filter((x): x is string => !!x))];
    });
    return [...new Set(out)].slice(0, MAX_RELATED_TURNS);
  }
  /** Name a task Jev routed directly, once the small title model answers; it never holds up the task. */
  private async nameTask(id: string, text: string): Promise<void> {
    const row = this.store.get(id);
    if (!row || !this.codex.titleTask) return;
    const model = isMember(this.store.db, this.store.ownerId(row))
      ? this.store.agent.memberSettings().model
      : undefined;
    const title = cleanTitle(
      await this.codex.titleTask(titlePrompt(text, this.store.locale()), model).catch(() => null),
    );
    const now = this.store.get(id);
    if (!title || this.store.closed || !now || now.merged_into || now.title !== row.title) return;
    this.store.db
      .prepare("UPDATE tasks SET title=?,plan_json=json_set(plan_json,'$.title',?) WHERE id=?")
      .run(title, title, id);
    this.store.agent.renameConversation(now.conversation_id, title);
  }
  /** Admit a planning task under its plan: a supplement to the task it steers, or a waiting task of its own. */
  private async admitPlan(row: TaskRow, plan: TaskPlan, inputContext: string, effort?: EffortDecision) {
    const root = this.store.cfg.sandbox.containerWorkspaceDir;
    plan.related = this.sessionTurns([...plan.dependencies, ...plan.related], row);
    // Historical resource hints only coordinate queueing/prewarming;
    // they are not an authorization boundary for the executor.
    if (this.resourceSandbox && plan.resources.length)
      plan.resources = await resolveResources(plan.resources, root, this.resourceSandbox);
    if (this.store.closed || this.store.get(row.id)?.status !== "planning") return;
    if (this.store.taskContext(this.store.get(row.id)!) !== inputContext) return;
    // Jev's level replaces the fallback frozen at submit; a supplement that later becomes its own task keeps it too.
    if (effort) {
      plan.effort = effort;
      if (effort.source === "jev")
        this.store.db.prepare("UPDATE tasks SET effort=? WHERE id=?").run(effort.effort, row.id);
    }
    if (plan.appendTo) {
      this.store.db
        .prepare("UPDATE tasks SET title=?,plan_json=?,merged_into=?,status='merging',error=NULL WHERE id=?")
        .run(plan.title, JSON.stringify(plan), plan.appendTo, row.id);
      return;
    }
    const finalContinued = plan.resume ? this.store.get(plan.resume) : null;
    if (finalContinued)
      this.store.db
        .prepare("UPDATE tasks SET related_task_id=?,execution_conversation_id=? WHERE id=?")
        .run(finalContinued.id, this.store.executor(finalContinued), row.id);
    else if (row.execution_conversation_id)
      this.store.db.prepare("UPDATE tasks SET execution_conversation_id=NULL WHERE id=?").run(row.id);
    // "Do it now, and every day from now on": the schedule, then this run.
    if (plan.schedule) plan.description = this.book.createSchedule(row, plan, true);
    this.store.db
      .prepare("UPDATE tasks SET title=?,plan_json=?,status=?,error=NULL WHERE id=?")
      .run(plan.title, JSON.stringify(plan), "waiting", row.id);
    if (finalContinued?.status === "needs_input" && finalContinued.turn_id) {
      const answeredPlan = JSON.parse(finalContinued.plan_json!) as TaskPlan;
      answeredPlan.answeredBy = row.id;
      // Added to the answer the person reads, in the language of what they just wrote (the console's otherwise).
      const words = t(messageLocale(row.input_text) ?? undefined).tasks.notes;
      const acknowledgement = row.client_message_id.startsWith(HANDBACK_PREFIX)
        ? words.handedBack
        : words.supplementReceived;
      this.store.db
        .prepare("UPDATE tasks SET status='completed',result=?,plan_json=? WHERE id=? AND status='needs_input'")
        .run(
          [finalContinued.result, acknowledgement].filter(Boolean).join("\n\n"),
          JSON.stringify(answeredPlan),
          finalContinued.id,
        );
    }
    this.store.agent.renameConversation(row.conversation_id, plan.title);
    this.notifier.notifyChange(row.id, "planning");
  }
}
