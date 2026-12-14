import { DispatchTimeoutError } from "../../src/control/codex/dispatchTiming.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/control/db.js";
import { AgentManager } from "../../src/control/codex/manager.js";
import { TaskService } from "../../src/control/tasks/taskService/index.js";
import { executorQuestion } from "../../src/control/tasks/executorQuestion.js";
import { JsonRpcResponseError } from "../../src/control/codex/jsonrpc.js";
import { parsePlan, planningPrompt, resourcesConflict } from "../../src/control/tasks/planning.js";
import { Logger } from "../../src/common/logger.js";
import { writeAgentSettings } from "../../src/control/settings.js";
import { FakeCodex, testConfig } from "../helpers/harness.js";
import { dispatchedSupplement, dispatchedTask } from "../../src/ui/src/dispatchText.js";
import { answerLanguage, LOCALE_NAMES } from "../../src/control/locale.js";
import { runInLocale } from "../../src/control/i18n/index.js";
import { LOCALES } from "../../src/ui/src/i18n/index.js";
class PlanningCodex extends FakeCodex {
  plans: string[] = [];
  steers: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    attachments?: { path: string; kind: "image" | "file"; name?: string }[];
  }[] = [];
  steerHook: (() => Promise<void>) | null = null;
  async steerTurn(p: {
    threadId: string;
    expectedTurnId: string;
    text: string;
    attachments?: { path: string; kind: "image" | "file"; name?: string }[];
  }) {
    this.steers.push(p);
    await this.steerHook?.();
  }
  plan: (p: string) => Promise<string | null> = async (p) => {
    const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
    return JSON.stringify({ title: data.message, related: [], dependencies: [], resources: [] });
  };
  planModels: (string | undefined)[] = [];
  async planTask(
    p: string,
    _soul?: string,
    model?: string,
    onTiming?: (timing: Record<string, string | number>) => void,
  ) {
    this.plans.push(p);
    this.planModels.push(model);
    onTiming?.({
      model: model ?? "fake-luna",
      effort: "high",
      connectionMs: 2,
      threadStartMs: 3,
      turnStartMs: 4,
      firstTextMs: 5,
      finishMs: 6,
      classifierMs: 20,
    });
    return this.plan(p);
  }
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const fakeJevAnswers = (questions: Record<string, { criteria: Record<string, string> }>, preferred: string) => {
  const ids = Object.keys(questions.route!.criteria);
  const pick = preferred === "NEW" ? "NEW" : ids.find((id) => id.endsWith(`:${preferred}`))!;
  return Object.fromEntries(
    Object.keys(questions).map((name) => {
      if (name === "route")
        return [
          name,
          {
            choice: pick,
            confidence: 0.9,
            probabilities: Object.fromEntries(ids.map((id) => [id, id === pick ? 0.8 : 0.2 / (ids.length - 1)])),
          },
        ];
      const taskId = name.slice("relevance:".length);
      const related = taskId === preferred ? 0.8 : 0.1;
      return [
        name,
        {
          choice: related >= 0.5 ? "related" : "unrelated",
          confidence: 0.9,
          probabilities: { related, unrelated: 1 - related },
        },
      ];
    }),
  );
};
let db: Db, agent: AgentManager, codex: PlanningCodex, tasks: TaskService;
const submit = (text: string, relatedTaskId?: string) =>
  tasks.submit({ text, clientMessageId: text, relatedTaskId }).task;
