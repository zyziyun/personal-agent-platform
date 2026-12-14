import { describe, expect, it } from "vitest";
import {
  dispatchAdvice,
  formatRelevance,
  formatTimeline,
  lastQuestion,
  routingQuestion,
  timeline,
  type ContextTask,
} from "../../src/control/tasks/context.js";

const at = (h: number, m: number) => new Date(2026, 8, 30, h, m).getTime();
const task = (id: string, created: number, extra: Partial<ContextTask> = {}): ContextTask => ({
  id,
  title: id,
  input_text: id,
  status: "completed",
  result: null,
  merged_into: null,
  plan_json: null,
  created_at: created,
  ...extra,
});

describe("main-session context", () => {
  it("finds the question a task left for the user, and nothing when it did not ask", () => {
    expect(
      lastQuestion({ status: "completed", plan_json: null, result: "找到了，$499。需要你授权我用已保存的卡付款吗？" }),
    ).toBe("需要你授权我用已保存的卡付款吗？");
    expect(lastQuestion({ status: "completed", plan_json: null, result: "已经订好了。祝旅途愉快！" })).toBeNull();
    // A question far from the end is not what the task is waiting on.
    expect(
      lastQuestion({
        status: "completed",
        plan_json: null,
        result: `要不要看看别的？${"后面是很长的总结。".repeat(20)}`,
      }),
    ).toBeNull();
    expect(
      lastQuestion({
        status: "needs_input",
        plan_json: JSON.stringify({ clarification: "去哪个城市？" }),
        result: null,
      }),
    ).toBe("去哪个城市？");
    // Tappable answers after the question do not hide it.
    expect(
      lastQuestion({
        status: "completed",
        plan_json: null,
        result: `两家都有货。你要哪种规格？\n\n\`\`\`choices\n${JSON.stringify(["32 盎司 6 瓶装（$19.99）", "2 盎司 48 瓶装（$42.50）", "两种都要比价，帮我算单价"])}\n\`\`\``,
      }),
    ).toBe("你要哪种规格？");
  });
  it("lists the latest messages oldest first, attributes supplements and marks the current one", () => {
    const now = at(15, 0);
    const tasks = [
      task("t1", at(14, 0), { input_text: "订机票", result: "要靠窗还是过道？" }),
      task("s1", at(14, 5), { input_text: "靠窗", merged_into: "t1", status: "merged" }),
      task("t2", at(14, 30), { input_text: "讲个笑话", result: "好的，笑话是……" }),
      task("t3", at(14, 40), { input_text: "已授权", status: "planning" }),
      task("t4", at(14, 50), { input_text: "以后的消息" }),
    ];
    const entries = timeline(tasks, tasks[3]!);
    expect(entries.map((e) => e.id)).toEqual(["t1", "s1", "t2", "t3"]);
    expect(entries[1]).toMatchObject({ taskId: "t1" });
    const text = formatTimeline(entries, now);
    expect(text.split("\n")).toEqual([
      '  [14:00] User: "订机票" → task t1 "t1" (completed); the assistant last asked: "要靠窗还是过道？"',
      '  [14:05] User: "靠窗" → supplement to task t1 "t1" (completed); the assistant last asked: "要靠窗还是过道？"',
      '  [14:30] User: "讲个笑话" → task t2 "t2" (completed)',
      '▶ [14:40] User: "已授权"  ← this message',
    ]);
    expect(timeline(tasks, tasks[3]!, 2).map((e) => e.id)).toEqual(["t2", "t3"]);
  });
  it("labels a scheduled run's instruction as a scheduled run, not as something the user said", () => {
    const now = at(9, 0);
    const tasks = [
      task("feed", at(8, 0), {
        input_text: "根据你过往的任务，整理今天你可能感兴趣的内容和需要的提醒",
        schedule_id: "sched_feed",
        title: "每日推送",
      }),
      task("reply", at(8, 30), { input_text: "第二条展开说说" }),
    ];
    expect(formatTimeline(timeline(tasks, tasks[1]!), now).split("\n")).toEqual([
      '  [08:00] Scheduled run: "根据你过往的任务，整理今天你可能感兴趣的内容和需要的提醒" → task feed "每日推送" (completed)',
      '▶ [08:30] User: "第二条展开说说"  ← this message',
    ]);
    // The run itself sees its instruction as this run, not as the user's message.
    expect(formatTimeline(timeline(tasks, tasks[0]!), now)).toBe(
      '▶ [08:00] Scheduled run: "根据你过往的任务，整理今天你可能感兴趣的内容和需要的提醒"  ← this run',
    );
  });
  it("keeps Jev's likeliest tasks for the executor and marks them in the timeline and its own lines", () => {
    const now = at(15, 0);
    const tasks = [
      task("t1", at(14, 0), {
        title: "买 Pixel",
        input_text: "帮我买那台 Pixel",
        result: "找到了，$499。需要你授权我付款吗？",
      }),
      task("t2", at(14, 30), { title: "讲笑话", input_text: "讲个笑话", result: "好的，笑话是……" }),
      task("t3", at(14, 40), { input_text: "已授权", status: "planning" }),
    ];
    const relevance = {
      choice: "t1",
      confident: true,
      ranked: [
        { id: "t1", p: 0.82 },
        { id: "NEW", p: 0.15 },
      ],
    };
    const lines = formatTimeline(timeline(tasks, tasks[2]!), now, relevance).split("\n");
    expect(lines[0]).toMatch(/task t1 "买 Pixel".*\[Jev: relevance 82%\]$/);
    expect(lines[1]).not.toContain("Jev");
    expect(lines[2]).toMatch(/^▶ .*← this message$/);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    expect(formatRelevance(relevance, (id) => byId.get(id), now)!.split("\n")).toEqual([
      '- Task t1 "买 Pixel" (completed, 14:00): 82%, Jev\'s first choice (high confidence); the assistant last asked: "需要你授权我付款吗？"',
      "- A separate new request: 15%",
    ]);
    // An unsure reading says so; a task that no longer exists is left out.
    const unsure = {
      choice: "t2",
      confident: false,
      ranked: [
        { id: "t2", p: 0.45 },
        { id: "t1", p: 0.4 },
        { id: "NEW", p: 0.15 },
      ],
    };
    expect(formatRelevance(unsure, (id) => (id === "t1" ? undefined : byId.get(id)), now)!.split("\n")).toEqual([
      '- Task t2 "讲笑话" (completed, 14:30): 45%, Jev\'s first choice; result begins: 好的，笑话是……',
      "- A separate new request: 15%",
    ]);
    expect(
      formatRelevance({ choice: "gone", confident: true, ranked: [{ id: "gone", p: 1 }] }, () => undefined, now),
    ).toBeNull();
    // Without a reading the timeline is unchanged.
    expect(formatTimeline(timeline(tasks, tasks[2]!), now)).not.toContain("Jev");
  });
  it("asks Jev for independent task relevance and a new/steer/resume recommendation", () => {
    const tasks = [
      task("t1", at(14, 0), { result: "要授权吗？" }),
      task("t2", at(14, 30), { status: "running" }),
      task("t4", at(14, 20), { status: "blocked" }),
    ];
    const q = routingQuestion(
      "已授权",
      tasks,
      timeline([...tasks, task("t3", at(14, 40), { input_text: "已授权" })], task("t3", at(14, 40))),
      at(15, 0),
    );
    const criteria = q.questions.route!.criteria;
    expect(Object.keys(criteria)).toEqual(["steer:t2", "resume:t1", "NEW"]);
    expect(criteria["resume:t1"]).toContain("The assistant last asked the user: 要授权吗？");
    expect(criteria["steer:t2"]).toMatch(/^1st most recent \(14:30\)/);
    expect(Object.keys(q.questions["relevance:t1"]!.criteria)).toEqual(["related", "unrelated"]);
    expect(q.questions["relevance:t4"]).toBeDefined();
    expect(criteria["resume:t4"]).toBeUndefined();
    const advice = dispatchAdvice(
      {
        route: { choice: "resume:t1", confidence: 0.9, probabilities: { "steer:t2": 0.1, "resume:t1": 0.8, NEW: 0.1 } },
        "relevance:t1": { choice: "related", confidence: 0.9, probabilities: { related: 0.9, unrelated: 0.1 } },
        "relevance:t2": { choice: "unrelated", confidence: 0.8, probabilities: { related: 0.2, unrelated: 0.8 } },
      },
      tasks,
    );
    expect(advice).toMatchObject({
      choice: "t1",
      scores: { t1: 0.9, t2: 0.2 },
      suggestion: { kind: "resume", taskId: "t1", probability: 0.8 },
    });
    expect(q.state.message).toBe("已授权");
    expect(String(q.state.main_session_timeline)).toContain("▶ [14:40]");
  });
});
