import { it, expect, vi } from "vitest";
import path from "node:path";
import { startHarness } from "../helpers/harness.js";
import { MemberModelGateway } from "../../src/control/memberModelGateway.js";
import {
  SCHEDULE_POLICY,
  ScheduleGateway,
  scheduleMcpServers,
  scheduleThreadServers,
} from "../../src/control/scheduleTool.js";
import { memberConfig } from "../../src/control/tenants.js";
import { codexRequirementsToml } from "../../src/control/sandbox/seed.js";

it("gives every account a schedule tool that creates and manages its own schedules, outside any conversation", async () => {
  const h = await startHarness();
  const cfg = { ...h.ctx.cfg, memberModelPort: 0 };
  const asked: string[] = [];
  const schedule = new ScheduleGateway({
    port: 0,
    log: h.ctx.log,
    tasksFor: async (id) => (asked.push(id), h.ctx.tasks),
  });
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, schedule);
  await gateway.start();
  try {
    const owner = { ...cfg, runtimeUserId: "owner_1", dataDir: path.join(h.dataDir, "owner-runtime") };
    schedule.provision(owner);
    // A member never inherits the owner's tool: the gateway gives it one of its own.
    expect(memberConfig(owner, "user_m", 18092).schedule).toBeUndefined();
    const member = memberConfig(owner, "user_m", 18092);
    gateway.provision(member);
    expect(member.schedule!.url).toMatch(/^http:\/\/host\.docker\.internal:0\/schedule\/[a-f0-9]{64}\/mcp$/);
    expect(member.schedule!.url).not.toBe(owner.schedule!.url);
    expect(scheduleThreadServers(member)).toEqual({ pa_schedule: { url: member.schedule!.url, tool_timeout_sec: 30 } });
    expect(scheduleMcpServers(member)).toEqual({ pa_schedule: { type: "http", url: member.schedule!.url } });
    // Codex runs a thread's MCP server only when its exact URL is in the managed policy.
    expect(codexRequirementsToml(member)).toContain(
      `[mcp_servers.pa_schedule.identity]\nurl = "${member.schedule!.url}"\n`,
    );

    const local = (url: string) =>
      url.replace(/^http:\/\/host\.docker\.internal:0/, `http://127.0.0.1:${gateway.port}`);
    const rpc = (url: string, body: unknown) =>
      fetch(local(url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect(
      (
        await rpc(member.schedule!.url.replace(/[a-f0-9]{64}/, "f".repeat(64)), {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        })
      ).status,
    ).toBe(403);
    const init = await rpc(member.schedule!.url, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    expect(init.headers.get("mcp-session-id")).toBeTruthy();
    expect((await init.json()).result).toMatchObject({
      serverInfo: { name: "pa_schedule" },
      instructions: SCHEDULE_POLICY,
    });
    expect((await rpc(member.schedule!.url, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const tools = (await (await rpc(member.schedule!.url, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json())
      .result.tools as Array<{ name: string; description: string }>;
    expect(tools.map((t) => t.name)).toEqual([
      "schedule_create",
      "schedule_list",
      "schedule_change",
      "schedule_update",
      "feed_get",
      "feed_update",
    ]);
    // The description says what the session-bound timers never could.
    expect(tools[0]!.description).toContain("not in the current conversation or session");

    const call = async (url: string, name: string, args: unknown) =>
      (
        await (
          await rpc(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } })
        ).json()
      ).result as { content: Array<{ text: string }>; isError?: boolean };
    const until = new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10);
    const created = await call(member.schedule!.url, "schedule_create", {
      title: "盯 Prime Day 扫地机价格",
      instruction: "查 Amazon 上 Ecovacs T90 Pro Omni 的价格，低于 $449 时给出价格和链接，否则一句话说明没变化",
      schedule: { kind: "daily", at: "09:00", until },
    });
    expect(created.isError).toBeUndefined();
    expect(created.content[0]!.text).toContain(
      'Created the scheduled task "盯 Prime Day 扫地机价格": Every day at 09:00',
    );
    const row = h.ctx.db
      .prepare("SELECT id,owner_id,status,resources_json,source_task_id,spec_json FROM schedules WHERE title=?")
      .get("盯 Prime Day 扫地机价格") as Record<string, string>;
    expect(row).toMatchObject({
      owner_id: "user_m",
      status: "active",
      resources_json: '["browser"]',
      source_task_id: null,
    });
    expect(JSON.parse(row.spec_json)).toMatchObject({ kind: "daily", at: "09:00", until });
    expect(created.content[0]!.text).toContain(`id: ${row.id}`);

    // Bad rules are explained, never stored.
    expect(
      (
        await call(member.schedule!.url, "schedule_create", {
          title: "x",
          instruction: "y",
          schedule: { kind: "daily" },
        })
      ).content[0]!.text,
    ).toContain("schedule.at");
    expect(
      (
        await call(member.schedule!.url, "schedule_create", {
          title: "x",
          instruction: "y",
          schedule: { kind: "interval", everyMinutes: 5 },
        })
      ).isError,
    ).toBe(true);
    expect(
      (await call(member.schedule!.url, "schedule_create", { title: "x", schedule: { kind: "daily", at: "09:00" } }))
        .content[0]!.text,
    ).toContain("instruction");
    const offline = await call(member.schedule!.url, "schedule_create", {
      title: "每周一提醒交房租",
      instruction: "提醒用户交房租",
      schedule: { kind: "weekly", at: "08:00", weekdays: [1] },
      needsBrowser: false,
    });
    expect(offline.isError).toBeUndefined();
    expect(h.ctx.db.prepare("SELECT resources_json FROM schedules WHERE title=?").get("每周一提醒交房租")).toEqual({
      resources_json: "[]",
    });

    // The gateway serves every account; it answers in the account's language, not the process's.
    h.ctx.tasks.setLocale("zh-CN");
    // Each account sees and changes only its own.
    const mine = JSON.parse((await call(member.schedule!.url, "schedule_list", {})).content[0]!.text) as Array<{
      id: string;
      title: string;
    }>;
    expect(mine.map((s) => s.title)).toEqual(expect.arrayContaining(["盯 Prime Day 扫地机价格", "每周一提醒交房租"]));
    const ownerList = (await call(owner.schedule!.url, "schedule_list", {})).content[0]!.text;
    expect(ownerList).not.toContain("扫地机");
    // An existing schedule is edited in place: the list gives the rule as it can be sent back.
    const rent = (
      mine as Array<{ id: string; title: string; schedule: Record<string, unknown>; needsBrowser: boolean }>
    ).find((s) => s.title === "每周一提醒交房租")!;
    expect(rent).toMatchObject({ schedule: { kind: "weekly", at: "08:00", weekdays: [1] }, needsBrowser: false });
    const twice = await call(member.schedule!.url, "schedule_update", {
      id: rent.id,
      schedule: { ...rent.schedule, times: ["08:00", "20:00"], weekdays: [1, 5] },
    });
    expect(twice.isError).toBeUndefined();
    expect(twice.content[0]!.text).toContain("已更新定时任务「每周一提醒交房租」：每周一、五 08:00、20:00");
    const days = [3, 9, 17].map((n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10));
    const irregular = await call(member.schedule!.url, "schedule_update", {
      id: rent.id,
      title: "交材料提醒",
      instruction: "提醒用户交材料",
      schedule: { kind: "dates", dates: [`${days[1]} 14:30`, `${days[0]} 09:00`, `${days[2]} 08:00`] },
    });
    expect(irregular.isError).toBeUndefined();
    expect(irregular.content[0]!.text).toContain("已更新定时任务「交材料提醒」");
    expect(irregular.content[0]!.text).toContain("（共 3 次）");
    expect(
      JSON.parse(
        (h.ctx.db.prepare("SELECT spec_json FROM schedules WHERE id=?").get(rent.id) as { spec_json: string })
          .spec_json,
      ),
    ).toEqual({ kind: "dates", dates: [`${days[0]} 09:00`, `${days[1]} 14:30`, `${days[2]} 08:00`] });
    expect(
      (
        await call(member.schedule!.url, "schedule_update", {
          id: rent.id,
          schedule: { kind: "dates", dates: ["2020-01-01 09:00"] },
        })
      ).content[0]!.text,
    ).toContain("这些时间都已经过去了");
    expect((await call(owner.schedule!.url, "schedule_update", { id: rent.id, title: "改别人的" })).isError).toBe(true);
    expect((await call(owner.schedule!.url, "schedule_change", { id: row.id, action: "pause" })).isError).toBe(true);
    expect(
      (await call(member.schedule!.url, "schedule_change", { id: row.id, action: "pause" })).content[0]!.text,
    ).toContain("已暂停");
    expect((await call(member.schedule!.url, "schedule_change", { id: row.id, action: "explode" })).isError).toBe(true);
    expect(
      (await call(member.schedule!.url, "schedule_change", { id: row.id, action: "cancel" })).content[0]!.text,
    ).toContain("已取消");
    expect(h.ctx.db.prepare("SELECT 1 FROM schedules WHERE id=?").get(row.id)).toBeUndefined();
    expect(
      (
        await (
          await rpc(member.schedule!.url, {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "schedule_explode", arguments: {} },
          })
        ).json()
      ).error,
    ).toBeTruthy();
    // The built-in daily feed: a task reads and changes it through the same tool, for its own account only.
    const ownerFeed = JSON.parse((await call(owner.schedule!.url, "feed_get", {})).content[0]!.text) as {
      customized: boolean;
      memory: unknown[];
    };
    expect(ownerFeed).toMatchObject({ title: "每日推送", customized: false, memory: [] });
    expect((await call(owner.schedule!.url, "schedule_list", {})).content[0]!.text).toContain("feed_get");
    const updated = await call(owner.schedule!.url, "feed_update", {
      instruction: "推送时看看 Gmail 有没有账单",
      add: [{ kind: "avoid", text: "加密货币行情" }],
    });
    expect(updated.isError).toBeUndefined();
    expect(updated.content[0]!.text).toContain("Updated the daily feed's instruction");
    expect(JSON.parse((await call(owner.schedule!.url, "feed_get", {})).content[0]!.text)).toMatchObject({
      customized: true,
      instruction: "推送时看看 Gmail 有没有账单",
      memory: [{ kind: "avoid", text: "加密货币行情", source: "user" }],
    });
    expect((await call(owner.schedule!.url, "feed_update", { add: [{ kind: "avoid" }] })).isError).toBe(true);
    const feedId = (
      h.ctx.db.prepare("SELECT id FROM schedules WHERE owner_id='owner_1' AND builtin='daily_feed'").get() as {
        id: string;
      }
    ).id;
    expect(
      (await call(owner.schedule!.url, "schedule_update", { id: feedId, title: "改名" })).content[0]!.text,
    ).toContain("feed_update");
    // The member's tool never reaches the owner's feed.
    const memberFeed = await call(member.schedule!.url, "feed_update", { instruction: "改别人的推送" });
    expect(memberFeed.isError).toBe(true);
    expect(
      h.ctx.db.prepare("SELECT instruction FROM schedules WHERE owner_id='owner_1' AND builtin='daily_feed'").get(),
    ).toEqual({ instruction: "推送时看看 Gmail 有没有账单" });
    expect(new Set(asked)).toEqual(new Set(["user_m", "owner_1"]));
  } finally {
    gateway.close();
    await h.shutdown();
  }
});

it("creates, lists, edits and removes a schedule's condition through the tool", async () => {
  const h = await startHarness();
  const cfg = { ...h.ctx.cfg, memberModelPort: 0 };
  const schedule = new ScheduleGateway({ port: 0, log: h.ctx.log, tasksFor: async () => h.ctx.tasks });
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, schedule);
  await gateway.start();
  try {
    const owner = { ...cfg, runtimeUserId: "owner_1", dataDir: path.join(h.dataDir, "owner-runtime") };
    schedule.provision(owner);
    const url = owner.schedule!.url.replace(/^http:\/\/host\.docker\.internal:0/, `http://127.0.0.1:${gateway.port}`);
    const rpc = async (body: unknown) =>
      (
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json();
    const call = async (name: string, args: unknown) =>
      (await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } })).result as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
    const tools = (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools as Array<{
      name: string;
      inputSchema: { properties: Record<string, { description?: string; properties?: Record<string, unknown> }> };
    }>;
    for (const name of ["schedule_create", "schedule_update"]) {
      const condition = tools.find((t) => t.name === name)!.inputSchema.properties.condition!;
      expect(condition.description).toContain("Exit code 0 = the condition is met");
      expect(Object.keys(condition.properties!)).toEqual(["language", "code"]);
    }
    const code =
      "curl -s https://api.example.com/price | python3 -c 'import json,sys; p=json.load(sys.stdin)[\"price\"]; print(p); sys.exit(0 if p < 449 else 1)'";
    const created = await call("schedule_create", {
      title: "盯价格",
      instruction: "Tell the user the price dropped",
      schedule: { kind: "interval", everyMinutes: 30 },
      needsBrowser: false,
      condition: { language: "bash", code },
    });
    expect(created.isError).toBeUndefined();
    expect(created.content[0]!.text).toContain("only when the condition is met");
    const id = /id: (\S+)/.exec(created.content[0]!.text)![1]!;
    expect(
      JSON.parse(
        (h.ctx.db.prepare("SELECT condition_json FROM schedules WHERE id=?").get(id) as { condition_json: string })
          .condition_json,
      ),
    ).toEqual({ language: "bash", code });
    const listed = (JSON.parse((await call("schedule_list", {})).content[0]!.text) as Array<{ id: string }>).find(
      (s) => s.id === id,
    )!;
    expect(listed).toMatchObject({ condition: { language: "bash", code }, lastCheck: null });
    expect(
      (
        await call("schedule_create", {
          title: "x",
          instruction: "y",
          schedule: { kind: "daily", at: "09:00" },
          condition: { language: "perl", code: "1" },
        })
      ).isError,
    ).toBe(true);
    const edited = await call("schedule_update", {
      id,
      condition: { language: "python", code: "import sys; sys.exit(1)" },
    });
    expect(edited.isError).toBeUndefined();
    expect(
      JSON.parse(
        (h.ctx.db.prepare("SELECT condition_json FROM schedules WHERE id=?").get(id) as { condition_json: string })
          .condition_json,
      ),
    ).toEqual({ language: "python", code: "import sys; sys.exit(1)" });
    expect((await call("schedule_update", { id, condition: null })).isError).toBeUndefined();
    expect(h.ctx.db.prepare("SELECT condition_json FROM schedules WHERE id=?").get(id)).toEqual({
      condition_json: null,
    });
    // A schedule without a condition lists no condition fields.
    expect(
      (JSON.parse((await call("schedule_list", {})).content[0]!.text) as Array<{ id: string }>).find(
        (s) => s.id === id,
      ),
    ).not.toHaveProperty("condition");
  } finally {
    gateway.close();
    await h.shutdown();
  }
});