describe("executor question protocol", () => {
  it("accepts an explicit blocking question and keeps preceding progress", () => {
    expect(
      executorQuestion('已查记录。\n```ask_user\n{"question":"查哪个城市？","options":["圣何塞","旧金山"]}\n```'),
    ).toEqual({ question: "查哪个城市？", options: ["圣何塞", "旧金山"], form: null, result: "已查记录。" });
  });
  it("recognizes the legacy missing-city request but not an optional follow-up", () => {
    expect(
      executorQuestion("你想看哪个城市的天气？发城市名或邮编就行，我查今天的气温、降雨和出门穿什么。")?.question,
    ).toContain("哪个城市");
    expect(executorQuestion("圣何塞今天 22°C。还想看明天吗？")).toBeNull();
    expect(executorQuestion('```ask_user\n{"question":""}\n```')).toBeNull();
  });
});
beforeEach(async () => {
  db = openDb(":memory:");
  codex = new PlanningCodex();
  const cfg = testConfig("/tmp/pa-main-tasks", 1);
  agent = new AgentManager({ db, cfg, codex, log: new Logger("error", undefined, false) });
  await agent.init();
  tasks = new TaskService(db, cfg, agent, codex);
  tasks.init();
});
afterEach(async () => {
  tasks.close();
  for (const t of codex.startedTurns) codex.completeTurn(t.turnId);
  await tick();
  agent.shutdown();
  db.close();
});
describe("main inbox delegation", () => {
  it("exposes persisted execution start instead of admission time, including after completion", async () => {
    const job = submit("测试执行时间");
    expect(job.startedAt).toBeNull();
    await tick();
    const row = tasks.get(job.id)!;
    db.prepare("UPDATE tasks SET created_at=? WHERE id=?").run(1000, job.id);
    db.prepare("UPDATE turns SET started_at=? WHERE id=?").run(10_000, row.turn_id);
    expect(tasks.view(tasks.get(job.id)!).startedAt).toBe(10_000);
    codex.completeTurn(codex.startedTurns[0]!.turnId);
    await tick();
    const finished = tasks.view(tasks.get(job.id)!);
    expect(finished.status).toBe("completed");
    expect(finished.startedAt).toBe(10_000);
    expect(finished.completedAt).toBeGreaterThan(10_000);
  });
  it("records the dispatcher's own failure reason on the task", async () => {
    codex.plan = async () => {
      throw new Error("任务分配失败：You've hit your usage limit.");
    };
    const job = submit("额度用完");
    await tick();
    expect(tasks.get(job.id)).toMatchObject({
      status: "planning_failed",
      error: "任务分配失败：You've hit your usage limit.",
    });
  });
  it("fails planning at once when the dispatcher times out, instead of re-asking it as a format error", async () => {
    codex.plan = async () => {
      throw new DispatchTimeoutError(90);
    };
    const job = submit("慢");
    await tick();
    expect(tasks.get(job.id)).toMatchObject({ status: "planning_failed" });
    expect(tasks.get(job.id)?.error).toContain("Dispatch timed out");
    expect(tasks.get(job.id)?.error).not.toContain("JSON");
    expect(codex.plans).toHaveLength(1);
  });
  it("freezes browser dependency from the dispatched resource plan", async () => {
    const chat = submit("hi");
    await tick();
    const first = tasks.get(chat.id)!;
    expect(db.prepare("SELECT browser_required FROM turns WHERE id=?").get(first.turn_id)?.browser_required).toBe(0);
    const prompt = codex.startedTurns[0]!.text;
    expect(prompt).not.toContain("没有 browser 不操作");
    expect(prompt).toContain("Use files, the browser and other tools as the task needs");
    expect(prompt).not.toContain("本次文件与共享环境资源范围");
    // The person's time, not the sandbox's UTC clock.
    expect(prompt).toContain("the sandbox system clock is UTC");
    expect(prompt).toMatch(/The user's current time: \d{4}-\d{2}-\d{2} [A-Z][a-z]{2} \d{2}:\d{2} \(/);
    codex.plan = async () => JSON.stringify({ title: "网页", related: [], dependencies: [], resources: ["browser"] });
    const web = submit("打开网页");
    await tick();
    expect(
      db.prepare("SELECT browser_required FROM turns WHERE id=?").get(tasks.get(web.id)!.turn_id)?.browser_required,
    ).toBe(1);
  });
  it("starts execution even when an old dispatcher answer tries to ask first", async () => {
    codex.plan = async () =>
      JSON.stringify({
        title: "航班查询",
        related: [],
        dependencies: [],
        resources: ["browser"],
        clarification: "从哪里出发、去哪儿，哪天出行？",
        options: ["巴黎到罗马"],
      });
    const parent = submit("查机票");
    await tick();
    expect(tasks.get(parent.id)?.status).toBe("running");
    expect(tasks.list().tasks[0]).toMatchObject({ clarification: null, options: null });
    expect(codex.startedTurns).toHaveLength(1);
    expect(codex.startedTurns[0]?.text).toContain("查机票");
    const { dispatchLog } = await import("../../src/control/tasks/recall.js");
    const [entry] = dispatchLog(db, "owner_1", parent.id);
    expect(entry?.steps.find((s) => s.kind === "timing")).toMatchObject({
      timing: { model: "fake-luna", effort: "high", firstTextMs: 5, finishMs: 6 },
    });
    expect(entry?.steps.find((s) => s.kind === "plan")).toMatchObject({ plan: { clarification: null } });
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "请告诉我出发地、目的地和日期？" });
    await tick();
    expect(tasks.get(parent.id)).toMatchObject({ status: "needs_input", result: null });
    expect(tasks.view(tasks.get(parent.id)!).clarification).toBe("请告诉我出发地、目的地和日期？");
    const reply = submit("巴黎到罗马，10月12日", parent.id);
    await tick();
    expect(tasks.get(reply.id)?.execution_conversation_id).toBe(tasks.get(parent.id)?.conversation_id);
    expect(tasks.get(reply.id)?.merged_into).toBeNull();
    expect(tasks.get(parent.id)?.status).toBe("completed");
    expect(codex.startedTurns.at(-1)?.text).toContain("巴黎到罗马，10月12日");
  });
  it("routes an unreferenced reply to a completed executor question", async () => {
    let firstId = "";
    codex.plan = async (p) => {
      const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      return JSON.stringify({
        title: "机票",
        related: firstId ? [firstId] : [],
        dependencies: [],
        resources: [],
        resume: data.message === "罗马，11月12日" ? firstId : null,
      });
    };
    const first = submit("从巴黎查机票");
    firstId = first.id;
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "请告诉我目的地和日期？" });
    await tick();
    expect(tasks.get(first.id)?.status).toBe("needs_input");
    const answer = submit("罗马，11月12日");
    await tick();
    expect(tasks.get(answer.id)?.execution_conversation_id).toBe(tasks.get(first.id)?.conversation_id);
    expect(tasks.get(answer.id)?.merged_into).toBeNull();
    expect(tasks.get(first.id)?.status).toBe("completed");
    // In the language of the reply the person wrote (Chinese), not the console's (English here).
    expect(tasks.get(first.id)?.result).toContain("已收到补充，结果请看后续任务。");
    expect((JSON.parse(tasks.get(first.id)!.plan_json!) as { answeredBy?: string }).answeredBy).toBe(answer.id);
    expect(codex.startedTurns.at(-1)?.text).toContain("罗马，11月12日");
    expect(codex.startedTurns.at(-1)?.text).toContain("请告诉我目的地和日期？");
  });
  it("holds a structured executor question and resumes its thread after a selected answer", async () => {
    const first = submit("查天气");
    await tick();
    expect(codex.startedTurns[0]?.text).toContain("```ask_user");
    await codex.runTurn(codex.startedTurns[0]!.turnId, {
      text: '已查到天气源。\n```ask_user\n{"question":"查哪个城市？","options":["圣何塞","旧金山"]}\n```',
    });
    await tick();
    const pending = tasks.view(tasks.get(first.id)!);
    // What it wrote before the question reaches the waiting card along with the question.
    expect(pending).toMatchObject({
      status: "needs_input",
      result: "已查到天气源。",
      clarification: "查哪个城市？",
      options: ["圣何塞", "旧金山"],
    });
    expect(tasks.list().tasks.some((t) => t.id === first.id && t.status === "needs_input")).toBe(true);
    const second = submit("圣何塞", first.id);
    await tick();
    expect(tasks.get(first.id)?.status).toBe("completed");
    expect(tasks.get(second.id)?.status).toBe("running");
    expect(tasks.get(second.id)?.merged_into).toBeNull();
    expect(codex.startedTurns.at(-1)?.threadId).toBe(codex.startedTurns[0]?.threadId);
    expect(codex.startedTurns.at(-1)?.text).toContain('that task last asked the user: "查哪个城市？"');
    await codex.runTurn(codex.startedTurns.at(-1)!.turnId, { text: "圣何塞今天 22°C。" });
    await tick();
    expect(tasks.get(second.id)?.result).toBe("圣何塞今天 22°C。");
    expect(tasks.view(tasks.get(first.id)!).clarification).toBeNull();
  });
  it("holds a question with fields as a form, and its answers resume the thread as one reply", async () => {
    const first = submit("帮我订周末的餐厅");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, {
      text: '找到三家。\n```ask_user\n{"question":"请补充订位信息","fields":[{"name":"date","label":"日期","type":"date","required":true},{"name":"people","label":"人数","type":"number"}],"submit":"去订"}\n```',
    });
    await tick();
    const pending = tasks.view(tasks.get(first.id)!);
    expect(pending).toMatchObject({
      status: "needs_input",
      result: "找到三家。",
      clarification: "请补充订位信息",
      options: null,
    });
    expect(pending.form).toMatchObject({
      submit: "去订",
      fields: [
        { label: "日期", type: "date", required: true },
        { label: "人数", type: "number" },
      ],
    });
    submit("日期：2026-10-11\n人数：4", first.id);
    await tick();
    expect(tasks.get(first.id)?.status).toBe("completed");
    expect(codex.startedTurns.at(-1)?.threadId).toBe(codex.startedTurns[0]?.threadId);
    expect(codex.startedTurns.at(-1)?.text).toContain("日期：2026-10-11");
    expect(tasks.view(tasks.get(first.id)!).form).toBeNull();
  });
  it("can stop an executor task awaiting a user answer without interrupting its finished turn", async () => {
    const first = submit("查天气");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: '```ask_user\n{"question":"查哪个城市？"}\n```' });
    await tick();
    await tasks.stop(first.id);
    expect(tasks.get(first.id)?.status).toBe("interrupted");
  });
  it("keeps simultaneous incomplete requests independent while executors decide whether to ask", async () => {
    codex.plan = async (p) => {
      const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      return JSON.stringify({
        title: data.message.slice(0, 20),
        related: [],
        dependencies: [],
        resources: [],
        clarification: "请提供任务的目标？",
      });
    };
    const first = submit("第一个任务"),
      second = submit("第二个任务");
    await tick();
    expect(tasks.get(first.id)?.status).toBe("running");
    expect(tasks.get(second.id)?.status).toBe("running");
    expect(codex.startedTurns).toHaveLength(2);
    expect(codex.startedTurns[0]?.text).toContain("第一个任务");
    expect(codex.startedTurns[1]?.text).toContain("第二个任务");
  });
  it("accepts four messages immediately, runs three isolated child threads, reports out of order without cross-talk", async () => {
    const jobs = ["a", "b", "c", "d"].map((t) => submit(t));
    expect(tasks.list().tasks).toHaveLength(4);
    await tick();
    await tick();
    expect(codex.startedTurns).toHaveLength(3);
    expect(new Set(codex.startedTurns.map((t) => t.threadId)).size).toBe(3);
    expect(tasks.get(jobs[3]!.id)?.status).toBe("waiting");
    await codex.runTurn(codex.startedTurns[1]!.turnId, { text: "B only" });
    await tick();
    expect(codex.startedTurns).toHaveLength(4);
    expect(tasks.get(jobs[1]!.id)?.result).toBe("B only");
    expect(tasks.get(jobs[0]!.id)?.result).toBeNull();
    expect(agent.listConversations(true)).toHaveLength(0);
  });
  it("waits for related output, gives it to the successor, and does not block an unrelated task", async () => {
    const first = submit("create document");
    await tick();
    codex.plan = async (p) => {
      const { message } = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      return JSON.stringify({
        title: message,
        related: message === "revise document" ? [first.id] : [],
        dependencies: message === "revise document" ? [first.id] : [],
        resources: [],
      });
    };
    const next = submit("revise document");
    const independent = submit("calculate");
    await tick();
    expect(tasks.get(next.id)?.status).toBe("waiting");
    expect(tasks.get(independent.id)?.status).toBe("running");
    await codex.runTurn(codex.startedTurns[0]!.turnId, {
      text: "[result](/home/gem/workspace/tasks/demo/report.docx)",
    });
    await tick();
    expect(tasks.get(next.id)?.status).toBe("running");
    expect(codex.startedTurns.at(-1)!.text).toContain("report.docx");
  });
  it("lets scheduled runs take at most one of the recent slots the dispatcher sees", async () => {
    const finish = async (text: string) => {
      const t = submit(text);
      await tick();
      await codex.runTurn(codex.startedTurns.at(-1)!.turnId, { text: `${text} 完成` });
      await tick();
      return t;
    };
    const mine = [await finish("比较两款婴儿车"), await finish("查明天天气"), await finish("订周六餐厅")];
    const runs = [await finish("推送一"), await finish("推送二"), await finish("推送三")];
    for (const r of runs) db.prepare("UPDATE tasks SET schedule_id='sched_feed' WHERE id=?").run(r.id);
    submit("新的问题");
    await tick();
    const seen = JSON.parse(
      codex.plans
        .at(-1)!
        .split("\n")
        .findLast((l) => l.startsWith("{"))!,
    ).previous.map((t: { id: string }) => t.id);
    for (const t of mine) expect(seen).toContain(t.id);
    // Only the newest run; the others no longer crowd out the person's own work.
    expect(seen).toContain(runs[2]!.id);
    expect(seen.filter((id: string) => runs.some((r) => r.id === id))).toHaveLength(1);
  });
  it("honors an explicit active target even when the model redirects or invents task IDs", async () => {
    const first = submit("first"),
      other = submit("other");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "correction",
        appendTo: other.id,
        related: ["invented"],
        dependencies: ["invented"],
        resources: [],
      });
    const extra = submit("correct the first", first.id);
    await tick();
    expect(tasks.get(extra.id)?.merged_into).toBe(first.id);
    expect(tasks.get(extra.id)?.status).toBe("merged");
    expect(codex.steers).toHaveLength(1);
    expect(codex.steers[0]!.threadId).toBe(codex.startedTurns[0]!.threadId);
    // The quoted task decides the route: the dispatcher is not asked about this message.
    expect(codex.plans).toHaveLength(2);
    expect(JSON.parse(tasks.get(extra.id)!.plan_json!).dependencies).toEqual([]);
    // The supplement does not take over the task's title.
    expect(tasks.view(tasks.get(extra.id)!).relatedTaskTitle).toBe("first");
  });
  it("continues a finished reference without being hijacked by an unrelated running task", async () => {
    const done = submit("done");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Selected original result" });
    await tick();
    const other = submit("other");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "update",
        appendTo: other.id,
        related: [other.id],
        dependencies: [other.id],
        resources: [],
      });
    const update = submit("update the result", done.id);
    await tick();
    expect(tasks.get(update.id)?.merged_into).toBeNull();
    expect(tasks.get(update.id)?.status).toBe("running");
    expect(codex.steers).toHaveLength(0);
    // The resumed thread already holds the original exchange: it is named, not repeated.
    expect(codex.startedTurns.at(-1)!.text).not.toContain("Selected original result");
    expect(codex.startedTurns.at(-1)!.text).toContain(
      `The details of related tasks ${done.id} are earlier in this session`,
    );
    expect(JSON.parse(tasks.get(update.id)!.plan_json!).related).toEqual([done.id]);
    expect(codex.resumedThreads).toEqual([codex.startedTurns[0]!.threadId]);
    expect(codex.startedTurns.at(-1)!.threadId).toBe(codex.startedTurns[0]!.threadId);
    expect(tasks.view(tasks.get(update.id)!).conversationId).toBe(done.conversationId);
    expect(codex.startedThreads).toHaveLength(2); // original + unrelated, no new thread for resume
    await codex.runTurn(codex.startedTurns.at(-1)!.turnId, { text: "Updated result" });
    await tick();
    expect(tasks.get(done.id)?.result).toBe("Selected original result");
    expect(tasks.get(update.id)?.result).toBe("Updated result");
  });
  it("continues on a new thread, with the earlier exchange, when the old thread has nothing on disk to resume", async () => {
    const done = submit("done");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Selected original result" });
    await tick();
    // Codex keeps no rollout for a thread whose first turn never ran; resuming it fails every time.
    codex.resumeThread = async (threadId: string) => {
      throw new Error(`thread/resume: no rollout found for thread id ${threadId}`);
    };
    const update = submit("update the result", done.id);
    await tick();
    expect(tasks.get(update.id)?.status).toBe("running");
    expect(codex.startedThreads).toHaveLength(2);
    expect(codex.startedTurns.at(-1)!.threadId).toBe(codex.startedThreads[1]!.threadId);
    expect(codex.startedTurns.at(-1)!.text).toContain("Selected original result");
  });
  it("references to an old result steer its active resumed turn, preserving the original report", async () => {
    const original = submit("original");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Original report" });
    await tick();
    const continuation = submit("continue", original.id);
    await tick();
    const supplement = submit("correct the continuation", original.id);
    await tick();
    expect(tasks.get(supplement.id)?.merged_into).toBe(continuation.id);
    expect(tasks.get(supplement.id)?.status).toBe("merged");
    expect(codex.steers.at(-1)!.threadId).toBe(codex.startedTurns[0]!.threadId);
    expect(codex.steers.at(-1)!.expectedTurnId).toBe(codex.startedTurns[1]!.turnId);
    expect(codex.startedThreads).toHaveLength(1);
    expect(codex.startedTurns).toHaveLength(2);
    expect(tasks.get(original.id)?.status).toBe("completed");
    expect(tasks.get(original.id)?.result).toBe("Original report");
    await tasks.stop(continuation.id);
    await tick();
    expect(tasks.get(original.id)?.status).toBe("completed");
  });
  it("serializes simultaneous manual references onto one resumed turn", async () => {
    const original = submit("original");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Original" });
    await tick();
    const first = submit("followup one", original.id),
      second = submit("followup two", original.id);
    await tick();
    await tick();
    expect(tasks.get(first.id)?.status).toBe("running");
    expect(tasks.get(second.id)?.status).toBe("merged");
    expect(tasks.get(second.id)?.merged_into).toBe(first.id);
    expect(codex.startedTurns).toHaveLength(2);
    expect(codex.startedThreads).toHaveLength(1);
    expect(tasks.get(first.id)?.turn_id).not.toBe(tasks.get(original.id)?.turn_id);
  });
  it("resumes the same thread for subsequent references and after TaskService reinitialization", async () => {
    const original = submit("original");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Original" });
    await tick();
    const second = submit("second", original.id);
    await tick();
    await codex.runTurn(codex.startedTurns[1]!.turnId, { text: "Second" });
    await tick();
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex);
    tasks.init();
    const third = submit("third", second.id);
    await tick();
    expect(codex.resumedThreads).toEqual([codex.startedTurns[0]!.threadId, codex.startedTurns[0]!.threadId]);
    expect(codex.startedThreads).toHaveLength(1);
    expect(tasks.view(tasks.get(third.id)!).conversationId).toBe(original.conversationId);
    const plan = JSON.parse(tasks.get(third.id)!.plan_json!);
    expect(plan.ownedResources).toBeUndefined();
    // The thread already holds the executor rules: they are named by version, not repeated.
    expect(codex.startedTurns.at(-1)!.text).not.toContain("Use files, the browser and other tools as the task needs");
    expect(codex.startedTurns.at(-1)!.text).toMatch(
      /The execution rules \(version [0-9a-f]{8}\) were given earlier in this session/,
    );
    expect(codex.startedTurns.at(-1)!.text).toContain(`/tasks/${third.id}/`);
    expect(tasks.get(second.id)?.result).toBe("Second");
    expect(tasks.get(original.id)?.result).toBe("Original");
  });
  it("resumes a quoted finished task without asking the dispatcher, reusing its title", async () => {
    const first = submit("first");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Fresh final result" });
    await tick();
    const asked = codex.plans.length;
    const update = submit("new detail", first.id);
    await tick();
    await tick();
    expect(codex.plans).toHaveLength(asked);
    expect(tasks.get(update.id)?.status).toBe("running");
    expect(tasks.get(update.id)?.merged_into).toBeNull();
    expect(codex.steers).toHaveLength(0);
    expect(tasks.get(update.id)?.title).toBe(tasks.get(first.id)?.title);
    expect(JSON.parse(tasks.get(update.id)!.plan_json!)).toMatchObject({
      decision: { kind: "resume", taskId: first.id },
      related: [first.id],
    });
    expect(codex.startedTurns.at(-1)!.threadId).toBe(codex.startedTurns[0]!.threadId);
    expect(codex.startedTurns.at(-1)!.text).toContain("new detail");
    expect(codex.startedTurns.at(-1)!.text).toContain(
      `The details of related tasks ${first.id} are earlier in this session`,
    );
  });
  it("gives the executor rules to a thread once per version, and in full again after a change or compaction", async () => {
    const RULE = "Use files, the browser and other tools as the task needs";
    let latest = "";
    const run = async (text: string) => {
      const t = submit(text, latest || undefined);
      await tick();
      const sent = codex.startedTurns.at(-1)!;
      await codex.runTurn(sent.turnId, { text: `${text} 完成` });
      await tick();
      latest = t.id;
      return { task: tasks.get(t.id)!, sent };
    };
    const first = await run("first");
    expect(first.sent.text).toContain(RULE);
    const version = first.sent.text.match(/Execution rules \(version ([0-9a-f]{8});/)?.[1];
    expect(version).toBeTruthy();
    expect(JSON.parse(first.task.plan_json!).rulesVersion).toBe(version);
    // Resumed on the same thread: named by version only.
    const second = await run("second");
    expect(second.sent.threadId).toBe(first.sent.threadId);
    expect(second.sent.text).not.toContain(RULE);
    expect(second.sent.text).toContain(`The execution rules (version ${version}) were given earlier in this session`);
    expect(JSON.parse(second.task.plan_json!).rulesVersion).toBeUndefined();
    // The thread holds an older version of the rules: given in full again.
    db.prepare("UPDATE tasks SET plan_json=json_set(plan_json,'$.rulesVersion','00000000') WHERE id=?").run(
      first.task.id,
    );
    const third = await run("third");
    expect(third.sent.text).toContain(RULE);
    // After the thread compacted, the rules may be gone: given in full again.
    db.prepare("INSERT INTO events(conversation_id,turn_id,type,payload,created_at) VALUES(?,?,?,?,?)").run(
      third.task.execution_conversation_id,
      third.task.turn_id,
      "item/completed",
      JSON.stringify({ item: { type: "contextCompaction", id: "c1" } }),
      Date.now(),
    );
    const fourth = await run("fourth");
    expect(fourth.sent.threadId).toBe(first.sent.threadId);
    expect(fourth.sent.text).toContain(RULE);
    expect((await run("fifth")).sent.text).not.toContain(RULE);
  });
  it("names related tasks a resumed thread already holds, and gives them in full again once that is no longer so", async () => {
    writeAgentSettings(db, { model: "gpt-6-sol", effort: null });
    const done = submit("done");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "Original result" });
    await tick();
    const other = submit("other");
    await tick();
    await codex.runTurn(codex.startedTurns.at(-1)!.turnId, { text: "Other result" });
    await tick();
    // Each follow-up resumes the latest task of the chain (all dispatch sees of it), keeping the chain and the other task as background.
    let latest = done.id;
    codex.plan = async () =>
      JSON.stringify({
        title: "follow-up",
        decision: { kind: "resume", taskId: latest },
        related: [latest, other.id],
        dependencies: [],
        resources: [],
      });
    const followUp = async (text: string) => {
      const t = submit(text);
      await tick();
      const sent = codex.startedTurns.at(-1)!;
      await codex.runTurn(sent.turnId, { text: `${text} 完成` });
      await tick();
      latest = t.id;
      return { task: tasks.get(t.id)!, sent };
    };
    // The other task ran in another thread: given in full; the original ran in this one: named.
    const first = await followUp("first follow-up");
    expect(first.sent.threadId).toBe(codex.startedTurns[0]!.threadId);
    expect(first.sent.text).toContain("Other result");
    expect(first.sent.text).not.toContain("Original result");
    // Given once in this thread and unchanged: named, not repeated.
    const second = await followUp("second follow-up");
    expect(second.sent.text).not.toContain("Other result");
    expect(
      second.sent.text.match(/The details of related tasks (.+?) are earlier in this session/)?.[1].split(", "),
    ).toEqual(expect.arrayContaining([done.id, other.id]));
    // A changed result is given again.
    db.prepare("UPDATE tasks SET result=? WHERE id=?").run("Other result, revised", other.id);
    const third = await followUp("third follow-up");
    expect(third.sent.text).toContain("Other result, revised");
    // After the thread compacted, its earlier messages may be gone: everything is given in full.
    db.prepare("INSERT INTO events(conversation_id,turn_id,type,payload,created_at) VALUES(?,?,?,?,?)").run(
      third.task.execution_conversation_id,
      third.task.turn_id,
      "item/completed",
      JSON.stringify({ item: { type: "contextCompaction", id: "c1" } }),
      Date.now(),
    );
    const fourth = await followUp("fourth follow-up");
    expect(fourth.sent.text).toContain("Original result");
    expect(fourth.sent.text).toContain("Other result, revised");
    expect(fourth.sent.text).not.toContain("are earlier in this session (given before");
    // A follow-up on another model starts a fresh thread carrying only requests and answers: everything in full.
    writeAgentSettings(db, { model: "gpt-5.5", effort: null });
    const fifth = await followUp("fifth follow-up");
    expect(fifth.sent.threadId).not.toBe(codex.startedTurns[0]!.threadId);
    expect(fifth.sent.text).toContain("Original result");
    expect(fifth.sent.text).toContain("Other result, revised");
    expect(fifth.sent.text).not.toContain("are earlier in this session (given before");
  });
  it("waits for a referenced task to stop, then proceeds even when it was interrupted", async () => {
    const first = submit("first");
    await tick();
    db.prepare("UPDATE tasks SET status='stopping' WHERE id=?").run(first.id);
    const update = submit("continue after stop", first.id);
    await tick();
    expect(tasks.get(update.id)?.status).toBe("waiting");
    expect(tasks.view(tasks.get(update.id)!).waitReason?.label).toBe("Waiting for the original task to stop");
    codex.completeTurn(codex.startedTurns[0]!.turnId, "interrupted");
    await tick();
    expect(tasks.get(update.id)?.status).toBe("running");
  });
  it("runs browser tasks in parallel, each on its own tabs, alongside file-only work", async () => {
    codex.plan = async (p) =>
      JSON.stringify({
        title: "task",
        related: [],
        dependencies: [],
        resources: p.includes('"message":"browser') ? ["browser"] : [],
      });
    const a = submit("browser one"),
      b = submit("browser two"),
      c = submit("new doc");
    await tick();
    expect(tasks.get(a.id)?.status).toBe("running");
    expect(tasks.get(b.id)?.status).toBe("running");
    expect(tasks.get(c.id)?.status).toBe("running");
    expect(codex.startedTurns).toHaveLength(3);
  });
  it("runs unrelated directory writes and new documents together, queues overlapping writes with a reason", async () => {
    const root = "/home/gem/workspace";
    codex.plan = async (p) => {
      const { message } = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      return JSON.stringify({
        title: message,
        related: [],
        dependencies: [],
        resources:
          message === "document" ? [] : [`write:${root}/projects/${message === "overlap" ? "a/src" : message}`],
      });
    };
    const a = submit("a");
    await tick();
    const overlap = submit("overlap"),
      b = submit("b"),
      doc = submit("document");
    await tick();
    await tick();
    expect(tasks.get(a.id)?.status).toBe("running");
    expect(tasks.get(b.id)?.status).toBe("running");
    expect(tasks.get(doc.id)?.status).toBe("running");
    const waiting = tasks.view(tasks.get(overlap.id)!);
    expect(waiting.status).toBe("waiting");
    expect(waiting.waitReason?.label).toBe("Waiting on files");
    expect(waiting.waitReason?.message).toContain('"a"');
    expect(runInLocale("zh-CN", () => tasks.view(tasks.get(overlap.id)!).waitReason)).toEqual({
      label: "等待文件操作",
      message: "“a”正在使用同一文件范围或共享环境，结束后自动继续。",
    });
    codex.completeTurn(codex.startedTurns[0]!.turnId);
    await tick();
    expect(tasks.get(overlap.id)?.status).toBe("running");
    expect(tasks.view(tasks.get(overlap.id)!).waitReason).toBeNull();
  });
  it("protects implicit task directories from path claims over them", async () => {
    const doc = submit("document");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "delete tasks",
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/tasks"],
      });
    const deletion = submit("delete task directories");
    await tick();
    expect(tasks.get(deletion.id)?.status).toBe("waiting");
    codex.completeTurn(codex.startedTurns[0]!.turnId);
    await tick();
    expect(tasks.get(doc.id)?.status).toBe("completed");
    expect(tasks.get(deletion.id)?.status).toBe("running");
  });
  it("runs a shared-environment task beside tasks that declared nothing; it waits only for declared scopes", async () => {
    const plan = (title: string, ...resources: string[]) => {
      codex.plan = async () => JSON.stringify({ title, related: [], dependencies: [], resources });
    };
    plan("research", "browser");
    const research = submit("browse reviews");
    await tick();
    plan("install", "workspace");
    const install = submit("global install");
    await tick();
    plan("chat");
    const chat = submit("quick question");
    await tick();
    for (const t of [research, install, chat]) expect(tasks.get(t.id)?.status).toBe("running");
    // Leave a free slot, so what follows waits for claims and not for a place.
    codex.completeTurn(codex.startedTurns[2]!.turnId);
    await tick();
    expect(tasks.get(chat.id)?.status).toBe("completed");
    plan("edit", "write:/home/gem/workspace/projects/a");
    const edit = submit("edit project");
    await tick();
    plan("second install", "workspace");
    const second = submit("another global install");
    await tick();
    for (const t of [edit, second]) {
      const waiting = tasks.view(tasks.get(t.id)!);
      expect(waiting.status).toBe("waiting");
      expect(waiting.waitReason?.label).toBe("Waiting on files");
      expect(waiting.waitReason?.message).toContain('"install"');
    }
    codex.completeTurn(codex.startedTurns[1]!.turnId);
    await tick();
    expect(tasks.get(install.id)?.status).toBe("completed");
    expect(tasks.get(edit.id)?.status).toBe("running");
    const still = tasks.view(tasks.get(second.id)!);
    expect(still.status).toBe("waiting");
    expect(still.waitReason?.message).toContain('"edit"');
  });
  it("waits for a scoped resource upgrade without reserving it or blocking independent work", async () => {
    codex.plan = async () =>
      JSON.stringify({
        title: "writer",
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/projects/a"],
      });
    submit("writer");
    await tick();
    codex.plan = async () => JSON.stringify({ title: "doc", related: [], dependencies: [], resources: [] });
    const doc = submit("doc");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "extra",
        appendTo: doc.id,
        related: [],
        dependencies: [],
        resources: ["read:/home/gem/workspace/projects/a/report.md"],
      });
    const extra = submit("extra");
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merging");
    expect(codex.steers).toHaveLength(0);
    expect(tasks.view(tasks.get(extra.id)!).waitReason?.label).toBe("Waiting on files");
    codex.completeTurn(codex.startedTurns[0]!.turnId);
    await tick();
    expect(codex.steers).toHaveLength(1);
    expect(tasks.get(extra.id)?.status).toBe("merged");
  });
  it("archives a task whose result was never confirmed, and nothing else", async () => {
    const job = submit("archive me");
    await tick();
    expect(() => tasks.archive(job.id)).toThrow("Only a task whose result needs checking can be archived");
    db.prepare("UPDATE tasks SET status='unknown',error='连接中断，结果待核对' WHERE id=?").run(job.id);
    tasks.archive(job.id);
    expect(tasks.get(job.id)).toMatchObject({
      status: "interrupted",
      error: "连接中断，结果待核对\nThe result was never checked; you archived it.",
    });
    expect(tasks.get(job.id)!.completed_at).toBeGreaterThan(0);
    expect(() => tasks.archive(job.id)).toThrow("Only a task whose result needs checking");
    expect(() => tasks.archive("task_missing")).toThrow("Task not found");
  });
  it("stops only the selected child and accepts further work", async () => {
    const a = submit("a"),
      b = submit("b");
    await tick();
    await tasks.stop(a.id);
    expect(codex.interrupted).toHaveLength(1);
    expect(codex.interrupted[0]?.threadId).toBe(codex.startedTurns[0]?.threadId);
    expect(tasks.get(b.id)?.status).toBe("running");
    submit("c");
    await tick();
    expect(codex.startedTurns).toHaveLength(3);
  });
  it("cancels planning without ever starting its late plan", async () => {
    let resolve!: (s: string) => void;
    codex.plan = () =>
      new Promise((r) => {
        resolve = r;
      });
    const a = submit("a");
    await tick();
    await tasks.stop(a.id);
    resolve(JSON.stringify({ title: "a", related: [], dependencies: [], resources: [] }));
    await tick();
    expect(codex.startedTurns).toHaveLength(0);
    expect(tasks.get(a.id)?.status).toBe("interrupted");
  });
  it("deduplicates retries, rejects conflicting payloads, and freezes settings during planning", async () => {
    let resolve!: (s: string) => void;
    codex.plan = () =>
      new Promise((r) => {
        resolve = r;
      });
    writeAgentSettings(db, { model: "gpt-6-sol", effort: null });
    const a = submit("a");
    await tick();
    expect(tasks.submit({ text: "a", clientMessageId: "a" }).duplicate).toBe(true);
    expect(() => tasks.submit({ text: "different", clientMessageId: "a" })).toThrow();
    writeAgentSettings(db, { model: "other-model", effort: "high" });
    resolve(JSON.stringify({ title: "a", related: [], dependencies: [], resources: [] }));
    await tick();
    expect(codex.startedTurns[0]).toMatchObject({ model: "gpt-6-sol", effort: null });
    expect(tasks.get(a.id)?.revision).toBeGreaterThan(0);
  });
  it("surfaces invalid planning after one corrected retry, and supports a safe manual retry", async () => {
    codex.plan = async () => '{"related":[],"dependencies":[]}';
    const a = submit("a");
    await tick();
    expect(tasks.get(a.id)?.status).toBe("planning_failed");
    expect(tasks.get(a.id)?.error).toBe(
      "Assigning the task failed for now; nothing has run yet. Retry the assignment. (The dispatcher's answer was unusable: title is missing)",
    );
    expect(codex.plans).toHaveLength(2);
    expect(codex.plans[1]).toContain("Your previous answer could not be used: title is missing");
    expect(codex.startedTurns).toHaveLength(0);
    expect(db.prepare("SELECT failed, fail_reason, rounds FROM recall_events").get()).toMatchObject({
      failed: 1,
      fail_reason: "title is missing",
      rounds: 2,
    });
    codex.plan = async () => '{"title":"ok","related":[],"dependencies":[],"resources":[]}';
    tasks.retryPlanning(a.id);
    await tick();
    expect(codex.startedTurns).toHaveLength(1);
    expect(() => tasks.retryPlanning(a.id)).toThrow();
  });
  it("does not treat a failed dependency as a successful result", async () => {
    const a = submit("a");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "dependent", related: [a.id], dependencies: [a.id], resources: [] });
    const b = submit("b");
    await tick();
    codex.completeTurn(codex.startedTurns[0]!.turnId, "failed");
    await tick();
    expect(tasks.get(b.id)?.status).toBe("blocked");
    expect(codex.startedTurns).toHaveLength(1);
    const repair = submit("repair with new information", b.id);
    await tick();
    expect(tasks.get(repair.id)?.status).toBe("running");
  });
  it("carries a task cut off by restarts on in its own session, checking first, at most twice", async () => {
    const a = submit("a");
    await tick();
    const restart = async () => {
      tasks.close();
      agent.shutdown();
      const cfg = testConfig("/tmp/pa-main-tasks", 1);
      codex = new PlanningCodex();
      agent = new AgentManager({ db, cfg, codex, log: new Logger("error", undefined, false) });
      await agent.init();
      tasks = new TaskService(db, cfg, agent, codex);
      tasks.init();
      await tick();
      await tick();
    };
    const first = tasks.get(a.id)!.turn_id;
    await restart();
    expect(tasks.get(a.id)?.status).toBe("running");
    expect(tasks.get(a.id)?.turn_id).not.toBe(first);
    expect(codex.startedTurns).toHaveLength(1);
    expect(codex.startedTurns[0]!.text).toContain("do not do any of it again");
    await restart();
    expect(tasks.get(a.id)?.status).toBe("running");
    await restart();
    expect(tasks.get(a.id)?.status).toBe("unknown");
    expect(tasks.list().tasks[0]?.error).toContain("unknown");
    expect(codex.startedTurns).toHaveLength(0);
  });
  it("never carries on a task the person stopped, when the restart cuts its turn off before the stop lands", async () => {
    const a = submit("a");
    await tick();
    await tasks.stop(a.id);
    expect(tasks.get(a.id)?.status).toBe("stopping");
    tasks.close();
    agent.shutdown();
    const cfg = testConfig("/tmp/pa-main-tasks", 1);
    codex = new PlanningCodex();
    agent = new AgentManager({ db, cfg, codex, log: new Logger("error", undefined, false) });
    await agent.init();
    tasks = new TaskService(db, cfg, agent, codex);
    tasks.init();
    await tick();
    await tick();
    expect(tasks.get(a.id)?.status).toBe("unknown");
    expect(codex.startedTurns).toHaveLength(0);
  });
  it("keeps executor commentary folded until an actual terminal result", async () => {
    const a = submit("a");
    await tick();
    const t = codex.startedTurns[0]!;
    codex.emitNotification("item/completed", {
      threadId: t.threadId,
      turnId: t.turnId,
      item: { id: "comment", type: "agentMessage", phase: "commentary", text: "working privately" },
    });
    expect(tasks.list().tasks[0]?.result).toBeNull();
    await codex.runTurn(t.turnId, { text: "final report" });
    await tick();
    expect(tasks.get(a.id)?.result).toBe("final report");
  });
  it("ends every prompt whose output people see with the language line: the message's own, the console's as fallback", async () => {
    // A message in another language than the console's is answered in its own.
    expect(answerLanguage("zh-CN", true)).toContain("in the language the user's own message is written in");
    expect(answerLanguage("zh-CN", true)).toContain("use Simplified Chinese (简体中文)");
    expect(answerLanguage("zh-CN")).toContain("in Simplified Chinese (简体中文), whatever language");
    // No choice yet: English as the fallback.
    const first = submit("规划带娃三天行程");
    await tick();
    expect(codex.plans[0]!.split("\n").at(-1)).toBe(answerLanguage("en", true));
    expect(codex.startedTurns[0]!.text.endsWith(`\n\n${answerLanguage("en", true)}`)).toBe(true);
    // The person's words still show on their own on the execution page.
    expect(dispatchedTask(codex.startedTurns[0]!.text)).toBe("规划带娃三天行程");
    // A message sent from a Chinese console makes Chinese the account's language, for the dispatcher and the supplement alike.
    codex.plan = async () =>
      JSON.stringify({
        title: "extra",
        decision: { kind: "steer", taskId: first.id },
        related: [first.id],
        dependencies: [],
        resources: [],
      });
    tasks.submit({ text: "make it four days", clientMessageId: "zh-1", locale: "zh-CN" });
    await tick();
    await tick();
    expect(tasks.locale()).toBe("zh-CN");
    expect(codex.plans.at(-1)!.split("\n").at(-1)).toBe(answerLanguage("zh-CN", true));
    expect(codex.steers[0]!.text.endsWith(`\n\n${answerLanguage("zh-CN", true)}`)).toBe(true);
    expect(dispatchedSupplement(codex.steers[0]!.text)).toBe("make it four days");
    // Anything but a console language changes nothing; the settings switch does.
    tasks.submit({ text: "x", clientMessageId: "fr", locale: "fr" });
    expect(tasks.locale()).toBe("zh-CN");
    tasks.setLocale("es");
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "done" });
    await tick();
    codex.plan = async () => JSON.stringify({ title: "新的", related: [], dependencies: [], resources: [] });
    submit("另一件事");
    await tick();
    await tick();
    expect(codex.startedTurns.at(-1)!.text.endsWith(answerLanguage("es", true))).toBe(true);
  });
  it("knows the console's languages", () => {
    expect(Object.keys(LOCALE_NAMES).sort()).toEqual(Object.keys(LOCALES).sort());
  });
  it("dispatches a message whose task the execution page can show on its own", async () => {
    submit("规划带娃三天行程\n\n孩子 2 岁");
    await tick();
    const brief = codex.startedTurns[0]!.text;
    expect(dispatchedTask(brief)).toBe("规划带娃三天行程\n\n孩子 2 岁");
    expect(brief.length).toBeGreaterThan(400);
    expect(dispatchedTask("就是一句普通的话")).toBeNull();
    expect(dispatchedTask("你是 Personal Agent 主会话委派的子 agent。没有任务段")).toBeNull();
  });
  it("steers a travel supplement into the active executor without a second task or dependent wait", async () => {
    const parent = submit("规划带娃三天行程");
    await tick();
    const tripTitle = tasks.get(parent.id)!.title;
    codex.plan = async () =>
      JSON.stringify({
        title: "补充住宿和餐厅",
        appendTo: parent.id,
        related: [parent.id],
        dependencies: [parent.id],
        resources: [],
      });
    const extra = submit("我住在902 links way，帮我也找好餐厅推荐");
    await tick();
    await tick();
    expect(codex.startedTurns).toHaveLength(1);
    expect(codex.steers).toHaveLength(1);
    expect(codex.steers[0]).toMatchObject({
      threadId: codex.startedTurns[0]!.threadId,
      expectedTurnId: codex.startedTurns[0]!.turnId,
    });
    expect(codex.steers[0]!.text).toContain("902 links way");
    // The execution page shows what the person added, not the brief around it.
    expect(dispatchedSupplement(codex.steers[0]!.text)).toBe("我住在902 links way，帮我也找好餐厅推荐");
    expect(dispatchedTask(codex.steers[0]!.text)).toBeNull();
    // One written before the marker existed still shows the person's words.
    expect(
      dispatchedSupplement(
        '这是用户在 21:07 对当前任务的补充，请合并处理。\n\n主会话最近的对话：\n...\n\n派单器的判断（仅作背景）：{"title":"x"}\n\n予 字都有什么含义？\n\n补充所需的已完成任务资料：[]',
      ),
    ).toBe("予 字都有什么含义？");
    expect(dispatchedSupplement("就是一句普通的话")).toBeNull();
    expect(tasks.get(extra.id)).toMatchObject({ status: "merged", merged_into: parent.id });
    expect(tasks.view(tasks.get(parent.id)!)).toMatchObject({ title: tripTitle });
    expect(tasks.list().tasks.find((t) => t.id === extra.id)?.conversationId).toBe(parent.conversationId);
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "包含住宿和餐厅的完整行程" });
    await tick();
    expect(tasks.get(parent.id)?.result).toContain("餐厅");
    expect(tasks.list().tasks.find((t) => t.id === extra.id)?.result).toBeNull();
  });
  it("picks up a session left days ago with a reminder to check what has changed, but not one just used", async () => {
    const visit = submit("评估斯巴鲁保养报价");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "预估 $268.94" });
    await tick();
    db.prepare("UPDATE tasks SET completed_at=? WHERE id=?").run(Date.now() - 3 * 86_400_000, visit.id);
    codex.plan = async () =>
      JSON.stringify({ title: "列出上次保养", related: [visit.id], dependencies: [], resources: [] });
    const later = tasks.submit({
      text: "我上次去斯巴鲁保养费用和项目列一下",
      clientMessageId: "days-later",
      relatedTaskId: visit.id,
    }).task;
    await tick();
    await tick();
    const resumed = codex.startedTurns[1]!.text;
    expect(resumed).toContain("This turn resumes the same session as the earlier task");
    expect(resumed).toMatch(/This session last did work at .+ \(3 days ago\); things may have changed since/);
    expect(resumed).toContain("the knowledge base, email, later tasks in pa_task_kb's history");
    // Asked again right away, the session is current: no reminder.
    await codex.runTurn(codex.startedTurns[1]!.turnId, { text: "列好了" });
    await tick();
    tasks.submit({ text: "用英文再列一遍", clientMessageId: "right-after", relatedTaskId: later.id });
    await tick();
    await tick();
    expect(codex.startedTurns[2]!.text).not.toContain("This session last did work at");
  });
  it("hands a person's held tabs back to the agent when they send the task a supplement or an answer", async () => {
    const released: string[] = [];
    tasks.setHumanTabRelease(async (key) => {
      released.push(key);
      return 1;
    });
    const parent = submit("在 Weee 找之前买过的臭豆腐");
    await tick();
    const key = tasks.list().tasks.find((t) => t.id === parent.id)!.conversationId;
    codex.plan = async () =>
      JSON.stringify({ title: "换账号", appendTo: parent.id, related: [parent.id], dependencies: [], resources: [] });
    submit("你先退出登录，我来登 RA 的账号");
    await tick();
    await tick();
    expect(released).toEqual([key]);
    expect(codex.steers[0]!.text).toMatch(
      /^When the user sent this supplement, 1 browser tab\(s\) were still waiting on them \(taken over, or where you had asked them to act\); they have now been handed back to you automatically/,
    );
    // The task then asks, and the answer resumes its session: the tabs are handed back again first.
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "请登录后告诉我" });
    await tick();
    released.length = 0;
    codex.plan = async () => JSON.stringify({ title: "继续查", related: [parent.id], dependencies: [], resources: [] });
    tasks.submit({ text: "登好了", clientMessageId: "answer", relatedTaskId: parent.id });
    await tick();
    await tick();
    expect(released).toEqual([key]);
  });
  it("folds supplements into a not-yet-dispatched task including attachments", async () => {
    codex.plan = async () =>
      JSON.stringify({
        title: "shared",
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/projects/shared"],
      });
    submit("shared files busy");
    await tick();
    const parent = submit("plan trip");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "extra",
        appendTo: parent.id,
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/projects/shared"],
      });
    const extra = tasks.submit({
      text: "with photo",
      attachments: [{ path: "/home/gem/workspace/uploads/photo.png", kind: "image" }],
      clientMessageId: "photo",
    }).task;
    await tick();
    // Resource held by the first task: wait as a supplement, not a new executor.
    expect(tasks.get(extra.id)?.status).toBe("merging");
    await codex.runTurn(codex.startedTurns[0]!.turnId);
    await tick();
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merged");
    expect(tasks.get(parent.id)?.title).toBe("shared");
    expect(codex.startedTurns).toHaveLength(2);
    expect(codex.startedTurns[1]!.text).toContain("with photo");
    expect(codex.startedTurns[1]!.attachments).toHaveLength(1);
    expect(codex.steers).toHaveLength(0);
  });
  it("waits only for the running executor ID, then steers it without waiting for completion", async () => {
    let release!: () => void;
    codex.startTurnGate = new Promise((r) => (release = r));
    const parent = submit("starting");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "extra", appendTo: parent.id, related: [], dependencies: [], resources: [] });
    const extra = submit("additional requirement");
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merging");
    release();
    await tick();
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merged");
    expect(codex.steers).toHaveLength(1);
  });
  it("does not replay an ambiguously delivered supplement", async () => {
    const parent = submit("a");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "extra", appendTo: parent.id, related: [], dependencies: [], resources: [] });
    codex.steerHook = async () => {
      throw new Error("transport timeout");
    };
    const extra = submit("b");
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merge_unknown");
    await codex.runTurn(codex.startedTurns[0]!.turnId);
    await tick();
    expect(codex.steers).toHaveLength(1);
    expect(codex.startedTurns).toHaveLength(1);
  });
  it("handles a task finishing during classification as a followup, without losing the message", async () => {
    const parent = submit("a");
    await tick();
    let finish!: (s: string) => void;
    codex.plan = () => new Promise((r) => (finish = r));
    const extra = submit("b");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "original result" });
    finish(JSON.stringify({ title: "extra", appendTo: parent.id, related: [], dependencies: [], resources: [] }));
    await tick();
    await tick();
    expect(codex.steers).toHaveLength(0);
    expect(codex.startedTurns).toHaveLength(2);
    expect(codex.startedTurns[1]!.text).toContain("original result");
    expect(tasks.get(extra.id)?.status).toBe("running");
  });
  it("reconciles a restart during steering as unknown, never as delivered", async () => {
    const parent = submit("a");
    await tick();
    const extra = submit("b");
    await tick();
    db.prepare("UPDATE tasks SET status='steering',merged_into=? WHERE id=?").run(parent.id, extra.id);
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex);
    tasks.init();
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merge_unknown");
    expect(codex.steers).toHaveLength(0);
  });
  it("delivers multiple supplements once even while the first steer is in flight", async () => {
    const parent = submit("a");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "extra", appendTo: parent.id, related: [], dependencies: [], resources: [] });
    let release!: () => void;
    codex.steerHook = () => new Promise((r) => (release = r));
    const first = submit("b");
    await tick();
    const second = submit("c");
    await tick();
    expect(submit("c").id).toBe(second.id);
    expect(codex.steers).toHaveLength(1);
    codex.steerHook = null;
    release();
    await tick();
    await tick();
    expect(codex.steers).toHaveLength(2);
    expect(tasks.get(first.id)?.status).toBe("merged");
    expect(tasks.get(second.id)?.status).toBe("merged");
    expect(codex.startedTurns).toHaveLength(1);
  });
  it("waits for additional shared resources before steering, while independent work continues", async () => {
    codex.plan = async () =>
      JSON.stringify({
        title: "shared",
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/projects/shared"],
      });
    submit("shared files task");
    await tick();
    codex.plan = async () => JSON.stringify({ title: "document", related: [], dependencies: [], resources: [] });
    const parent = submit("document task");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "extra",
        appendTo: parent.id,
        related: [],
        dependencies: [],
        resources: ["write:/home/gem/workspace/projects/shared"],
      });
    const extra = submit("add shared file edits");
    await tick();
    expect(tasks.get(extra.id)?.status).toBe("merging");
    expect(codex.steers).toHaveLength(0);
    await codex.runTurn(codex.startedTurns[0]!.turnId);
    await tick();
    await tick();
    expect(codex.steers).toHaveLength(1);
    expect(tasks.get(extra.id)?.status).toBe("merged");
    expect(JSON.parse(tasks.get(parent.id)!.plan_json!).resources).toEqual([
      "write:/home/gem/workspace/projects/shared",
    ]);
  });
  it("does not steer a supplement before a separate prerequisite result is available", async () => {
    const parent = submit("a"),
      prerequisite = submit("b");
    await tick();
    codex.plan = async () =>
      JSON.stringify({
        title: "extra",
        appendTo: parent.id,
        related: [prerequisite.id],
        dependencies: [prerequisite.id],
        resources: [],
      });
    const extra = submit("include separate result");
    await tick();
    expect(codex.steers).toHaveLength(0);
    expect(tasks.get(extra.id)?.status).toBe("merging");
    await codex.runTurn(codex.startedTurns[1]!.turnId, { text: "verified source" });
    await tick();
    expect(codex.steers).toHaveLength(1);
    expect(codex.steers[0]!.text).toContain("verified source");
  });
  it("uses a followup only after definite RPC rejection when the parent has just finished", async () => {
    const parent = submit("a");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "extra", appendTo: parent.id, related: [], dependencies: [], resources: [] });
    codex.steerHook = async () => {
      await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "finished original" });
      throw new JsonRpcResponseError("turn/steer", -32600, "no active turn");
    };
    const extra = submit("b");
    await tick();
    await tick();
    expect(codex.steers).toHaveLength(1);
    expect(codex.startedTurns).toHaveLength(2);
    expect(tasks.get(extra.id)?.merged_into).toBeNull();
    expect(codex.startedTurns[1]!.text).toContain("finished original");
  });
  it("records the answer given after a mid-turn correction, not the one it overturned", async () => {
    const job = submit("规划明天下午带娃去计算机博物馆");
    await tick();
    const t = codex.startedTurns.at(-1)!;
    const item = (i: Record<string, unknown>) =>
      codex.emitNotification("item/completed", { threadId: t.threadId, turnId: t.turnId, item: i });
    item({ id: "u0", type: "userMessage", content: [{ type: "text", text: "prompt" }] });
    item({ id: "a1", type: "agentMessage", phase: "final_answer", text: "周日下午去：14:00 到" });
    // "不是，就周六" arrives as the executor finishes; it answers again for Saturday.
    item({ id: "u1", type: "userMessage", content: [{ type: "text", text: "不是，就周六" }] });
    item({ id: "a2", type: "agentMessage", phase: "final_answer", text: "改成周六下午去：14:00 到" });
    codex.completeTurn(t.turnId);
    await tick();
    expect(tasks.get(job.id)).toMatchObject({ status: "completed", result: "改成周六下午去：14:00 到" });
  });
  it("records only the last answer of a turn no supplement entered", async () => {
    const job = submit("查天气");
    await tick();
    const t = codex.startedTurns.at(-1)!;
    const item = (i: Record<string, unknown>) =>
      codex.emitNotification("item/completed", { threadId: t.threadId, turnId: t.turnId, item: i });
    item({ id: "u0", type: "userMessage", content: [{ type: "text", text: "prompt" }] });
    item({ id: "a1", type: "agentMessage", phase: "final_answer", text: "草稿" });
    item({ id: "a2", type: "agentMessage", phase: "final_answer", text: "今天晴" });
    codex.completeTurn(t.turnId);
    await tick();
    expect(tasks.get(job.id)?.result).toBe("今天晴");
  });
  it("an accepted supplement leaves the card's title as it was, across a reload too", async () => {
    codex.plan = async () => JSON.stringify({ title: "返程安排", related: [], dependencies: [], resources: [] });
    const parent = submit("十点退房后返程");
    await tick();
    codex.plan = async () =>
      JSON.stringify({ title: "补充", appendTo: parent.id, related: [], dependencies: [], resources: [] });
    submit("路上加一次午餐");
    await tick();
    expect(tasks.list().tasks.find((t) => t.id === parent.id)?.title).toBe("返程安排");
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex);
    tasks.init();
    await tick();
    expect(tasks.list().tasks.find((t) => t.id === parent.id)?.title).toBe("返程安排");
    expect(codex.plans).toHaveLength(2);
  });
  it("shows what the executor has said so far in this run on a working task's card, never its final answer", async () => {
    const job = submit("查一下天气");
    await tick();
    const row = tasks.get(job.id)!;
    expect(row.status).toBe("running");
    expect(tasks.view(row).messages).toEqual([]);
    const say = (turnId: string, item: Record<string, unknown>) =>
      db
        .prepare("INSERT INTO events(conversation_id,turn_id,type,payload,created_at) VALUES(?,?,?,?,?)")
        .run(
          row.execution_conversation_id ?? row.conversation_id,
          turnId,
          "item/completed",
          JSON.stringify({ item }),
          Date.now(),
        );
    say("an-earlier-turn", { type: "agentMessage", id: "m0", text: "上一轮说的话", phase: "commentary" });
    say(row.turn_id!, { type: "agentMessage", id: "m1", text: "我先看一下今天的预报。", phase: "commentary" });
    say(row.turn_id!, { type: "commandExecution", id: "c1", command: "curl wttr.in" });
    say(row.turn_id!, { type: "agentMessage", id: "m2", text: "  再对比一下明天的。 " });
    expect(tasks.view(tasks.get(job.id)!).messages).toEqual(["我先看一下今天的预报。", "再对比一下明天的。"]);
    say(row.turn_id!, { type: "agentMessage", id: "m3", text: "今天晴。", phase: "final_answer" });
    expect(tasks.view(tasks.get(job.id)!).messages).toEqual(["我先看一下今天的预报。", "再对比一下明天的。"]);
    db.prepare("UPDATE tasks SET status='completed' WHERE id=?").run(job.id);
    expect(tasks.view(tasks.get(job.id)!).messages).toEqual([]);
  });
  it("keeps old pending tasks in the live page while paginating every completed task", () => {
    tasks.close();
    const jobs = Array.from({ length: 120 }, (_, i) => submit(`history-${i}`));
    db.prepare("UPDATE tasks SET status='completed',completed_at=created_at+1").run();
    db.prepare("UPDATE tasks SET status='running',completed_at=NULL WHERE id=?").run(jobs[0]!.id);
    const latest = tasks.list();
    // The first screen: the latest 20, plus the old task still running.
    expect(latest.tasks).toHaveLength(21);
    expect(latest.tasks.some((t) => t.id === jobs[0]!.id)).toBe(true);
    const seen = new Set(latest.tasks.map((t) => t.id));
    let before = latest.nextBefore,
      pages = 1;
    while (before) {
      const older = tasks.list(before);
      older.tasks.forEach((t) => seen.add(t.id));
      before = older.nextBefore;
      pages++;
    }
    expect(pages).toBe(6);
    expect(seen.size).toBe(120);
    db.prepare("UPDATE tasks SET status='completed',completed_at=? WHERE id=?").run(Date.now() + 1000, jobs[0]!.id);
    expect(tasks.list().tasks.find((t) => t.id === jobs[0]!.id)?.status).toBe("completed");
  });
});
it("ignores invalid legacy resource hints and serializes intersecting valid hints", () => {
  expect(
    parsePlan('{"title":"x","related":[],"dependencies":[],"resources":["unknown"]}', [], null)?.resources,
  ).toEqual([]);
  expect(parsePlan('{"title":"x","related":[],"dependencies":[]}', [], null)?.resources).toEqual([]);
  expect(
    resourcesConflict(["write:/home/gem/workspace/projects/shared"], ["write:/home/gem/workspace/projects/shared/src"]),
  ).toBe(true);
  expect(resourcesConflict(["browser"], ["browser"])).toBe(false);
  expect(resourcesConflict(["browser"], [])).toBe(false);
});

