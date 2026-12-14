import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "../../src/control/db.js";
import { AgentManager } from "../../src/control/codex/manager.js";
import { ScheduleNotFoundError, TaskService } from "../../src/control/tasks/taskService/index.js";
import { runInLocale } from "../../src/control/i18n/index.js";
import { Logger } from "../../src/common/logger.js";
import { FakeCodex, testConfig } from "../helpers/harness.js";

class PlanningCodex extends FakeCodex {
  prompts: string[] = [];
  plan: (data: { message: string; existingSchedules?: Array<{ id: string }> }) => object = (data) => ({
    title: data.message,
    related: [],
    dependencies: [],
    resources: [],
  });
  async planTask(p: string) {
    this.prompts.push(p);
    return JSON.stringify(this.plan(JSON.parse(p.split("\n").findLast((l) => l.startsWith("{"))!)));
  }
}

const tick = () => new Promise((r) => setTimeout(r, 30));
let db: Db, agent: AgentManager, codex: PlanningCodex, tasks: TaskService;
const submit = (text: string) => tasks.submit({ text, clientMessageId: text }).task;
const fire = () => (tasks as unknown as { runDueSchedules(): void }).runDueSchedules();
const schedules = () =>
  db.prepare("SELECT * FROM schedules ORDER BY created_at").all() as Array<
    Record<string, unknown> & {
      id: string;
      status: string;
      next_run_at: number | null;
      run_count: number;
      last_task_id: string | null;
    }
  >;
const due = (id: string) => db.prepare("UPDATE schedules SET next_run_at=? WHERE id=?").run(Date.now() - 1000, id);
const daily = { kind: "daily", at: "08:00", instruction: "查旧金山今天的天气，提醒是否带伞" };