it("converts a stale steering target to resume rather than sending to a finished turn", () => {
  const plan = { title: "extra", appendTo: "a", related: [], dependencies: [], resources: [] };
  expect(parsePlan(JSON.stringify(plan), [], null)).toMatchObject({ appendTo: null, related: [] });
  const report = { repairs: [] as string[] };
  expect(
    parsePlan(
      JSON.stringify(plan),
      [{ id: "a", title: "a", input_text: "a", status: "completed", result: "done" }],
      null,
      undefined,
      report,
    ),
  ).toMatchObject({ appendTo: null, resume: "a", decision: { kind: "resume", taskId: "a" }, related: ["a"] });
  expect(report.repairs).toEqual(["steer points at a finished turn; changed to resume"]);
});

it("uses Luna's formal decision and enforces the actual turn state", () => {
  const previous = [
    { id: "live", title: "live", input_text: "work", status: "running", result: null },
    { id: "done", title: "done", input_text: "work", status: "completed", result: "result" },
  ];
  const plan = (decision: unknown, extra: Record<string, unknown> = {}) =>
    parsePlan(
      JSON.stringify({
        title: "继续处理",
        description: "接着做同一件事",
        decision,
        related: [],
        dependencies: [],
        resources: [],
        ...extra,
      }),
      previous,
      null,
    )!;
  expect(plan({ kind: "new", taskId: null }, { appendTo: "live" })).toMatchObject({
    appendTo: null,
    resume: null,
    decision: { kind: "new", taskId: null },
  });
  expect(plan({ kind: "steer", taskId: "done" })).toMatchObject({
    appendTo: null,
    resume: "done",
    decision: { kind: "resume", taskId: "done" },
  });
  expect(plan({ kind: "resume", taskId: "live" })).toMatchObject({
    appendTo: "live",
    resume: null,
    decision: { kind: "steer", taskId: "live" },
  });
  expect(plan({ kind: "resume", taskId: "missing" })).toMatchObject({
    appendTo: null,
    resume: null,
    decision: { kind: "new", taskId: null },
  });
});

it("lists the dispatcher's tasks newest first, so a bare follow-up lands on the adjacent conversation", () => {
  // Badcase: "有实体的 sim 卡槽吗？" right after a Pixel search was tied to an older iKKO SIM task,
  // because a same-day date could not tell the dispatcher which task was adjacent.
  const at = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime();
  const previous = [
    {
      id: "ikko",
      title: "核实 iKKO 的 eSIM 方案",
      input_text: "ikko",
      status: "completed",
      result: "ok",
      created_at: at(15, 2),
      source: "recall",
    },
    {
      id: "pixel",
      title: "在 eBay 上找 Pixel 手机",
      input_text: "pixel",
      status: "completed",
      result: "ok",
      created_at: at(15, 58),
      source: "recent",
    },
    {
      id: "root",
      title: "选好 root 的手机",
      input_text: "root",
      status: "completed",
      result: "ok",
      created_at: at(15, 56),
      source: "recent",
    },
  ];
  const prompt = planningPrompt("有实体的 sim 卡槽吗？", previous, null);
  const listed = JSON.parse(prompt.split("\n").findLast((l) => l.startsWith("{"))!).previous as {
    id: string;
    order: number;
    time: string;
  }[];
  expect(listed.map((t) => [t.id, t.order, t.time])).toEqual([
    ["pixel", 1, "15:58"],
    ["root", 2, "15:56"],
    ["ikko", 3, "15:02"],
  ]);
  expect(prompt).toContain("Adjacency first");
});