beforeEach(async () => {
  db = openDb(":memory:");
  codex = new PlanningCodex();
  const cfg = testConfig("/tmp/pa-scheduled", 1);
  cfg.browser.timezone = "America/Los_Angeles";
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

describe("creating a schedule from the main session", () => {
  it("answers with the rule and next run, without starting an executor, in the language the message was sent from", async () => {
    codex.plan = () => ({ title: "每日天气提醒", related: [], dependencies: [], resources: [], schedule: daily });
    const job = runInLocale("zh-CN", () => submit("每天早上8点帮我查天气，提醒我要不要带伞"));
    await tick();
    const row = tasks.view(tasks.get(job.id)!);
    expect(row.status).toBe("completed");
    expect(row.result).toContain("已创建定时任务「每日天气提醒」：每天 08:00");
    expect(row.result).toContain("每次会做：查旧金山今天的天气");
    expect(codex.startedTurns).toHaveLength(0);
    const [s] = schedules();
    expect(s).toMatchObject({
      title: "每日天气提醒",
      status: "active",
      run_count: 0,
      source_task_id: job.id,
      timezone: "America/Los_Angeles",
    });
    expect(s!.next_run_at).toBeGreaterThan(Date.now());
    // The dispatcher was told the time and zone to resolve "明早" against.
    const payload = JSON.parse(codex.prompts[0]!.split("\n").findLast((l) => l.startsWith("{"))!);
    expect(payload.now).toMatch(/^\d{4}-\d{2}-\d{2} [A-Z][a-z]{2} \d{2}:\d{2}$/);
    expect(payload.timezone).toBe("America/Los_Angeles");
  });

  it("asks the dispatcher again when its schedule cannot be used", async () => {
    let n = 0;
    codex.plan = () =>
      ++n === 1
        ? {
            title: "提醒",
            related: [],
            dependencies: [],
            resources: [],
            schedule: { kind: "daily", at: "8点", instruction: "x" },
          }
        : { title: "提醒", related: [], dependencies: [], resources: [], schedule: { ...daily } };
    submit("每天8点提醒我");
    await tick();
    expect(codex.prompts[1]).toContain("schedule.at must be HH:MM");
    expect(schedules()).toHaveLength(1);
  });

  it("runs now too when asked, and says so at the start", async () => {
    codex.plan = () => ({
      title: "价格监控",
      related: [],
      dependencies: [],
      resources: ["browser"],
      schedule: { kind: "interval", everyMinutes: 120, instruction: "查一下价格", runNow: true },
    });
    const job = submit("现在查一下价格，之后每2小时看一次");
    await tick();
    expect(codex.startedTurns).toHaveLength(1);
    expect(tasks.view(tasks.get(job.id)!).description).toContain("Created a scheduled task (Every 2 hours");
    expect(schedules()[0]).toMatchObject({ status: "active", resources_json: JSON.stringify(["browser"]) });
  });

  it("caps active schedules per account", async () => {
    codex.plan = (data) => ({ title: data.message, related: [], dependencies: [], resources: [], schedule: daily });
    for (let i = 0; i < 21; i++) submit(`提醒 ${i}`);
    await new Promise((r) => setTimeout(r, 400));
    expect(schedules().filter((s) => s.status === "active")).toHaveLength(20);
    expect(db.prepare("SELECT result FROM tasks ORDER BY created_at DESC LIMIT 1").get()).toMatchObject({
      result: expect.stringContaining("the limit is 20"),
    });
  });
});

describe("running schedules", () => {
  beforeEach(async () => {
    codex.plan = () => ({ title: "每日天气提醒", related: [], dependencies: [], resources: [], schedule: daily });
    submit("每天8点查天气");
    await tick();
  });

  it("starts a due run as an already-planned task, tells the executor nobody is watching, and moves on", async () => {
    const [s] = schedules();
    due(s!.id);
    const plansBefore = codex.prompts.length;
    fire();
    await tick();
    expect(codex.prompts.length).toBe(plansBefore); // no dispatcher round
    const after = schedules()[0]!;
    expect(after).toMatchObject({ run_count: 1, status: "active" });
    expect(after.next_run_at).toBeGreaterThan(Date.now());
    const run = tasks.view(tasks.get(after.last_task_id!)!);
    expect(run).toMatchObject({
      title: "每日天气提醒",
      text: daily.instruction,
      schedule: { id: s!.id, rule: "Every day at 08:00" },
    });
    const turn = codex.startedTurns.at(-1)!;
    expect(turn.text).toContain("This is run 1 of the scheduled task");
    expect(turn.text).toContain("do not ask a question and wait");
  });

  it("keeps a run that found nothing to tell out of the feed and off the phone", async () => {
    const id = schedules()[0]!.id;
    const told: string[] = [];
    tasks.setNotifier((task) => told.push(task.id));
    const run = async (emit: (threadId: string, turnId: string) => void) => {
      due(id);
      fire();
      await tick();
      const turn = codex.startedTurns.at(-1)!;
      emit(turn.threadId, turn.turnId);
      codex.completeTurn(turn.turnId);
      await tick();
      return tasks.view(tasks.get(schedules()[0]!.last_task_id!)!);
    };
    const say = (threadId: string, turnId: string, id: string, phase: string, text: string) =>
      codex.emitNotification("item/completed", { threadId, turnId, item: { id, type: "agentMessage", phase, text } });
    expect(codex.startedTurns.length).toBe(0);
    // Said so with the marker: the note stays for the history, the marker is not shown.
    const marked = await run((th, tu) =>
      say(th, tu, "a", "final_answer", "三家都是 $79.99，没有达标。\n<!--nothing-to-report-->"),
    );
    expect(codex.startedTurns.at(-1)!.text).toContain("<!--nothing-to-report-->");
    expect(marked).toMatchObject({ status: "completed", quiet: true, result: "三家都是 $79.99，没有达标。" });
    // An empty final answer: what it said on the way is not passed off as the result.
    const empty = await run((th, tu) => {
      say(th, tu, "a", "commentary", "我会核查各商家的价格。");
      say(th, tu, "b", "final_answer", "");
    });
    expect(empty).toMatchObject({ status: "completed", quiet: true, result: null });
    // Something to tell: shown and notified as before.
    const found = await run((th, tu) => say(th, tu, "a", "final_answer", "Sweetwater 降到 $59.99。"));
    expect(found).toMatchObject({ status: "completed", quiet: false, result: "Sweetwater 降到 $59.99。" });
    expect(told).toEqual([found.id]);
  });

  it("tells the person when a watch cannot see the site: on the first blind run, the third, then once a week", async () => {
    const id = schedules()[0]!.id;
    const told: string[] = [];
    tasks.setNotifier((task) => told.push(task.id));
    const run = async (text: string) => {
      due(id);
      fire();
      await tick();
      const turn = codex.startedTurns.at(-1)!;
      codex.emitNotification("item/completed", {
        threadId: turn.threadId,
        turnId: turn.turnId,
        item: { id: "a", type: "agentMessage", phase: "final_answer", text },
      });
      codex.completeTurn(turn.turnId);
      await tick();
      return { view: tasks.view(tasks.get(schedules()[0]!.last_task_id!)!), prompt: turn.text };
    };
    const blind = "官网拒绝访问，没能查到价格；可以换一家店的链接。\n<!--could-not-check-->";
    const quiet: boolean[] = [];
    const first = await run(blind);
    expect(first.prompt).toContain("<!--could-not-check-->");
    expect(first.prompt).not.toContain("could not do the check either");
    expect(first.view).toMatchObject({ quiet: false, result: "官网拒绝访问，没能查到价格；可以换一家店的链接。" });
    quiet.push(first.view.quiet);
    const second = await run(blind);
    expect(second.prompt).toContain("The previous run could not do the check either.");
    quiet.push(second.view.quiet);
    for (let n = 3; n <= 10; n++) {
      const r = await run(blind);
      if (n === 3) expect(r.prompt).toContain("The previous 2 runs in a row could not do the check either.");
      quiet.push(r.view.quiet);
    }
    // Runs 1, 3 and 10 tell; the others stay in the history.
    expect(quiet).toEqual([false, true, false, true, true, true, true, true, true, false]);
    // Seeing the site again ends the streak: the next blind run tells at once.
    await run("三家都是 $79.99，没有达标。\n<!--nothing-to-report-->");
    expect((await run(blind)).view.quiet).toBe(false);
    expect(told.length).toBe(4);
  });

  it("does not stack runs while the previous one is still going, and gives the next run the previous result", async () => {
    const id = schedules()[0]!.id;
    due(id);
    fire();
    await tick();
    const first = schedules()[0]!.last_task_id!;
    due(id);
    fire();
    await tick();
    expect(schedules()[0]).toMatchObject({ run_count: 1, last_task_id: first });
    codex.completeTurn(codex.startedTurns.at(-1)!.turnId);
    await tick();
    due(id);
    fire();
    await tick();
    const second = schedules()[0]!;
    expect(second.run_count).toBe(2);
    expect(codex.startedTurns.at(-1)!.text).toContain("This is run 2 of the scheduled task");
    expect(codex.startedTurns.at(-1)!.text).toContain("the previous run's result");
    expect(JSON.parse(tasks.get(second.last_task_id!)!.plan_json!).related).toEqual([first]);
  });

  it("finishes a one-off after its run and a counted rule after its last", async () => {
    db.prepare("UPDATE schedules SET spec_json=? WHERE id=?").run(
      JSON.stringify({ kind: "once", at: "08:00", date: "2026-01-01" }),
      schedules()[0]!.id,
    );
    due(schedules()[0]!.id);
    fire();
    await tick();
    expect(schedules()[0]).toMatchObject({ status: "done", next_run_at: null, run_count: 1 });
  });

  it("pauses, resumes and cancels by asking, and from the schedules page", async () => {
    const id = schedules()[0]!.id;
    codex.plan = (data) => ({
      title: "暂停天气",
      related: [],
      dependencies: [],
      resources: [],
      scheduleAction: { id: data.existingSchedules![0]!.id, action: "pause" },
    });
    const pause = submit("先暂停天气提醒");
    await tick();
    expect(tasks.get(pause.id)).toMatchObject({
      status: "completed",
      result: expect.stringContaining('Paused the scheduled task "每日天气提醒"'),
    });
    expect(schedules()[0]!.status).toBe("paused");
    due(id);
    fire();
    await tick();
    expect(schedules()[0]!.run_count).toBe(0); // paused schedules do not run

    expect(tasks.changeSchedule(id, "owner_1", "resume").schedule).toMatchObject({
      status: "active",
      nextRunText: expect.stringMatching(/^\w{3}, \w{3} \d+, 08:00$/),
    });
    expect(() => tasks.changeSchedule(id, "someone_else", "pause")).toThrow(ScheduleNotFoundError);
    expect(() => tasks.changeSchedule(id, "someone_else", "pause")).toThrow("Scheduled task not found");
    expect(tasks.changeSchedule(id, "owner_1", "cancel")).toMatchObject({
      schedule: null,
      message: expect.stringContaining("Cancelled"),
    });
    expect(schedules()).toHaveLength(0);
  });

  it("changes a schedule in place by asking: same schedule, new times, its runs counted afresh", async () => {
    const before = schedules()[0]!;
    db.prepare("UPDATE schedules SET run_count=3 WHERE id=?").run(before.id);
    codex.plan = (data) => ({
      title: "天气提醒（早晚）",
      related: [],
      dependencies: [],
      resources: [],
      scheduleAction: { id: data.existingSchedules![0]!.id, action: "update" },
      schedule: { kind: "daily", times: ["07:30", "18:00"], instruction: daily.instruction },
    });
    const change = submit("天气提醒改成早上7点半和晚上6点各一次");
    await tick();
    expect(tasks.get(change.id)).toMatchObject({
      status: "completed",
      result: expect.stringContaining('Updated the scheduled task "天气提醒（早晚）": Every day at 07:30, 18:00'),
    });
    expect(codex.startedTurns).toHaveLength(0);
    const [after] = schedules();
    expect(after).toMatchObject({ id: before.id, title: "天气提醒（早晚）", status: "active", run_count: 0 });
    expect(JSON.parse(after!.spec_json as string)).toEqual({ kind: "daily", at: "07:30", times: ["07:30", "18:00"] });
    // The dispatcher saw what each existing schedule does, to keep it when only the time changes.
    expect(
      JSON.parse(
        codex.prompts
          .at(-1)!
          .split("\n")
          .findLast((l) => l.startsWith("{"))!,
      ).existingSchedules[0],
    ).toMatchObject({ id: before.id, instruction: daily.instruction });
  });

  it("refuses a change without the new rule, and does both when one message cancels a schedule and sets up another", async () => {
    const before = schedules()[0]!;
    codex.plan = (data) => ({
      title: "改天气",
      related: [],
      dependencies: [],
      resources: [],
      scheduleAction: { id: data.existingSchedules![0]!.id, action: "update" },
    });
    const vague = submit("天气提醒改一下");
    await tick();
    await tick();
    expect(tasks.get(vague.id)?.status).toBe("planning_failed");
    expect(schedules()[0]).toMatchObject({ id: before.id, spec_json: before.spec_json });
    codex.plan = (data) => ({
      title: "交材料提醒",
      related: [],
      dependencies: [],
      resources: [],
      scheduleAction: { id: data.existingSchedules![0]!.id, action: "cancel" },
      schedule: { kind: "dates", dates: ["2099-10-08 09:00", "2099-10-15 14:30"], instruction: "提醒用户交材料" },
    });
    const swap = submit("不用天气提醒了，改成10月8号上午9点和15号下午两点半提醒我交材料");
    await tick();
    const result = tasks.get(swap.id)!.result!;
    expect(result).toContain('Cancelled the scheduled task "每日天气提醒"');
    expect(result).toContain('Created the scheduled task "交材料提醒": Oct 8 09:00, Oct 15 14:30 (2 times)');
    expect(schedules().map((x) => x.title)).toEqual(["交材料提醒"]);
  });

  it("edits from the page or a tool: an ended schedule with runs ahead starts again, a paused one stays paused", () => {
    const id = schedules()[0]!.id;
    expect(tasks.updateScheduleFor("someone_else", { id, title: "x" })).toEqual({
      ok: false,
      error: "Scheduled task not found",
      code: "not_found",
    });
    expect(tasks.updateScheduleFor("owner_1", { id, title: "  " })).toEqual({
      ok: false,
      error: "title must not be empty",
    });
    expect(tasks.updateScheduleFor("owner_1", { id, schedule: { kind: "daily", at: "25:00" } })).toMatchObject({
      ok: false,
      error: expect.stringContaining("HH:MM"),
    });
    db.prepare("UPDATE schedules SET status='done',next_run_at=NULL WHERE id=?").run(id);
    const revived = tasks.updateScheduleFor("owner_1", {
      id,
      schedule: { kind: "weekly", at: "09:00", weekdays: [2] },
      needsBrowser: false,
    });
    expect(revived).toMatchObject({
      ok: true,
      schedule: { status: "active", rule: "Every Tue at 09:00", needsBrowser: false, spec: { kind: "weekly" } },
    });
    tasks.changeSchedule(id, "owner_1", "pause");
    const renamed = tasks.updateScheduleFor("owner_1", {
      id,
      instruction: "查天气和空气质量",
      schedule: { kind: "daily", times: ["08:00", "12:00"] },
    });
    expect(renamed).toMatchObject({
      ok: true,
      message: expect.stringContaining("It's paused for now"),
      schedule: { status: "paused", instruction: "查天气和空气质量", rule: "Every day at 08:00, 12:00" },
    });
  });

  it("runs once on demand without changing the regular time", async () => {
    const before = schedules()[0]!;
    const { task, schedule } = tasks.runScheduleNow(before.id, "owner_1");
    expect(task.schedule).toMatchObject({ id: before.id });
    expect(schedule).toMatchObject({ runCount: 1, nextRunAt: before.next_run_at });
    expect(() => tasks.runScheduleNow(before.id, "owner_1")).toThrow("The last run hasn't finished yet");
    expect(tasks.listSchedules("owner_1")).toMatchObject([
      { title: "每日天气提醒", rule: "Every day at 08:00", status: "active", lastTask: { id: task.id } },
    ]);
    expect(tasks.listSchedules("someone_else")).toEqual([]);
  });

  it("pauses itself after three runs in a row end unfinished, says so on that run, and counts afresh once resumed", async () => {
    const id = schedules()[0]!.id;
    const told: Array<{ status: string; schedule?: { autoPaused?: number } | null }> = [];
    tasks.setNotifier((task) => told.push(task));
    const run = async (status: string) => {
      due(id);
      fire();
      await tick();
      codex.completeTurn(codex.startedTurns.at(-1)!.turnId, status);
      await tick();
    };
    const mark = () => tasks.listSchedules("owner_1")[0]!;
    // A finished run in between starts the count again.
    await run("failed");
    await run("failed");
    expect(mark()).toMatchObject({ status: "active", failures: 2, pausedFor: null });
    await run("completed");
    expect(mark()).toMatchObject({ status: "active", failures: 0 });
    await run("failed");
    await run("failed");
    expect(told.every((n) => !n.schedule?.autoPaused)).toBe(true);
    await run("failed");
    expect(mark()).toMatchObject({ status: "paused", failures: 3, pausedFor: "failures", runCount: 6 });
    expect(told.at(-1)).toMatchObject({ status: "failed", schedule: { autoPaused: 3 } });
    // Paused: nothing more starts, nothing more is used.
    const turns = codex.startedTurns.length;
    due(id);
    fire();
    await tick();
    expect(codex.startedTurns.length).toBe(turns);
    // Resumed by the person: the earlier runs no longer count, and the mark is gone.
    tasks.changeSchedule(id, "owner_1", "resume");
    expect(mark()).toMatchObject({ status: "active", failures: 0, pausedFor: null });
    await run("failed");
    expect(mark()).toMatchObject({ status: "active", failures: 1, pausedFor: null });
  });
});