it("repairs what does not change what may run, and says why an answer is unusable", () => {
  const previous = Array.from({ length: 20 }, (_, i) => ({
    id: `t${i}`,
    title: `任务${i}`,
    input_text: "x",
    status: "completed",
    result: "ok",
  }));
  const report = { repairs: [] as string[] } as { repairs: string[]; error?: string };
  // "What have I done?" can relate every task: keep twelve, dependencies first; drop invented ids.
  const plan = parsePlan(
    '好的，计划如下：\n{"title":"汇总","related":' +
      JSON.stringify([...previous.map((t) => t.id), "invented"]) +
      ',"dependencies":["t19","ghost"],"resources":[],"clarification":"' +
      "问".repeat(230) +
      '"}\n以上。',
    previous,
    null,
    undefined,
    report,
  )!;
  expect(plan.related).toHaveLength(12);
  expect(plan.related[0]).toBe("t19");
  expect(plan.dependencies).toEqual(["t19"]);
  expect([...plan.clarification!]).toHaveLength(200);
  expect(report.repairs).toEqual([
    "dependencies: dropped 1 id not in the list",
    "clarification over 200 characters; shortened",
    "related: dropped 1 id not in the list",
    "related had 20; kept 12",
  ]);
  const zh = { repairs: [] as string[] } as { repairs: string[]; error?: string };
  runInLocale("zh-CN", () =>
    parsePlan('{"title":"x","related":["ghost"],"dependencies":[],"resources":[]}', previous, null, undefined, zh),
  );
  expect(zh.repairs).toEqual(["related 去掉 1 个不在列表中的 id"]);
  for (const [raw, error] of [
    ["不是 JSON", "the answer isn't JSON"],
    ['{"related":[],"dependencies":[],"resources":[]}', "title is missing"],
    ['{"title":"x","related":"t1","dependencies":[],"resources":[]}', "related and dependencies must be arrays"],
  ] as const) {
    const r = { repairs: [] as string[] } as { repairs: string[]; error?: string };
    expect(parsePlan(raw, previous, null, undefined, r)).toBeNull();
    expect(r.error).toBe(error);
  }
});

it("no longer asks the dispatcher for an overview, and ignores one an older planner still writes", () => {
  const base = { title: "计划", related: [], dependencies: [], resources: [] };
  expect(parsePlan(JSON.stringify({ ...base, description: "我会先……" }), [], null)?.description).toBeUndefined();
  expect(parsePlan(JSON.stringify(base), [], null)?.description).toBeUndefined();
});

it("keeps 2–5 short distinct answers with a question, and none without one", () => {
  const base = { title: "q", related: [], dependencies: [], resources: [] };
  const parse = (extra: Record<string, unknown>) => {
    const report = { repairs: [] as string[] };
    return { plan: parsePlan(JSON.stringify({ ...base, ...extra }), [], null, undefined, report)!, report };
  };
  expect(parse({ clarification: "哪个牌子？", options: [" 雅培 ", "美赞臣", "雅培"] }).plan.options).toEqual([
    "雅培",
    "美赞臣",
  ]);
  expect(parse({ clarification: null, options: ["雅培", "美赞臣"] }).plan.options).toBeUndefined();
  const many = parse({ clarification: "选哪个？", options: ["一", "二", "三", "四", "五", "六"] });
  expect(many.plan.options).toEqual(["一", "二", "三", "四", "五"]);
  expect(many.report.repairs).toContain("more than 5 options; kept the first 5");
  const thin = parse({ clarification: "选哪个？", options: ["只有一个", "问".repeat(31)] });
  expect(thin.plan.options).toBeUndefined();
  expect(thin.report.repairs).toContain("fewer than 2 valid options; ignored");
  expect(parse({ clarification: "选哪个？", options: "雅培" }).report.repairs).toContain(
    "options isn't a list; ignored",
  );
});

it("validates optional clarification and resumes the finished turn that asked a question", () => {
  const base = { title: "query", related: [], dependencies: [], resources: [] };
  expect(parsePlan(JSON.stringify({ ...base, clarification: 42 }), [], null)?.clarification).toBeNull();
  expect(parsePlan(JSON.stringify({ ...base, clarification: "问".repeat(201) }), [], null)?.clarification).toHaveLength(
    200,
  );
  expect(parsePlan(JSON.stringify({ ...base, clarification: "  " }), [], null)?.clarification).toBeNull();
  const previous = [{ id: "q", title: "flight", input_text: "query", status: "needs_input", result: null }];
  // A task waits for input only after its turn ended with a question: the answer resumes that turn's thread.
  expect(parsePlan(JSON.stringify({ ...base, appendTo: "q", clarification: "ignored" }), previous, null)).toMatchObject(
    { appendTo: null, resume: "q", clarification: null },
  );
});
describe("main-session order, Jev's second opinion and resuming a finished session", () => {
  const planWith = (extra: (message: string) => Record<string, unknown>) => async (p: string) => {
    const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
    return JSON.stringify({
      title: data.message.slice(0, 20),
      related: [],
      dependencies: [],
      resources: [],
      ...extra(data.message),
    });
  };
  it("lets Luna overrule Jev and passes both outputs to a steered executor", async () => {
    const jev = {
      enabled: true,
      decide: async (_state: unknown, questions: Record<string, { criteria: Record<string, string> }>) => ({
        answers: fakeJevAnswers(questions, "NEW"),
        usage: null,
        latencyMs: 2,
      }),
    };
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex, undefined, jev as never);
    tasks.init();
    const first = submit("规划东京行程");
    await tick();
    codex.plan = async (p) => {
      const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      expect(data.jevJudgment).toMatchObject({ suggestion: { kind: "new", taskId: null, probability: 0.8 } });
      return JSON.stringify({
        title: "调整东京行程",
        description: "把酒店改到新宿附近",
        decision: { kind: "steer", taskId: first.id },
        related: [first.id],
        dependencies: [],
        resources: [],
      });
    };
    const change = submit("酒店改在新宿");
    await tick();
    expect(tasks.get(change.id)?.status).toBe("merged");
    expect(codex.steers[0]?.text).toContain("Jev suggests: a new task");
    // Jev's reading reaches the executor once, readable, not as its raw answers.
    expect(codex.steers[0]?.text).not.toContain('"probabilities"');
    expect(codex.steers[0]?.text).toContain('"decision":{"kind":"steer"');
    expect(JSON.parse(tasks.get(change.id)!.plan_json!)).toMatchObject({
      decision: { kind: "steer", taskId: first.id },
      jev: { suggestion: { kind: "new" } },
    });
  });
  it("resumes the finished task a reply answers, in its own session, with the question and the timeline", async () => {
    const order = submit("帮我在 eBay 买那台 Pixel");
    await tick();
    const first = codex.startedTurns[0]!;
    await codex.runTurn(first.turnId, { text: "找到了，$499，卖家评分 99%。需要你授权我用已保存的卡付款吗？" });
    await tick();
    expect(tasks.get(order.id)!.status).toBe("completed");
    codex.plan = planWith((m) => ({ resume: m === "已授权" ? order.id : null }));
    submit("讲个笑话");
    await tick();
    const reply = submit("已授权");
    await tick();
    await tick();
    expect(tasks.get(reply.id)!.related_task_id).toBe(order.id);
    const turn = codex.startedTurns.find((t) => t.text.includes("The user's task this time:\n\n已授权"))!;
    // Same execution session as the order, not a fresh one with a summary.
    expect(turn.threadId).toBe(first.threadId);
    expect(turn.text).toContain(`This message continues task ${order.id}`);
    expect(turn.text).toContain('that task last asked the user: "需要你授权我用已保存的卡付款吗？"');
    // The conversation in order: the order, the unrelated joke, then this reply.
    const lines = turn.text.split("\n").filter((l) => /\[\d\d:\d\d\] User: /.test(l));
    expect(lines.map((l) => l.match(/User: "(.*?)"/)![1])).toEqual(["帮我在 eBay 买那台 Pixel", "讲个笑话", "已授权"]);
    expect(lines[0]).toContain('the assistant last asked: "需要你授权我用已保存的卡付款吗？"');
    expect(lines[2]).toMatch(/^▶ .*← this message$/);
  });
  it("gives the dispatcher Jev's pick with the timeline, records it, and dispatches without it when Jev fails", async () => {
    const asked: Array<Record<string, any>> = [];
    let fail = false;
    const jev = {
      enabled: true,
      decide: async (
        state: Record<string, unknown>,
        questions: Record<string, { criteria: Record<string, string> }>,
      ) => {
        asked.push({ state, questions });
        if (fail) throw new Error("Jev 返回 HTTP 503");
        const pick = Object.keys(questions.route!.criteria)[0]!.split(":").at(-1)!;
        return { answers: fakeJevAnswers(questions, pick), usage: null, latencyMs: 7 };
      },
    };
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex, undefined, jev as never);
    tasks.init();
    const trip = submit("规划东京三天行程");
    await tick();
    submit("酒店要靠近新宿");
    await tick();
    await tick();
    const q = asked.at(-1)!;
    expect(Object.keys(q.questions.route.criteria)).toEqual([`steer:${trip.id}`, "NEW"]);
    expect(q.questions.route.criteria[`steer:${trip.id}`]).toContain("规划东京三天行程");
    expect(Object.keys(q.questions[`relevance:${trip.id}`].criteria)).toEqual(["related", "unrelated"]);
    expect(q.state.main_session_timeline).toContain('"规划东京三天行程"');
    const prompt = JSON.parse(
      codex.plans
        .at(-1)!
        .split("\n")
        .findLast((l) => l.startsWith("{"))!,
    );
    expect(prompt.jevJudgment).toMatchObject({
      scores: { [trip.id]: 0.8 },
      suggestion: { kind: "steer", taskId: trip.id, probability: 0.8 },
    });
    expect(prompt.mainSessionTimeline).toMatch(/▶ .*"酒店要靠近新宿"/);
    const recorded = db.prepare("SELECT jev_json FROM recall_events ORDER BY id DESC LIMIT 1").get() as {
      jev_json: string;
    };
    expect(JSON.parse(recorded.jev_json)).toMatchObject({ choice: trip.id, confident: true, latencyMs: 7 });
    fail = true;
    const next = submit("再加一天镰仓");
    await tick();
    await tick();
    expect(["running", "merged", "waiting", "queued", "merging"]).toContain(tasks.get(next.id)!.status);
    expect(
      JSON.parse(
        codex.plans
          .at(-1)!
          .split("\n")
          .findLast((l) => l.startsWith("{"))!,
      ).jevJudgment,
    ).toBeUndefined();
    const failed = db.prepare("SELECT jev_json FROM recall_events ORDER BY id DESC LIMIT 1").get() as {
      jev_json: string;
    };
    expect(JSON.parse(failed.jev_json)).toEqual({ error: "Jev 返回 HTTP 503" });
  });
  it("passes Jev's reading on to the executor, next to the timeline, and nothing when Jev fails", async () => {
    let fail = false;
    const jev = {
      enabled: true,
      decide: async (_state: unknown, questions: Record<string, { criteria: Record<string, string> }>) => {
        if (fail) throw new Error("Jev 返回 HTTP 503");
        const pick = Object.keys(questions.route!.criteria)
          .find((id) => id !== "NEW")!
          .split(":")
          .at(-1)!;
        return { answers: fakeJevAnswers(questions, pick), usage: null, latencyMs: 3 };
      },
    };
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex, undefined, jev as never);
    tasks.init();
    const order = submit("帮我在 eBay 买那台 Pixel");
    await tick();
    await codex.runTurn(codex.startedTurns[0]!.turnId, { text: "找到了，$499。需要你授权我用已保存的卡付款吗？" });
    await tick();
    codex.plan = planWith((m) => ({ resume: m === "已授权" ? order.id : null }));
    const reply = submit("已授权");
    await tick();
    await tick();
    expect(JSON.parse(tasks.get(reply.id)!.plan_json!).jev).toMatchObject({
      choice: order.id,
      confident: true,
      scores: { [order.id]: 0.8 },
      suggestion: { kind: "resume", taskId: order.id, probability: 0.8 },
    });
    const turn = codex.startedTurns.find((t) => t.text.includes("The user's task this time:\n\n已授权"))!;
    const line = turn.text.split("\n").find((l) => l.includes('User: "帮我在 eBay 买那台 Pixel"'))!;
    expect(line).toContain("[Jev: relevance 80%]");
    expect(turn.text).toContain("Jev's per-task relevance and routing suggestion");
    expect(turn.text).toContain("The dispatcher's judgment");
    expect(turn.text).not.toContain('"probabilities"');
    expect(turn.text).toContain(`- Task ${order.id} "帮我在 eBay 买那台 Pixel" (completed, `);
    expect(turn.text).toMatch(
      /: 80%, Jev\'s first choice \(high confidence\); the assistant last asked: "需要你授权我用已保存的卡付款吗？"/,
    );
    expect(turn.text).toContain(`Jev suggests: resume task ${order.id} (80%`);
    await codex.runTurn(turn.turnId, { text: "已付款。" });
    await tick();
    fail = true;
    submit("讲个笑话");
    await tick();
    await tick();
    const joke = codex.startedTurns.find((t) => t.text.includes("The user's task this time:\n\n讲个笑话"))!;
    expect(joke.text).not.toContain("Jev");
  });
  it("repairs resume: an active target becomes an append, an unknown one is dropped, and it never doubles an append", () => {
    const previous = [
      { id: "t_done", title: "a", input_text: "a", status: "completed", result: "要授权吗？" },
      { id: "t_run", title: "b", input_text: "b", status: "running", result: null },
      { id: "t_blocked", title: "c", input_text: "c", status: "blocked", result: null },
    ];
    const plan = (extra: Record<string, unknown>) => {
      const report = { repairs: [] as string[] };
      return {
        plan: parsePlan(
          JSON.stringify({
            title: "x",
            related: [],
            dependencies: [],
            resources: [],
            clarification: "还要问吗？",
            ...extra,
          }),
          previous,
          null,
          "/home/gem/workspace",
          report,
        ),
        report,
      };
    };
    expect(plan({ resume: "t_done" }).plan).toMatchObject({
      resume: "t_done",
      appendTo: null,
      clarification: null,
      related: ["t_done"],
    });
    expect(plan({ resume: "t_run" }).plan).toMatchObject({ resume: null, appendTo: "t_run" });
    expect(plan({ resume: "t_missing" }).plan).toMatchObject({ resume: null });
    expect(plan({ resume: "t_blocked" }).plan).toMatchObject({ resume: null, related: ["t_blocked"] });
    const both = plan({ resume: "t_done", appendTo: "t_run" });
    expect(both.plan).toMatchObject({ resume: null, appendTo: "t_run" });
    expect(both.report.repairs.join()).toContain("both resume and appendTo given");
  });
});
describe("owner dispatch log", () => {
  it("records each dispatch step by step and reads it back with titles", async () => {
    const jev = {
      enabled: true,
      decide: async (_s: unknown, questions: Record<string, { criteria: Record<string, string> }>) => {
        const pick = Object.keys(questions.route!.criteria)[0]!.split(":").at(-1)!;
        return { answers: fakeJevAnswers(questions, pick), usage: null, latencyMs: 4 };
      },
    };
    tasks.close();
    tasks = new TaskService(db, testConfig("/tmp/pa-main-tasks", 1), agent, codex, undefined, jev as never);
    tasks.init();
    const trip = submit("规划东京三天行程");
    await tick();
    codex.plan = async (p) => {
      const data = JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!);
      return JSON.stringify({
        title: data.message,
        description: "调整酒店到新宿附近",
        decision: { kind: "steer", taskId: trip.id },
        related: [trip.id],
        dependencies: [],
        resources: [],
      });
    };
    const hotel = submit("酒店要靠近新宿");
    await tick();
    await tick();
    const { dispatchLog } = await import("../../src/control/tasks/recall.js");
    const [entry] = dispatchLog(db, "owner_1", hotel.id);
    // The owner's effort is on Auto: the effort answer (unusable from this fake) is logged as a fallback.
    expect(entry!.steps.map((s) => s.kind)).toEqual(["context", "jev", "effort", "timing", "ask", "plan"]);
    const [context, decided, effort, timing, answer, plan] = entry!.steps as any[];
    expect(effort.decision).toMatchObject({ effort: null, source: "fallback", levels: ["low", "medium", "high"] });
    expect(context.timeline).toMatch(/▶ .*"酒店要靠近新宿"/);
    expect(decided.result).toMatchObject({
      choice: trip.id,
      confident: true,
      latencyMs: 4,
      scores: { [trip.id]: 0.8 },
      suggestion: { kind: "steer", taskId: trip.id },
    });
    expect(timing.timing).toMatchObject({ model: "fake-luna", effort: "high", connectionMs: 2 });
    expect(answer).toMatchObject({ round: 1 });
    expect(answer.prompt).toContain("You are Personal Agent's dispatcher");
    expect(answer.answer).toContain("酒店要靠近新宿");
    expect(plan.plan).toMatchObject({ decision: { kind: "steer", taskId: trip.id }, related: [trip.id] });
    // Titles are read back as they are now: an accepted steer leaves the trip's own title.
    expect(entry!.candidates.find((c) => c.id === trip.id)?.title).toBe("规划东京三天行程");
    // A dispatch that cannot produce a plan logs why.
    codex.plan = async () => "这不是 JSON";
    const broken = submit("坏掉的派单");
    await tick();
    await tick();
    const [failed] = dispatchLog(db, "owner_1", broken.id);
    expect(failed!.failed).toBe(true);
    expect(failed!.steps.map((s) => s.kind)).toEqual([
      "context",
      "jev",
      "effort",
      "timing",
      "ask",
      "timing",
      "ask",
      "failed",
    ]);
    expect((failed!.steps[6] as any).correction).toBe("the answer isn't JSON");
  });
});
describe("a member's daily tokens", () => {
  const used = { value: 0 };
  const resetsAt = Date.now() + 3 * 3600_000;
  beforeEach(() => {
    used.value = 0;
    tasks.setQuota(() => ({ limit: 100, used: used.value, resetsAt, exceeded: used.value >= 100 }));
  });
  it("refuses a new message once they are used up, saying when they come back", async () => {
    used.value = 100;
    expect(() => runInLocale("zh-CN", () => submit("还能用吗"))).toThrow(
      /^今日免费用量已用完，服务暂停，将于 .+（约 3 小时后）恢复。$/,
    );
    expect(db.prepare("SELECT COUNT(*) n FROM tasks").get()).toMatchObject({ n: 0 });
    used.value = 99;
    expect(submit("还能用").status).toBe("planning");
  });
  it("does not start a task waiting its turn, and says why a turn turned away midway failed", async () => {
    const running = submit("长任务");
    await tick();
    expect(tasks.get(running.id)?.status).toBe("running");
    // The gateway refused the next model request: Codex ends the turn as failed with its own words.
    used.value = 100;
    codex.completeTurn(codex.startedTurns[0]!.turnId, "failed");
    await tick();
    expect(tasks.get(running.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("(in about 3 hours)"),
    });
    // A task that was already dispatched and waiting does not start.
    used.value = 0;
    const waiting = submit("排队的");
    await tick();
    db.prepare("UPDATE tasks SET status='waiting',turn_id=NULL WHERE id=?").run(waiting.id);
    const started = codex.startedTurns.length;
    used.value = 100;
    tasks.setQuota(() => ({ limit: 100, used: used.value, resetsAt, exceeded: true }));
    (tasks as unknown as { dispatch(): void }).dispatch();
    expect(tasks.get(waiting.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("service is paused"),
    });
    expect(codex.startedTurns).toHaveLength(started);
  });
  it("skips a scheduled run quietly and refuses running one by hand", () => {
    const made = tasks.createScheduleFor("owner_1", {
      title: "盯价格",
      instruction: "看看价格",
      schedule: { kind: "interval", everyMinutes: 15 },
      needsBrowser: false,
    });
    if (!made.ok) throw new Error(made.error);
    used.value = 100;
    expect(() => runInLocale("zh-CN", () => tasks.runScheduleNow(made.schedule!.id, "owner_1"))).toThrow(/恢复/);
    // Its time comes: the run is skipped like an unmet condition, and the schedule moves on.
    db.prepare("UPDATE schedules SET next_run_at=? WHERE id=?").run(Date.now() - 1000, made.schedule!.id);
    (tasks as unknown as { runDueSchedules(): void }).runDueSchedules();
    expect(db.prepare("SELECT next_run_at FROM schedules WHERE id=?").get(made.schedule!.id)).toMatchObject({
      next_run_at: expect.any(Number),
    });
    expect(
      (db.prepare("SELECT next_run_at FROM schedules WHERE id=?").get(made.schedule!.id) as { next_run_at: number })
        .next_run_at,
    ).toBeGreaterThan(Date.now());
    expect(db.prepare("SELECT COUNT(*) n FROM tasks WHERE schedule_id IS NOT NULL").get()).toMatchObject({ n: 0 });
  });
});
