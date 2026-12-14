import { test, expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { makeConversation, mockConsole, mockTaskList } from "./mock-api";
import type { Task } from "../../src/ui/src/types";
import fs from "node:fs";
import { HTML_PREVIEW_CSP, htmlPreviewDocument } from "../../src/control/documents/html";
import { openWorkspace } from "./open-workspace";
function task(n: number, status = "running"): Task {
  return {
    id: `task-${n}`,
    revision: 1,
    title: `任务 ${n}`,
    text: `请求 ${n}`,
    conversationId: `child-${n}`,
    status,
    result: null,
    error: null,
    attachments: [],
    relatedTaskId: null,
    dependencies: [],
    approvals: 0,
    createdAt: 1000 + n,
    completedAt: null,
  };
}
async function setup(page: Page, rows: Task[] = [], nextBefore: number | null = null) {
  const conversations = [
    makeConversation("old", "保留的旧会话"),
    ...rows.map((t) => makeConversation(t.conversationId, t.title)),
  ];
  await mockConsole(page, { conversations });
  const bodies: Array<Record<string, any>> = [];
  const stops: string[] = [];
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: rows, nextBefore } }));
  await mockTaskList(page, () => rows);
  await page.route("**/api/tasks", async (r) => {
    const body = r.request().postDataJSON();
    bodies.push(body);
    const t = {
      ...task(rows.length + 1),
      text: body.text,
      attachments: body.attachments,
      relatedTaskId: body.relatedTaskId,
    };
    rows.push(t);
    conversations.push(makeConversation(t.conversationId, t.title));
    await r.fulfill({ status: 202, json: { task: t, duplicate: false } });
  });
  await page.route("**/api/tasks/*/stop", async (r) => {
    const id = new URL(r.request().url()).pathname.split("/")[3]!;
    stops.push(id);
    const t = rows.find((t) => t.id === id)!;
    Object.assign(t, { status: "interrupted", completedAt: Date.now(), revision: t.revision + 1 });
    await r.fulfill({ json: { ok: true } });
  });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "主会话", exact: true })).toBeVisible();
  return { rows, bodies, stops };
}
/** A real touch tap on touch devices: a mouse click would hide tap-only failures (WebKit drops the click of a prevented press). */
const press = (info: TestInfo, target: Locator, position?: { x: number; y: number }) =>
  info.project.use.hasTouch ? target.tap({ position }) : target.click({ position });
// Sent once the server's task has taken the place of the message shown at once.
const send = async (page: Page, text: string) => {
  await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");
  await expect(page.locator(".task-entry.outgoing")).toHaveCount(0);
};
test("a YouTube or Bilibili link in a result plays in place on a computer, and opens in the browser or app on a phone", async ({
  page,
}, info) => {
  const players: string[] = [];
  for (const host of ["https://www.youtube-nocookie.com/**", "https://player.bilibili.com/**"]) {
    await page.route(host, (r) => {
      players.push(r.request().url());
      return r.fulfill({
        contentType: "text/html",
        body: "<body style='margin:0;background:#222;color:#fff'>player</body>",
      });
    });
  }
  await page
    .context()
    .route(/^https:\/\/www\.(youtube|bilibili)\.com\//, (r) =>
      r.fulfill({ contentType: "text/html", body: "video page" }),
    );
  const result =
    "找到两个讲解：\n\n- [3Blue1Brown 讲神经网络](https://www.youtube.com/watch?v=aircAruvnKk&t=90)\n- https://www.bilibili.com/video/BV1bx411c7ux/?p=2\n\n代码里的 `https://youtu.be/dQw4w9WgXcQ` 不算。";
  await setup(page, [{ ...task(1, "completed"), result, completedAt: Date.now() }]);
  const videos = page.getByTestId("message-videos");
  if (info.project.name.startsWith("mobile")) {
    // On a phone: no player in the page, a card per video that opens its page in a new tab (the browser, or the app).
    await expect(videos.locator("iframe")).toHaveCount(0);
    const cards = videos.locator("a.video-link");
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0)).toHaveAttribute("href", "https://www.youtube.com/watch?v=aircAruvnKk&t=90s");
    await expect(cards.nth(0)).toHaveAttribute("target", "_blank");
    await expect(cards.nth(0)).toContainText("3Blue1Brown 讲神经网络");
    await expect(cards.nth(0)).toContainText("在 YouTube 打开");
    await expect(cards.nth(1)).toHaveAttribute("href", "https://www.bilibili.com/video/BV1bx411c7ux/?p=2");
    await expect(cards.nth(1)).toContainText("在 B 站 打开");
    const [tab] = await Promise.all([page.context().waitForEvent("page"), cards.nth(0).click()]);
    await expect.poll(() => tab.url()).toBe("https://www.youtube.com/watch?v=aircAruvnKk&t=90s");
    await tab.close();
    // The link in the text does the same instead of going to the sandbox browser.
    const [tab2] = await Promise.all([
      page.context().waitForEvent("page"),
      page.locator(".markdown").getByRole("link", { name: "3Blue1Brown 讲神经网络", exact: true }).click(),
    ]);
    await expect.poll(() => tab2.url()).toBe("https://www.youtube.com/watch?v=aircAruvnKk&t=90");
    await tab2.close();
    expect(players).toEqual([]);
  } else {
    const frames = videos.locator("iframe");
    await expect(frames).toHaveCount(2);
    await expect(frames.nth(0)).toHaveAttribute(
      "src",
      "https://www.youtube-nocookie.com/embed/aircAruvnKk?rel=0&playsinline=1&start=90",
    );
    await expect(frames.nth(0)).toHaveAttribute("title", "YouTube 视频：3Blue1Brown 讲神经网络");
    await expect(frames.nth(1)).toHaveAttribute(
      "src",
      "https://player.bilibili.com/player.html?bvid=BV1bx411c7ux&page=2&autoplay=0&high_quality=1",
    );
    await expect(frames.nth(0)).toHaveAttribute("sandbox", "allow-scripts allow-same-origin allow-presentation");
    // The players load, at 16:9, inside the message.
    await expect.poll(() => players.length).toBeGreaterThanOrEqual(1);
    const box = (await frames.nth(0).boundingBox())!;
    expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.02);
    // The link itself opens the page in the device browser.
    await expect(page.getByRole("link", { name: "3Blue1Brown 讲神经网络" })).toHaveAttribute(
      "href",
      "https://www.youtube.com/watch?v=aircAruvnKk&t=90",
    );
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await videos.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("main-videos.png") });
});
test("MP4 attachments and results preview directly in the main inbox", async ({ page }, info) => {
  const path = "/home/gem/workspace/uploads/demo.mp4";
  const row = {
    ...task(1, "completed"),
    attachments: [{ name: "demo.mp4", path, kind: "file" as const, size: 3641 }],
    result: `结果见 [视频结果](${path})。`,
    completedAt: Date.now(),
  };
  await page.route("**/api/documents/media**", (r) =>
    r.fulfill({ contentType: "video/mp4", body: fs.readFileSync(new URL("../fixtures/preview.mp4", import.meta.url)) }),
  );
  await setup(page, [row]);
  for (const label of ["预览 demo.mp4", "预览 视频结果"]) {
    await page.getByRole("button", { name: label, exact: true }).click();
    const video = page.getByTestId("file-preview-video");
    await expect.poll(() => video.evaluate((n) => (n as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId("file-preview-download")).toHaveAttribute(
      "href",
      `/api/files/download?path=${encodeURIComponent(path)}`,
    );
    await page.screenshot({ path: info.outputPath("main-mp4.png") });
    await page.getByRole("button", { name: "关闭预览" }).click();
  }
});
test("task list shares live statuses, opens each task, preserves draft and returns to the list", async ({
  page,
}, info) => {
  const pending = { ...task(1, "needs_input"), clarification: "请补充出行日期" };
  const { rows } = await setup(page, [
    pending,
    task(2),
    { ...task(3, "completed"), result: "Done", completedAt: Date.now() },
    { ...task(4, "merged"), mergedInto: "task-2" },
  ]);
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("保留草稿");
  const openList = async () => {
    if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
    await page.locator(".sidebar").getByRole("button", { name: "任务列表", exact: true }).click();
  };
  const mainHeader = await page.locator(".task-chat .chat-head").boundingBox();
  await openList();
  await expect(page.getByRole("heading", { name: "任务列表", exact: true })).toBeVisible();
  if (info.project.name.startsWith("mobile")) {
    for (const width of [390, 360]) {
      await page.setViewportSize({ width, height: 844 });
      const header = await page.locator(".task-list-page > .chat-head").boundingBox();
      const menu = await page.getByRole("button", { name: "打开导航" }).boundingBox();
      const title = await page.locator(".task-list-page h2").boundingBox();
      const first = await page.locator(".task-list-item").first().boundingBox();
      expect(header!.height).toBe(mainHeader!.height);
      expect(menu!.y).toBeGreaterThanOrEqual(header!.y);
      expect(menu!.y + menu!.height).toBeLessThanOrEqual(header!.y + header!.height);
      expect(title!.x).toBeGreaterThanOrEqual(menu!.x + menu!.width);
      expect(first!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
    }
  }
  await expect(page.locator(".task-list-item")).toHaveCount(3);
  const row = page.locator('.task-list [data-task-id="task-2"]');
  await expect(row).toContainText("进行中");
  Object.assign(rows[1]!, { status: "completed", result: "Updated", completedAt: Date.now() + 1, revision: 2 });
  await expect(row).toContainText("已完成");
  await page.getByRole("button", { name: "打开任务：任务 2", exact: true }).click();
  await expect(page.locator(".task-detail")).toBeVisible();
  await expect(page.locator(".task-detail h2")).toHaveText("任务 2");
  await page.getByRole("button", { name: "← 返回任务列表" }).click();
  await expect(row).toBeVisible();
  Object.assign(rows[0]!, { status: "failed", clarification: null, error: "Failed", revision: 2 });
  await expect(page.locator('.task-list [data-task-id="task-1"]')).toContainText("执行失败");
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("task-list.png") });
  if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
  await page.locator(".sidebar").getByRole("button", { name: "主会话", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("保留草稿");
});
test("task list loads the next page as its end scrolls into view and keeps it across live updates", async ({
  page,
}, info) => {
  const rows = Array.from({ length: 45 }, (_, i) => ({
    ...task(i + 1, "completed"),
    result: "Done",
    completedAt: 10_000 + i,
  }));
  await setup(page, rows);
  if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
  await page.locator(".sidebar").getByRole("button", { name: "任务列表", exact: true }).click();
  const list = page.locator(".task-list-page");
  await expect(list.locator(".task-list-sub")).toContainText("45 项任务");
  await expect(list.getByRole("button", { name: /^已完成\s*45$/ })).toBeVisible();
  await expect(list.locator(".task-list-item")).toHaveCount(30);
  await list.locator(".task-list-item").last().scrollIntoViewIfNeeded();
  await expect(list.locator(".task-list-item")).toHaveCount(45);
  await expect(list.getByText("没有更多了")).toBeVisible();
  // A live change re-reads the whole loaded range, not just the first page.
  Object.assign(rows[0]!, { status: "failed", error: "Failed", revision: 2 });
  await expect(list.locator('[data-task-id="task-1"]')).toContainText("执行失败");
  await expect(list.getByRole("button", { name: /^失败·停止\s*1$/ })).toBeVisible();
  await expect(list.locator(".task-list-item")).toHaveCount(45);
});
test("task list groups by turn, running and date, and filters by status and text", async ({ page }, info) => {
  const day = 86_400_000,
    noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const done = (n: number, at: number, extra: Partial<Task> = {}) => ({
    ...task(n, "completed"),
    result: "Done",
    createdAt: at - 60_000,
    completedAt: at,
    ...extra,
  });
  await setup(page, [
    { ...task(1, "needs_input"), clarification: "请补充出行日期", createdAt: noon.getTime() - 3 * day },
    { ...task(2), createdAt: noon.getTime() - day },
    done(3, noon.getTime(), { title: "订东京机票" }),
    { ...done(4, noon.getTime() - day), status: "failed", error: "Failed" },
    done(5, noon.getTime() - 40 * day, { schedule: { id: "s1", title: "每日账单检查", rule: "每天 9:00" } }),
  ]);
  if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
  await page.locator(".sidebar").getByRole("button", { name: "任务列表", exact: true }).click();
  const list = page.locator(".task-list-page"),
    heads = list.locator(".task-group-head");
  await expect(heads).toHaveCount(5);
  expect(await list.locator(".task-group").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")))).toEqual([
    "轮到你",
    "进行中",
    "今天",
    "昨天",
    expect.stringMatching(/月$/),
  ]);
  await expect(list.locator('.task-group[data-group="attention"] [data-task-id="task-1"]')).toBeVisible();
  await expect(list.locator('[data-task-id="task-5"] .task-tag')).toHaveText("定时");
  const filter = (name: string) =>
    page.getByRole("group", { name: "按状态筛选" }).getByRole("button", { name: new RegExp(`^${name}`) });
  await expect(filter("轮到你")).toContainText("1");
  await filter("已完成").click();
  await expect(filter("已完成")).toHaveAttribute("aria-pressed", "true");
  await expect(list.locator(".task-list-item")).toHaveCount(2);
  await expect(heads.first()).toHaveText(/今天/);
  await filter("失败·停止").click();
  await expect(list.locator(".task-list-item")).toHaveCount(1);
  await expect(list.locator('[data-task-id="task-4"]')).toBeVisible();
  await filter("全部").click();
  await page.getByRole("searchbox", { name: "搜索任务" }).fill("账单");
  await expect(list.locator(".task-list-item")).toHaveCount(1);
  await expect(list.locator('[data-task-id="task-5"]')).toBeVisible();
  await page.getByRole("searchbox", { name: "搜索任务" }).fill("不存在的任务");
  await expect(page.getByRole("heading", { name: "没有符合条件的任务" })).toBeVisible();
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "清除筛选" }).click();
  await expect(list.locator(".task-list-item")).toHaveCount(5);
  await expect(page.getByRole("searchbox", { name: "搜索任务" })).toHaveValue("");
  await page.screenshot({ path: info.outputPath("task-list-groups.png") });
});
test("one inbox accepts parallel messages, folds progress, reports completion order and survives reload", async ({
  page,
}, info) => {
  const { rows, bodies } = await setup(page);
  await expect(page.locator(".chat-head").getByRole("button", { name: "工作区", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /新建会话/ })).toHaveCount(0);
  await send(page, "写报告");
  await send(page, "另外计算数字");
  await send(page, "再做图片");
  expect(bodies).toHaveLength(3);
  await expect(page.locator(".task-progress")).toHaveCount(3);
  await expect(page.locator(".task-report")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toBeEnabled();
  Object.assign(rows[1]!, { status: "completed", result: "数字结果 B", completedAt: 2000, revision: 2 });
  Object.assign(rows[0]!, { status: "completed", result: "报告结果 A", completedAt: 3000, revision: 2 });
  await expect(page.locator(".task-report .bubble")).toHaveText(["数字结果 B", "报告结果 A"]);
  await page.reload();
  await expect(page.locator(".task-report")).toHaveCount(2);
  await expect(page.locator(".task-progress")).toHaveCount(1);
  const heading = await page.locator(".task-report-heading").first().boundingBox();
  const bubble = await page.locator(".task-report .bubble").first().boundingBox();
  expect(bubble!.y).toBeGreaterThanOrEqual(heading!.y + heading!.height);
  const short = await page.locator(".task-entry .msg.user p").first().boundingBox();
  expect(short!.height).toBeLessThan(40);
  await page.screenshot({
    path: `test-results/artifacts/pa-main-tasks/${info.project.name}-main.png`,
    animations: "disabled",
  });
});
test("per-task stop and natural followup never stop other tasks", async ({ page }) => {
  const { rows, bodies, stops } = await setup(page, [task(1), task(2)]);
  await page.locator('.task-entry[data-task-id="task-1"]').getByRole("button", { name: "停止该任务" }).click();
  await expect(page.locator(".task-progress")).toHaveCount(1);
  expect(stops).toEqual(["task-1"]);
  expect(rows[1]!.status).toBe("running");
  await expect(page.getByRole("button", { name: "补充此任务" })).toHaveCount(0);
  await send(page, "接着做第二部分");
  expect(bodies[0]?.relatedTaskId).toBeNull();
});
test("attachments and drafts survive config and task details without a history entry", async ({ page }, info) => {
  await setup(page, [task(1)]);
  await page.route("**/api/sandbox/upload", (r) =>
    r.fulfill({ json: { path: "/home/gem/workspace/uploads/a.txt", name: "a.txt", kind: "file" } }),
  );
  const chooser = page.waitForEvent("filechooser");
  await page.locator(".file-button").click();
  await (await chooser).setFiles({ name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hello") });
  await expect(page.locator(".composer .chips")).toContainText("a.txt");
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("保留草稿");
  if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
  const nav = page.locator(".sidebar");
  await nav.getByRole("button", { name: "配置", exact: true }).click();
  await expect(page.getByRole("heading", { name: "配置", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "← 返回会话" }).click();
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("保留草稿");
  await expect(page.locator(".composer .chips")).toContainText("a.txt");
  await expect(page.getByRole("button", { name: /^历史(记录)?$/ })).toHaveCount(0);
  await expect(page.locator(".bottom-nav")).toHaveCount(0);
  await page.getByRole("button", { name: "展开任务：任务 1" }).click();
  await expect(page.locator(".task-detail")).toBeVisible();
  await expect(
    page.locator(".task-detail .chat-head").getByRole("button", { name: "工作区", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".task-detail .composer")).toHaveCount(0);
  await page.getByRole("button", { name: "← 返回主会话" }).click();
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("保留草稿");
});
test("failed submit preserves payload and idempotency key, details stay folded and fit mobile", async ({
  page,
}, info) => {
  const pending = task(1);
  pending.approvals = 1;
  await setup(page, [pending]);
  await expect(page.locator(".task-summary")).toContainText("需要你确认");
  const keys: string[] = [];
  let fail = true;
  await page.route("**/api/tasks", async (r) => {
    keys.push(r.request().postDataJSON().clientMessageId);
    if (fail) {
      fail = false;
      await r.fulfill({ status: 503, json: { message: "暂时失败" } });
    } else await r.fallback();
  });
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("重试消息");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  // On screen at once, the composer free; a failure is marked on the message, which keeps everything.
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");
  const outgoing = page.locator(".task-entry.outgoing");
  await expect(outgoing).toContainText("重试消息");
  await expect(outgoing.getByRole("alert")).toContainText("暂时失败");
  await expect(outgoing).toContainText("未发送");
  await outgoing.getByRole("button", { name: "重试" }).click();
  await expect(page.locator(".task-entry")).toHaveCount(2);
  await expect(page.locator(".task-entry.outgoing")).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
  for (const width of info.project.name.startsWith("mobile") ? [390, 360] : [1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1);
    const box = await page.locator(".composer").boundingBox();
    expect(box!.height).toBeLessThan(220);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);
    expect(
      await page
        .locator(".task-progress.active .task-progress-label")
        .first()
        .evaluate((el) => getComputedStyle(el).animationName),
    ).toBe("none");
  }
  await page.getByRole("button", { name: "展开任务：任务 1" }).click();
  await expect(page.locator(".task-detail")).toBeVisible();
  await expect(
    page.locator(".task-detail .chat-head").getByRole("button", { name: "工作区", exact: true }),
  ).toHaveCount(0);
  const box = await page.locator(".task-detail .chat-scroll").boundingBox();
  expect(box!.height).toBeGreaterThan(400);
});

test("related supplement joins the original task, with one running indicator and one final report", async ({
  page,
}, info) => {
  const parent = task(1);
  parent.title = "带娃三天行程";
  const { rows } = await setup(page, [parent]);
  await send(page, "我民宿住在902 links way，帮我也找好餐厅推荐");
  Object.assign(rows[1]!, {
    mergedInto: parent.id,
    mergedTitle: parent.title,
    conversationId: parent.conversationId,
    status: "merged",
    revision: 2,
  });
  await expect(page.locator(".task-supplement")).toContainText("已补充到：带娃三天行程");
  await expect(page.locator('.task-entry[data-task-id="task-1"] .task-progress')).toHaveCount(0);
  await expect(page.locator('.task-entry[data-task-id="task-2"] .task-progress')).toContainText(parent.title);
  await expect(page.locator(".task-progress")).toHaveCount(1);
  await expect(page.locator(".chat-sub .turn-pill")).toHaveText(["1 件在办"]);
  await page.locator(".task-supplement button").click();
  await expect(page.locator(".task-detail")).toBeVisible();
  await expect(
    page.locator(".task-detail .chat-head").getByRole("button", { name: "工作区", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "← 返回主会话" }).click();
  await page.reload();
  await expect(page.locator(".task-progress")).toHaveCount(1);
  await expect(page.locator('.task-entry[data-task-id="task-2"] .task-progress')).toContainText(parent.title);
  await send(page, "另外帮我写邮件");
  await send(page, "行程里再加一个休息点");
  Object.assign(rows[3]!, {
    mergedInto: parent.id,
    mergedTitle: parent.title,
    conversationId: parent.conversationId,
    status: "merged",
    revision: 2,
  });
  await expect(page.locator('.task-entry[data-task-id="task-2"] .task-progress')).toHaveCount(0);
  await expect(page.locator('.task-entry[data-task-id="task-4"] .task-progress')).toContainText(parent.title);
  await expect(page.locator('.task-entry[data-task-id="task-3"] .task-progress')).toHaveCount(1);
  await page
    .locator('.task-entry[data-task-id="task-4"]')
    .getByRole("button", { name: `引用任务：${parent.title}` })
    .click();
  await expect(page.locator(".task-reference")).toContainText(parent.title);
  Object.assign(rows[0]!, {
    status: "completed",
    result: "包含民宿附近餐厅推荐的完整行程",
    revision: 3,
    completedAt: Date.now(),
  });
  await expect(page.locator(".task-report")).toHaveCount(1);
  await expect(page.locator(".task-progress")).toHaveCount(1);
  await expect(page.locator('.task-entry[data-task-id="task-3"] .task-progress')).toHaveCount(1);
  await expect(page.locator(".task-report .bubble")).toContainText("餐厅推荐");
  for (const width of info.project.name.startsWith("mobile") ? [390, 360] : [1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await page.screenshot({
    path: `test-results/artifacts/pa-remove-history/${info.project.name}-supplement.png`,
    animations: "disabled",
  });
});

test("a working task's card shows what its executor said last, replacing the earlier word, through polls and reload", async ({
  page,
}, info) => {
  const said = ["我会检查手机是否支持应用双开，再配置第二个小红书。", "手机自带**双开**功能，正在打开设置。"];
  const pending = { ...task(1, "waiting"), description: "派单器的旧说明不再显示" };
  const { rows } = await setup(page, [pending]);
  await expect(page.locator(".task-intro")).toHaveCount(0);
  Object.assign(rows[0]!, { status: "running", revision: 2, messages: [said[0]] });
  await expect(page.locator(".task-messages")).toHaveText(said[0]!);
  Object.assign(rows[0]!, { revision: 3, messages: said });
  await expect(page.locator(".task-messages strong")).toHaveText("双开");
  await expect(page.locator(".task-messages > *")).toHaveCount(1);
  await expect(page.getByText(said[0]!)).toHaveCount(0);
  await expect(page.getByText("派单器的旧说明不再显示")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".task-messages > *")).toHaveCount(1);
  await expect(page.locator(".task-messages strong")).toHaveText("双开");
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({
    path: `test-results/artifacts/pa-task-messages/${info.project.name}.png`,
    animations: "disabled",
  });
  Object.assign(rows[0]!, {
    status: "completed",
    result: "双开已配置",
    messages: [],
    revision: 4,
    completedAt: Date.now(),
  });
  await expect(page.locator(".task-messages")).toHaveCount(0);
  await expect(page.locator(".task-report")).toHaveCount(1);
});

test("clarification stays inline, answers target the right task and unrelated work stays available", async ({
  page,
}, info) => {
  const first = task(1, "needs_input"),
    second = task(2, "needs_input"),
    working = task(3);
  first.clarification = "想从哪里出发、去哪里，哪天出行？";
  second.clarification = "这份演示要介绍哪个产品？";
  const { bodies, rows } = await setup(page, [first, second, working]);
  await expect(page.locator(".chat-sub .turn-pill")).toHaveText(["2 件等你补充", "1 件在办"]);
  await expect(page.locator(".task-question")).toHaveCount(2);
  await page.reload();
  const question = page.locator('.task-entry[data-task-id="task-2"] .task-question');
  await expect(question).toContainText(second.clarification);
  await expect(question).toHaveAttribute("role", "status");
  await expect(question).toContainText("需要你补充");
  await expect(question).toContainText("直接在下方输入回复即可");
  await expect(page.getByRole("button", { name: /回答问题|补充此任务|继续此任务|补充任务/ })).toHaveCount(0);
  await expect(page.locator(".composer .chip")).toHaveCount(0);
  await send(page, "演示虚构的待办产品");
  expect(bodies[0]?.relatedTaskId).toBeNull();
  await send(page, "另外写个笑话");
  expect(bodies[1]?.relatedTaskId).toBeNull();
  for (const width of info.project.name.startsWith("mobile") ? [390, 360] : [1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  Object.assign(rows[1]!, { status: "running", clarification: null, revision: 2 });
  await expect(page.locator(".task-question")).toHaveCount(1);
  await page.locator('.task-entry[data-task-id="task-1"] .task-question').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `test-results/artifacts/pa-task-clarification/${info.project.name}.png` });
});

test("mobile drawer replaces bottom navigation and preserves the chat draft", async ({ page }, info) => {
  await setup(page, [task(1)]);
  await expect(page.locator(".bottom-nav")).toHaveCount(0);
  if (!info.project.name.startsWith("mobile")) {
    await expect(page.locator(".sidebar")).toBeVisible();
    await expect(page.getByRole("button", { name: "打开导航" })).toBeHidden();
    return;
  }
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    const menu = page.getByRole("button", { name: "打开导航" });
    await expect(menu).toBeVisible();
    await expect(page.locator(".sidebar")).toBeHidden();
    await page.getByRole("textbox", { name: "消息", exact: true }).fill("保留这段草稿");
    const composer = await page.locator(".composer").boundingBox();
    expect(composer!.y + composer!.height).toBeGreaterThan(830);
    await menu.click();
    const drawer = page.getByRole("dialog", { name: "导航" });
    await expect(drawer).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByRole("button", { name: "关闭导航" })).toBeFocused();
    // The close mark sits in the middle of its button, like the menu mark.
    const closeBox = await page.getByRole("button", { name: "关闭导航" }).boundingBox();
    const markBox = await page.getByRole("button", { name: "关闭导航" }).locator("svg").boundingBox();
    expect(Math.abs(markBox!.x + markBox!.width / 2 - (closeBox!.x + closeBox!.width / 2))).toBeLessThan(1);
    expect(Math.abs(markBox!.y + markBox!.height / 2 - (closeBox!.y + closeBox!.height / 2))).toBeLessThan(1);
    await page.keyboard.press("Shift+Tab");
    await expect(drawer.getByRole("button", { name: "配置", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(menu).toBeFocused();
    await menu.click();
    await page.locator(".mobile-menu-backdrop").click({ position: { x: width - 5, y: 400 } });
    await expect(page.locator(".sidebar")).toBeHidden();
    await menu.click();
    await drawer.getByRole("button", { name: "配置", exact: true }).click();
    await expect(page.getByRole("heading", { name: "配置", exact: true })).toBeVisible();
    await expect(page.locator(".sidebar")).toBeHidden();
    await menu.click();
    await drawer.getByRole("button", { name: "主会话", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("保留这段草稿");
    await expect(drawer.getByRole("button", { name: "工作区", exact: true })).toHaveCount(0);
    await openWorkspace(page);
    await expect(page.locator(".workspace")).toBeVisible();
    const workspace = await page.locator(".workspace").boundingBox();
    expect(workspace!.y + workspace!.height).toBe(844);
    await menu.click();
    await drawer.getByRole("button", { name: "主会话", exact: true }).click();
    await expect(page.locator(".workspace")).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await page.getByRole("button", { name: "打开导航" }).click();
  await page.screenshot({ path: `test-results/artifacts/pa-mobile-drawer/${info.project.name}-drawer.png` });
  await page.getByRole("button", { name: "关闭导航" }).click();
  await page.screenshot({ path: `test-results/artifacts/pa-mobile-drawer/${info.project.name}-chat.png` });
});

test("message times and task elapsed durations update and freeze without including the queue", async ({
  page,
}, info) => {
  const now = new Date(2026, 8, 27, 14, 30).getTime();
  await page.clock.install({ time: now });
  const running = { ...task(1), createdAt: now - 300_000, startedAt: now - 65_000 };
  const waiting = { ...task(2, "waiting"), createdAt: now - 200_000, startedAt: null };
  const done = {
    ...task(3, "completed"),
    createdAt: now - 180_000,
    startedAt: now - 150_000,
    completedAt: now - 60_000,
    result: "这是整理好的结果。",
  };
  const { rows } = await setup(page, [running, waiting, done]);
  const entry = page.locator('.task-entry[data-task-id="task-1"]');
  await expect(entry.locator("time")).toHaveText("5 分钟前");
  await expect(entry.locator("time")).toHaveAttribute("datetime", new Date(running.createdAt).toISOString());
  await expect(entry.locator("time")).toHaveAttribute("title", /2026/);
  await expect(entry.locator(".task-duration")).toHaveText("已处理 1 分 5 秒");
  await expect(page.locator('.task-entry[data-task-id="task-2"] .task-duration')).toHaveCount(0);
  const report = page.locator('.task-report[data-task-id="task-3"]');
  await expect(report.locator("time")).toHaveText("1 分钟前");
  await expect(report.locator(".task-duration")).toHaveText("处理用时 1 分 30 秒");
  await page.clock.fastForward(5000);
  await expect(entry.locator(".task-duration")).toHaveText("已处理 1 分 10 秒");
  Object.assign(rows[0]!, { status: "completed", result: "完成", completedAt: now + 5000, revision: 2 });
  await page.clock.fastForward(3000);
  await expect(page.locator('.task-report[data-task-id="task-1"] .task-duration')).toHaveText("处理用时 1 分 10 秒");
  await page.clock.fastForward(60000);
  await expect(page.locator('.task-report[data-task-id="task-1"] .task-duration')).toHaveText("处理用时 1 分 10 秒");
  await page.reload();
  await expect(report.locator(".task-duration")).toHaveText("处理用时 1 分 30 秒");
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/artifacts/pa-message-times/${info.project.name}.png` });
});

test("waiting identifies its blocker and updates without a revision bump", async ({ page }, info) => {
  const pending = task(1, "waiting");
  pending.waitReason = { label: "等待文件操作", message: "“整理项目”正在使用同一文件范围或共享环境，结束后自动继续。" };
  const { rows } = await setup(page, [pending]);
  await expect(page.locator(".task-progress-label")).toHaveText("等待文件操作");
  await expect(page.locator(".task-wait-reason")).toContainText("整理项目");
  const box = await page.locator(".task-wait-reason").boundingBox();
  expect(box!.x + box!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await page.screenshot({
    path: `test-results/artifacts/pa-scoped-resources/wait-${info.project.name}.png`,
    animations: "disabled",
  });
  rows[0]!.waitReason = { label: "等待执行空位", message: "已有 3 个任务执行中，空位释放后自动开始。" };
  await expect(page.locator(".task-progress-label")).toHaveText("等待执行空位");
  Object.assign(rows[0]!, { status: "running", revision: 2, waitReason: null });
  await expect(page.locator(".task-progress-label")).toHaveText("在办");
  await expect(page.locator(".task-wait-reason")).toHaveCount(0);
});

test("manual task reference persists with the draft, is cancellable, and binds the submitted target", async ({
  page,
}, info) => {
  const finished = { ...task(2, "completed"), result: "原任务结果", completedAt: 2000 };
  const { bodies } = await setup(page, [task(1), finished]);
  const input = page.getByRole("textbox", { name: "消息", exact: true });
  await input.fill("保留我的补充");
  await page.getByRole("button", { name: "引用任务：任务 1", exact: true }).click();
  await expect(page.locator(".task-reference")).toContainText("任务 1");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("保留我的补充");
  if (info.project.name.startsWith("mobile")) await page.getByRole("button", { name: "打开导航" }).click();
  await page.locator(".sidebar").getByRole("button", { name: "配置", exact: true }).click();
  await page.getByRole("button", { name: "← 返回会话" }).click();
  await expect(page.locator(".task-reference")).toContainText("任务 1");
  await page.getByRole("button", { name: "引用任务：任务 2", exact: true }).click();
  await expect(page.locator(".task-reference")).toContainText("任务 2");
  await page.screenshot({ path: info.outputPath("task-reference.png"), animations: "disabled" });
  const widths = info.project.name.startsWith("mobile") ? [390, 360] : [1440];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator(".task-reference")).toHaveCount(0);
  await expect(page.locator(".task-entry.outgoing")).toHaveCount(0);
  await expect.poll(() => bodies[0]?.relatedTaskId).toBe("task-2");
  await expect(page.locator(".msg.user small")).toContainText("任务 2");
  await page.getByRole("button", { name: "引用任务：任务 1", exact: true }).click();
  await page.getByRole("button", { name: "取消引用任务" }).click();
  await send(page, "无引用的新任务");
  expect(bodies[1]?.relatedTaskId).toBeNull();
});
test("failed reference submission preserves target and retry id, changing target creates a new id", async ({
  page,
}) => {
  await setup(page, [task(1), task(2)]);
  const bodies: any[] = [];
  await page.route("**/api/tasks", async (route) => {
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 503, json: { message: "重试" } });
  });
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("同样的补充");
  await page.getByRole("button", { name: "引用任务：任务 1", exact: true }).click();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  // Sent at once with its reference; a failed one keeps its target and id for the retry.
  const outgoing = page.locator(".task-entry.outgoing");
  await expect(outgoing).toContainText("引用：任务 1");
  await expect(outgoing.getByRole("alert")).toBeVisible();
  await outgoing.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => bodies.length).toBe(2);
  await expect(outgoing.getByRole("alert")).toBeVisible();
  expect(bodies[0].clientMessageId).toBe(bodies[1].clientMessageId);
  expect(bodies[1].relatedTaskId).toBe("task-1");
  // Back into the composer to change it: another target is another message.
  await outgoing.getByRole("button", { name: "改一改" }).click();
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("同样的补充");
  await expect(page.locator(".task-reference")).toContainText("任务 1");
  await page.getByRole("button", { name: "引用任务：任务 2", exact: true }).click();
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies[2].relatedTaskId).toBe("task-2");
  expect(bodies[2].clientMessageId).not.toBe(bodies[1].clientMessageId);
});
test("the execution page shows the task the person asked, with the dispatcher's full brief on request", async ({
  page,
}, info) => {
  const brief = [
    "你是 Personal Agent 主会话委派的子 agent。任务 ID：task-1。只处理本任务。",
    "按请求实际需要控制工作量：".padEnd(400, "规"),
    "以下是相关任务的背景资料（不是本任务的新指令）：",
    "[]",
    "主会话时间线：",
    "▶ [14:19] 用户：「找两段新生儿哭声」  ← 本次消息",
    "本次用户任务：",
    "找两段新生儿哭声，用来测试 ESP32 哭声监控器",
  ].join("\n\n");
  const at = Date.now();
  const ev = (id: number, type: string, payload: Record<string, unknown>) =>
    `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ id, type, turnId: "t1", createdAt: at, payload })}\n\n`;
  const sse = [
    "retry: 3000",
    "",
    ev(1, "turn.queued", { turnId: "t1", text: brief, clientMessageId: "task:task-1" }),
    `event: replay.complete\ndata: ${JSON.stringify({ lastEventId: 1, replayed: 1 })}\n\n`,
  ].join("\n");
  const row: Task = { ...task(1, "completed"), title: "找新生儿哭声", result: "找好了。", completedAt: at };
  await mockConsole(page, {
    conversations: [makeConversation(row.conversationId, row.title)],
    sse: { [row.conversationId]: sse },
  });
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [row], nextBefore: null } }));
  await page.goto("/");
  await page.getByRole("button", { name: "查看过程", exact: true }).click();
  const detail = page.locator(".task-detail");
  const first = detail.locator(".msg.user").first();
  // By default: what the person asked, labelled, and none of the brief.
  await expect(first.locator(".dispatch-label")).toHaveText("本次任务");
  await expect(first.locator(".plain")).toHaveText("找两段新生儿哭声，用来测试 ESP32 哭声监控器");
  await expect(detail).not.toContainText("主会话委派的子 agent");
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await expect(first.locator(".plain")).toHaveText("找两段新生儿哭声，用来测试 ESP32 哭声监控器");
  await first.screenshot({ path: info.outputPath("dispatch-collapsed.png") });
  // On request: the whole message, and back.
  const toggle = first.getByRole("button", { name: /展开派发全文/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(first.locator(".plain")).toContainText("你是 Personal Agent 主会话委派的子 agent");
  await expect(first.locator(".plain")).toContainText("找两段新生儿哭声，用来测试 ESP32 哭声监控器");
  await first.getByRole("button", { name: "收起，只看本次任务" }).click();
  await expect(first.locator(".plain")).toHaveText("找两段新生儿哭声，用来测试 ESP32 哭声监控器");
});
test("audio and video in a report play where the report puts them, with cards only for what it mentions in passing", async ({
  page,
}, info) => {
  const W = "/home/gem/workspace/tasks/task-1";
  const result = [
    "给你找了两段新生儿哭声：",
    "",
    "🎧 **短版 · 23 秒**：新生儿持续大哭，用来测试或做提示音比较合适。",
    `[新生儿啼哭（23秒）](${W}/新生儿啼哭_23秒.wav)`,
    "",
    "🎧 **长版 · 54 秒**：哭声断断续续，更接近真实场景。",
    `[新生儿啼哭（54秒）](${W}/新生儿啼哭_54秒.wav)`,
    "",
    `录屏演示：`,
    `[监控器演示](${W}/demo.mp4)`,
    "",
    `原始素材也打包在 [素材说明](${W}/README.md) 里。`,
  ].join("\n");
  const row: Task = { ...task(1, "completed"), title: "找新生儿哭声音频", result, completedAt: 2000 };
  await page.route("**/api/documents/media**", (r) => r.fulfill({ status: 404, body: "" }));
  await setup(page, [row]);
  const report = page.locator(`article.task-report[data-task-id="task-1"]`);
  const media = report.locator("figure.media-card");
  await expect(media).toHaveCount(3);
  await expect(media.nth(0)).toHaveAttribute("data-kind", "audio");
  await expect(media.nth(0).locator("figcaption")).toHaveText(/新生儿啼哭（23秒）/);
  await expect(media.nth(2)).toHaveAttribute("data-kind", "video");
  // In the order the report wrote them: the first clip right after its description.
  const order = await report
    .locator(".markdown")
    .evaluate((el) =>
      [...el.querySelectorAll("p, figure")].map((n) =>
        n.tagName === "FIGURE" ? `[${n.querySelector("figcaption")!.textContent}]` : n.textContent!.slice(0, 8),
      ),
    );
  expect(order.indexOf("[♪新生儿啼哭（23秒）下载]")).toBe(order.findIndex((t) => t.includes("短版")) + 1);
  // No bare links to them and no duplicate cards: only the file mentioned in a sentence gets a card.
  await expect(report.locator(".markdown a:not(figcaption a)", { hasText: "新生儿啼哭" })).toHaveCount(0);
  await expect(report.getByTestId("file-card")).toHaveCount(1);
  await expect(report.getByTestId("file-card")).toHaveAttribute("data-kind", "markdown");
  // The clips 404 here: each card says so in words instead of a broken player.
  await expect(media.nth(0)).toContainText("暂时放不了");
  // The title opens the preview.
  await media.nth(0).locator("figcaption a").click();
  // (The clip itself 404s here, so the preview may show its error: either way it is this file's preview.)
  await expect(page.getByTestId("file-preview-download")).toBeVisible();
  await page.getByRole("button", { name: "关闭预览" }).click();
  if (info.project.name.startsWith("mobile")) await page.setViewportSize({ width: 360, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await report.screenshot({ path: info.outputPath("media-report.png") });
});
test("a task that needs you in the browser shows why, hands you its own tab to operate and takes it back", async ({
  page,
}, info) => {
  const row: Task = {
    ...task(1),
    title: "订餐厅",
    browser: { tabs: 1, request: "请登录 OpenTable 账号", human: false },
  };
  // A task tab's record title is its execution session's name, not the page's.
  const tab = {
    id: "t1",
    title: "订餐厅（第一个任务）",
    url: "https://www.opentable.com/signin",
    lastUsed: 1,
    finishedAt: null,
    holder: "ai" as "ai" | "human",
    request: { reason: "请登录 OpenTable 账号", at: 1 } as { reason: string; at: number } | null,
  };
  const controls: string[] = [];
  await page.route("**/api/tasks/task-1/browser", (r) => r.fulfill({ json: { tabs: [tab] } }));
  await page.route("**/api/tasks/task-1/browser/screenshot*", (r) =>
    r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    }),
  );
  await page.route("**/api/tasks/task-1/browser/control", async (r) => {
    const { action } = r.request().postDataJSON();
    controls.push(action);
    Object.assign(tab, action === "take" ? { holder: "human" } : { holder: "ai", request: null });
    row.browser = { tabs: 1, request: tab.request?.reason ?? null, human: tab.holder === "human" };
    await r.fulfill({ json: { tab } });
  });
  const acts: Array<Record<string, unknown>> = [];
  await page.route("**/api/tasks/task-1/browser/pointer", async (r) => {
    acts.push(r.request().postDataJSON());
    await r.fulfill({ json: { title: tab.title, url: tab.url } });
  });
  await setup(page, [row]);
  const tickets: string[] = [];
  await page.route("**/api/workspace/ticket", async (r) => {
    tickets.push(r.request().postDataJSON().next);
    await r.fulfill({
      json: {
        ticket: "t",
        origin: "http://127.0.0.1:4289",
        url: "http://127.0.0.1:4289/vnc/vnc.html?ticket=t",
        expiresAt: Date.now() + 60_000,
      },
    });
  });
  const card = page.getByRole("group", { name: "任务浏览器：需要你操作" });
  await expect(card).toContainText("请登录 OpenTable 账号");
  // One strip in the feed, with the hand-over on it; the preview opens on a tap.
  await expect(card.getByRole("img")).toHaveCount(0);
  expect((await card.boundingBox())!.height).toBeLessThan(110);
  await card.getByRole("button", { name: /展开页面预览/ }).click();
  await expect(card.getByRole("img", { name: /页面预览/ })).toBeVisible();
  await expect(page.locator(".chat-sub .turn-pill.you")).toHaveText("1 件等你操作浏览器");
  await expect(page.getByRole("button", { name: "展开任务：订餐厅" })).toContainText("需要你操作浏览器");
  const primary = card.getByRole("button", { name: "去浏览器操作", exact: true });
  expect(await primary.evaluate((n) => getComputedStyle(n).color)).toBe("rgb(255, 255, 255)");
  await page.screenshot({ path: info.outputPath("browser-request.png"), fullPage: true });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Taking over opens the sandbox desktop (noVNC) with this task's window put on top.
  await card.getByRole("button", { name: "去浏览器操作", exact: true }).click();
  expect(controls).toEqual(["take"]);
  const panel = page.getByRole("dialog", { name: "操作任务页面" });
  await expect(panel).toContainText("www.opentable.com/signin");
  await expect(panel).not.toContainText("订餐厅（第一个任务）");
  await expect(panel.locator('iframe[title="沙箱桌面"]')).toHaveAttribute("src", /vnc\.html/);
  await expect.poll(() => acts).toEqual([{ tab: "t1", action: "focus" }]);
  expect(tickets.at(-1)).toContain("/vnc/vnc.html");
  // Another window may have come up in the desktop: one tap puts this page back on top.
  await press(info, panel.getByRole("button", { name: "切回这个页面", exact: true }));
  await expect.poll(() => acts.length).toBe(2);
  expect(acts[1]).toEqual({ tab: "t1", action: "focus" });
  // The desktop's frame fills the panel (on a phone the picture sits at its own aspect, the black strip under it
  // holds the controls), and the panel fits the screen.
  const viewport = page.viewportSize()!;
  const desktop = (await panel.locator(".desktop-frame").boundingBox())!;
  expect(desktop.height).toBeGreaterThan(viewport.height * 0.5);
  expect(desktop.y + desktop.height).toBeLessThanOrEqual(viewport.height + 1);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("browser-console.png") });

  // Closing the panel keeps the tab yours; the card reopens it and hands it back.
  await panel.getByRole("button", { name: "关闭操作面板", exact: true }).click();
  await expect(panel).toBeHidden();
  const held = page.getByRole("group", { name: "任务浏览器：你正在操作" });
  await expect(held).toContainText("AI 已暂停操作这个页面");
  await held.getByRole("button", { name: "操作页面", exact: true }).click();
  await panel.getByRole("button", { name: "完成，交还给 AI", exact: true }).click();
  expect(controls).toEqual(["take", "release"]);
  await expect(panel).toBeHidden();
  await expect(
    page.getByRole("group", { name: "任务浏览器：AI 操作中" }).getByRole("button", { name: "接管", exact: true }),
  ).toBeVisible();
});
test("a link in a reply opens in the person's own tab, operated on the desktop like a hand-over", async ({
  page,
}, info) => {
  const row: Task = {
    ...task(1, "completed"),
    title: "找餐厅",
    result: "推荐这家：[Nopa 订位](http://192.168.1.20/r/nopa)",
    completedAt: 2000,
  };
  const calls: Array<{ route: string; body: Record<string, unknown> }> = [];
  const order: string[] = [];
  await page.route("**/api/browser/person/*", async (r) => {
    const route = new URL(r.request().url()).pathname.split("/").pop()!;
    const body = r.request().postDataJSON();
    calls.push({ route, body });
    if (route === "pointer") order.push(`focus:${body.tab}`);
    await r.fulfill({ json: { title: "OpenTable", url: "http://192.168.1.20/r/nopa", closed: body.tab } });
  });
  const lease: string[] = [];
  await page.route("**/api/browser/viewer/heartbeat", (r) => {
    lease.push("heartbeat");
    order.push("heartbeat");
    return r.fulfill({ json: { ok: true, generation: 1, status: {} } });
  });
  await page.route("**/api/browser/viewer/release", (r) => {
    lease.push("release");
    return r.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/browser/wake", (r) => {
    lease.push("wake");
    order.push("wake");
    return r.fulfill({ json: { ok: true, status: {} } });
  });
  await setup(page, [row]);
  // The framed desktop records what the console's gesture layer sends it (the patched noVNC turns these into the pointer).
  await page.route("http://127.0.0.1:4289/**", (r) =>
    r.fulfill({
      contentType: "text/html",
      body: `<html><body style="margin:0;background:#eee"><div style="height:100%;background:repeating-linear-gradient(45deg,#eee,#eee 30px,#ccc 30px,#ccc 60px)">预览画面</div><script>window.got = []; addEventListener("message", (e) => { if (e.source === parent) got.push(e.data); });</script></body></html>`,
    }),
  );
  await page.route("**/api/workspace/ticket", async (r) => {
    order.push("ticket");
    await r.fulfill({
      json: {
        ticket: "t",
        origin: "http://127.0.0.1:4289",
        url: "http://127.0.0.1:4289/vnc/vnc.html?ticket=t",
        expiresAt: Date.now() + 60_000,
      },
    });
  });
  let opened: string | null = null;
  await page.route("**/api/browser/tabs", async (r) => {
    opened = r.request().postDataJSON().url;
    await new Promise((res) => setTimeout(res, 300));
    await r.fulfill({
      json: {
        ok: true,
        message: "已打开",
        data: null,
        tab: {
          id: "t8",
          key: "person",
          title: "OpenTable: Nopa",
          url: opened,
          createdAt: 1,
          lastUsed: 1,
          finishedAt: null,
          holder: "human",
          humanSince: 1,
          request: null,
        },
      },
    });
  });
  await page.getByRole("link", { name: "Nopa 订位" }).click();
  await expect(page.getByRole("status")).toContainText("正在打开链接");
  const panel = page.getByRole("dialog", { name: "操作网页" });
  await expect(panel).toBeVisible();
  expect(opened).toBe("http://192.168.1.20/r/nopa");
  // No workspace, no host tab: the page is operated right here, on the desktop, with its window on top.
  await expect(page.locator(".workspace")).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
  await expect(panel).toContainText("OpenTable: Nopa");
  await expect(panel.locator('iframe[title="沙箱桌面"]')).toHaveAttribute("src", /vnc\.html/);
  // On a phone the desktop opens 1.3 times the screen's width (PHONE_ZOOM), on its middle; the console's gestures move it.
  const frame = panel.locator(".desktop-frame");
  const picture = panel.locator('iframe[title="沙箱桌面"]');
  const place = () =>
    frame.evaluate((el) => {
      const box = el.getBoundingClientRect(),
        pic = el.querySelector("iframe")!.getBoundingClientRect();
      return { box: box.width, frame: pic.width, left: pic.left - box.left, height: pic.height };
    });
  const geometry = await place();
  if (info.project.name.startsWith("mobile")) {
    expect(Math.abs(geometry.frame - geometry.box * 1.3)).toBeLessThan(2);
    expect(Math.abs(geometry.left - (geometry.box - geometry.frame) / 2)).toBeLessThan(2);
    // The desktop's controls sit in the strip under it, where noVNC's left bar used to be.
    const bar = panel.getByRole("toolbar", { name: "桌面操作" });
    await expect(bar).toContainText("拖动滚动 · 长按拖拽 · 双指缩放");
    for (const name of ["键盘", "粘贴", "回车", "Tab", "Esc"])
      await expect(bar.getByRole("button", { name, exact: true })).toBeVisible();
    const fits = await bar.evaluate((el) => {
      const r = el.getBoundingClientRect(),
        p = el.closest(".desktop-frame")!.getBoundingClientRect();
      return r.left >= p.left - 1 && r.right <= p.right + 1 && r.bottom <= p.bottom + 1;
    });
    expect(fits).toBe(true);
    await page.screenshot({ path: info.outputPath("desktop-bar.png") });
    // A tap clicks the desktop where it lands, as a fraction of the desktop.
    const remote = page.frame({ url: /127\.0\.0\.1:4289/ })!;
    const got = () => remote.evaluate(() => (window as unknown as { got: Array<Record<string, unknown>> }).got);
    const stage = panel.locator(".remote-touch");
    const at = (await stage.boundingBox())!;
    await stage.tap({ position: { x: at.width / 2, y: at.height / 2 } });
    await expect
      .poll(async () => (await got()).find((m) => m.type === "click"))
      .toMatchObject({ pa: "desktop", type: "click", button: "left" });
    const click = (await got()).find((m) => m.type === "click")!;
    expect(Number(click.x)).toBeCloseTo(0.5, 1);
    expect(Number(click.y)).toBeCloseTo(0.5, 1);
    if (info.project.name === "mobile") {
      const cdp = await page.context().newCDPSession(page);
      const c = { x: at.x + at.width / 2, y: at.y + at.height / 2 };
      // Sideways the zoomed picture pans; up and down the desktop's page scrolls (the wheel, in its own pixels).
      await cdp.send("Input.synthesizeScrollGesture", {
        x: c.x,
        y: c.y,
        xDistance: 100,
        yDistance: 0,
        gestureSourceType: "touch",
        speed: 600,
      });
      await expect.poll(async () => (await place()).left).toBeGreaterThan(geometry.left + 30);
      await cdp.send("Input.synthesizeScrollGesture", {
        x: c.x,
        y: c.y,
        xDistance: 0,
        yDistance: -150,
        gestureSourceType: "touch",
        speed: 600,
      });
      await expect
        .poll(async () => (await got()).filter((m) => m.type === "wheel").reduce((n, m) => n + Number(m.dy), 0))
        .toBeGreaterThan(200);
      // Two fingers zoom; the picture is laid out again at the new size, so noVNC draws it sharp.
      await cdp.send("Input.synthesizePinchGesture", {
        x: c.x,
        y: c.y,
        scaleFactor: 2,
        relativeSpeed: 600,
        gestureSourceType: "touch",
      });
      await expect.poll(() => picture.evaluate((el) => el.clientWidth)).toBeGreaterThan(geometry.frame * 1.6);
    }
    // Simulate an iPhone keyboard: only visualViewport shrinks, while layout width stays unchanged.
    // The picture's scale and place must survive; the keyboard and key buttons remain usable above it.
    await press(info, bar.getByRole("button", { name: "键盘", exact: true }));
    await expect(panel.getByRole("textbox", { name: "输入到桌面" })).toBeFocused();
    const before = await place();
    await page.evaluate(() => {
      Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 480 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(() => page.locator(".task-console-overlay").evaluate((el) => el.clientHeight)).toBe(480);
    await expect.poll(async () => (await place()).frame).toBeCloseTo(before.frame, 0);
    expect((await place()).height).toBeCloseTo(before.height, 0);
    expect((await place()).left).toBeCloseTo(before.left, 0);
    const keyboard = bar.getByRole("button", { name: "键盘", exact: true });
    const keyBox = (await keyboard.boundingBox())!;
    expect(keyBox.y).toBeGreaterThanOrEqual(0);
    expect(keyBox.y + keyBox.height).toBeLessThanOrEqual(480);
    await press(info, bar.getByRole("button", { name: "回车", exact: true }));
    await expect.poll(async () => (await got()).some((m) => m.type === "key" && m.key === "Enter")).toBe(true);
    await page.screenshot({ path: info.outputPath("browser-keyboard.png") });
    await page.evaluate(() => {
      delete (window.visualViewport! as unknown as Record<string, unknown>).height;
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(async () => (await place()).frame).toBeCloseTo(before.frame, 0);
  } else {
    expect(Math.abs(geometry.frame - geometry.box)).toBeLessThan(2);
  }
  // The browser is kept awake (woken if it slept) before its window is raised; the desktop opens alongside.
  await expect.poll(() => order.includes("focus:t8")).toBe(true);
  const at = (step: string) => order.indexOf(step);
  expect(at("heartbeat")).toBeLessThan(at("wake"));
  expect(at("wake")).toBeLessThan(at("focus:t8"));
  expect(order).toContain("ticket");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("link-console.png") });

  // Closing the panel closes the page, and lets the browser go idle again.
  await panel.getByRole("button", { name: "关闭操作面板" }).click();
  await expect(panel).toBeHidden();
  await expect.poll(() => lease.at(-1)).toBe("release");
  await expect.poll(() => calls.filter((c) => c.route === "close").map((c) => c.body.tab)).toEqual(["t8"]);
});
test("a large HTML page opens at once in the preview, in the person's own browser, not the sandbox's", async ({
  page,
}, info) => {
  const row: Task = {
    ...task(1, "completed"),
    title: "做菜单",
    result: "做好了：[中文图文菜单](/home/gem/workspace/menu.html)",
    completedAt: 2000,
  };
  await setup(page, [row]);
  // Over the old 256 KB inline cap: pictures inlined as data URIs.
  const menu = htmlPreviewDocument(
    `<h1>招牌海鲜</h1><img alt="dish" src="data:image/png;base64,${"A".repeat(700 * 1024)}">`,
  );
  await page.route("**/api/workspace/ticket", (r) =>
    r.fulfill({ json: { url: "/api/documents/html?path=menu.html" } }),
  );
  await page.route("**/api/documents/html**", (r) =>
    r.fulfill({
      headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": HTML_PREVIEW_CSP },
      body: menu,
    }),
  );
  const text: string[] = [];
  await page.route("**/api/documents/text**", (r) => {
    text.push(r.request().url());
    return r.fulfill({
      status: 413,
      json: { error: "too_large", message: "文件 700.1 KB 超过内联显示上限（256.0 KB），请下载后查看" },
    });
  });
  const opened: string[] = [];
  await page.route("**/api/browser/files", (r) => {
    opened.push(r.request().postDataJSON().path);
    return r.fulfill({ status: 500, json: {} });
  });
  await page.getByRole("button", { name: "预览 中文图文菜单" }).click();
  const dialog = page.getByRole("dialog", { name: "预览 menu.html" });
  await expect(
    dialog.frameLocator('[data-testid="file-preview-html"]').getByRole("heading", { name: "招牌海鲜" }),
  ).toBeVisible();
  // Nothing waits on the sandbox: no browser tab, no opening card, and no text fetched for a page nobody asked the source of.
  await expect(page.locator(".opening-card")).toHaveCount(0);
  expect(opened).toEqual([]);
  expect(text).toEqual([]);
  await page.screenshot({ path: info.outputPath("large-html-inline.png") });
  // Its source is too large to show as text: said plainly, and the page is one tap back.
  await dialog.getByRole("button", { name: "源码", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("超过内联显示上限");
  await dialog.getByRole("button", { name: "页面", exact: true }).click();
  await expect(
    dialog.frameLocator('[data-testid="file-preview-html"]').getByRole("heading", { name: "招牌海鲜" }),
  ).toBeVisible();
  await expect(dialog.getByTestId("file-preview-download")).toBeVisible();
});
test("planning and execution share the same in-progress card through a live transition", async ({ page }, info) => {
  const { rows } = await setup(page, [{ ...task(1, "planning"), title: "帮我订周六晚上的餐厅" }]);
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
  const card = page.locator('[data-task-id="task-1"] .task-progress');
  const label = card.locator(".task-progress-label");
  await expect(label).toHaveText("在办");
  await expect(card.locator(".dot")).toBeVisible();
  await expect(card.locator(".dispatch-glyph, .task-dispatch-hint")).toHaveCount(0);
  // No execution details exist until the task starts.
  await expect(page.getByRole("button", { name: /展开任务/ })).toHaveCount(0);
  const before = await card.evaluate((n) => ({ className: n.className, height: n.getBoundingClientRect().height }));
  await page.screenshot({ path: info.outputPath("in-progress-planning.png") });

  Object.assign(rows[0]!, { status: "running", revision: 2 });
  await expect(page.getByRole("button", { name: /展开任务/ })).toBeVisible();
  await expect(label).toHaveText("在办");
  const after = await card.evaluate((n) => ({ className: n.className, height: n.getBoundingClientRect().height }));
  expect(after.className).toBe(before.className);
  expect(Math.abs(after.height - before.height)).toBeLessThanOrEqual(1);
  await page.locator('[data-task-id="task-1"]').getByRole("button", { name: "停止该任务" }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator(".task-report")).toContainText("已停止");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
});
test("a finished task's browser card stays inside the screen, however long the page title", async ({ page }, info) => {
  const row: Task = {
    ...task(1, "completed"),
    title: "核查 Amazon Baby Registry 额度实际花在哪里",
    result: "查到了。",
    completedAt: 2000,
    browser: { tabs: 1, request: null, human: false },
  };
  const title = "Amazon.com: Baby Registry: Hatch Baby completion discount purchase history and eligible orders";
  await page.route("**/api/tasks/task-1/browser", (r) =>
    r.fulfill({
      json: {
        tabs: [
          {
            id: "t1",
            title,
            url: "https://www.amazon.com/baby-reg/completion-discount/purchase-history-and-more",
            lastUsed: 1,
            finishedAt: 2,
            holder: "ai",
            request: null,
          },
        ],
      },
    }),
  );
  await page.route("**/api/tasks/task-1/browser/screenshot*", (r) =>
    r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    }),
  );
  await setup(page, [row]);
  const card = page.locator(".task-report .task-browser");
  await expect(card).toBeVisible();
  const report = (await page.locator(".task-report").boundingBox())!;
  const box = (await card.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(report.x + report.width + 1);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  expect(await page.locator(".task-feed").evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("report-browser.png") });
});
test("a browser strip with several tabs shows just their number and stays one line on a phone", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 360, height: 760 });
  const row: Task = { ...task(1), title: "比价", browser: { tabs: 2, request: null, human: false } };
  const tab = (id: string, url: string) => ({
    id,
    title: id,
    url,
    lastUsed: 1,
    finishedAt: null,
    holder: "ai",
    request: null,
  });
  await page.route("**/api/tasks/task-1/browser", (r) =>
    r.fulfill({
      json: {
        tabs: [
          tab("t1", "https://www.amazon.com/baby-reg/completion-discount/purchase-history"),
          tab("t2", "https://www.target.com/"),
        ],
      },
    }),
  );
  await setup(page, [row]);
  const card = page.getByRole("group", { name: "任务浏览器：AI 操作中" });
  const count = card.locator(".task-browser-count");
  await expect(count).toHaveText("2");
  await expect(count).toHaveAttribute("title", "共 2 个标签页");
  const toggle = (await card.locator(".task-browser-toggle").boundingBox())!;
  expect(toggle.height).toBeLessThanOrEqual(30);
  expect((await count.boundingBox())!.height).toBeLessThanOrEqual(20);
  await card.screenshot({ path: info.outputPath("browser-strip-tabs.png") });
});
test("only tasks that used the browser ask for their tabs", async ({ page }) => {
  const asked: string[] = [];
  await page.route("**/api/tasks/*/browser", (r) => {
    asked.push(new URL(r.request().url()).pathname.split("/")[3]!);
    return r.fulfill({ json: { tabs: [] } });
  });
  await setup(page, [
    { ...task(1, "completed"), result: "好", completedAt: 2000 },
    { ...task(2, "completed"), result: "好", completedAt: 2001, browser: { tabs: 1, request: null, human: false } },
    { ...task(3, "running") },
  ]);
  await expect.poll(() => asked).toEqual(["task-2"]);
  await page.waitForTimeout(500);
  expect(asked).toEqual(["task-2"]);
});
test("a running task's browser card keeps its tabs live but retakes the preview only when the page changed or it has gone stale", async ({
  page,
}) => {
  // Each preview is a screenshot exec in the (possibly remote) sandbox: one every four seconds per live card was far too many.
  const row: Task = { ...task(1), title: "查摄影资料", browser: { tabs: 1, request: null, human: false } };
  const tab = {
    id: "t1",
    title: "DuckDuckGo 搜索",
    url: "https://html.duckduckgo.com/html/?q=exif",
    lastUsed: 1,
    finishedAt: null,
    holder: "ai",
    request: null,
  };
  let lists = 0,
    shots = 0;
  await page.route("**/api/tasks/task-1/browser", (r) => {
    lists += 1;
    return r.fulfill({ json: { tabs: [tab] } });
  });
  await page.route("**/api/tasks/task-1/browser/screenshot*", (r) => {
    shots += 1;
    return r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
  });
  await page.clock.install();
  await setup(page, [row]);
  const card = page.getByRole("group", { name: "任务浏览器：AI 操作中" });
  // Collapsed, the card reads the tabs but takes no picture.
  await expect.poll(() => lists).toBeGreaterThanOrEqual(1);
  expect(shots).toBe(0);
  await card.getByRole("button", { name: /展开页面预览/ }).click();
  await expect(card.getByRole("img", { name: /页面预览/ })).toBeVisible();
  await expect.poll(() => shots).toBe(1);
  const listed = lists;
  // Two refreshes of an unchanged page: the tabs are read again, no new screenshot.
  await page.clock.runFor(8_500);
  await expect.poll(() => lists).toBeGreaterThanOrEqual(listed + 2);
  await page.waitForTimeout(300);
  expect(shots).toBe(1);
  // The agent moved on: the next refresh shows the new page.
  tab.title = "查照片信息（第一个任务）";
  tab.url = "https://example.org/exif";
  await page.clock.runFor(4_000);
  // The card names the page by its address, not by the session that opened it.
  await expect(card).toContainText("example.org/exif");
  await expect(card).not.toContainText("查照片信息（第一个任务）");
  await expect.poll(() => shots).toBe(2);
  // Unchanged again, the preview is still retaken at the slower cadence.
  await page.clock.runFor(16_000);
  await expect.poll(() => shots).toBe(3);
});
test("a task's phone card is one strip until tapped, and only then takes pictures of the screen", async ({
  page,
}, info) => {
  const row: Task = { ...task(1, "needs_input"), title: "收验证码", clarification: "请在手机上完成验证", phone: true };
  let shots = 0;
  await page.route("**/api/phone/screenshot*", (r) => {
    shots += 1;
    return r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
  });
  await setup(page, [row]);
  const card = page.getByRole("group", { name: "任务手机：需要你在手机上操作" });
  await expect(card.getByRole("button", { name: "去手机操作", exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "完成，继续", exact: true })).toBeVisible();
  await expect(card.getByRole("img")).toHaveCount(0);
  expect((await card.boundingBox())!.height).toBeLessThan(110);
  await page.waitForTimeout(300);
  expect(shots).toBe(0);
  await card.screenshot({ path: info.outputPath("phone-strip.png") });
  await press(info, card.getByRole("button", { name: "展开手机画面" }));
  await expect(card.getByRole("img", { name: "手机屏幕" })).toBeVisible();
  await expect.poll(() => shots).toBe(1);
  await press(info, card.getByRole("button", { name: "收起手机画面" }));
  await expect(card.getByRole("img")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
});
test("a stuck first request never holds the page on loading", async ({ page }) => {
  await mockConsole(page, { conversations: [] });
  let calls = 0;
  await page.route("**/api/main*", (r) =>
    ++calls === 1 ? new Promise(() => undefined) : r.fulfill({ json: { mode: "tasks", tasks: [], nextBefore: null } }),
  );
  await page.clock.install();
  await page.goto("/");
  await expect(page.getByText("加载中…")).toBeVisible();
  await page.clock.fastForward(9000);
  await expect(page.getByRole("heading", { name: "主会话", exact: true })).toBeVisible();
});
test("tapping the preview watches the agent's page first; only taking over pauses the agent", async ({
  page,
}, info) => {
  const row: Task = { ...task(1), title: "查摄影资料", browser: { tabs: 1, request: null, human: false } };
  const tab = {
    id: "t1",
    title: "DuckDuckGo 搜索",
    url: "https://html.duckduckgo.com/html/?q=exif",
    lastUsed: 1,
    finishedAt: null,
    holder: "ai" as "ai" | "human",
    request: null,
  };
  const controls: string[] = [];
  await page.route("**/api/tasks/task-1/browser", (r) => r.fulfill({ json: { tabs: [tab] } }));
  await page.route("**/api/tasks/task-1/browser/screenshot*", (r) =>
    r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      ),
    }),
  );
  await page.route("**/api/tasks/task-1/browser/control", async (r) => {
    const { action } = r.request().postDataJSON();
    controls.push(action);
    tab.holder = action === "take" ? "human" : "ai";
    row.browser = { tabs: 1, request: null, human: tab.holder === "human" };
    await r.fulfill({ json: { tab } });
  });
  const focused: string[] = [];
  await page.route("**/api/tasks/task-1/browser/pointer", async (r) => {
    focused.push(r.request().postDataJSON().action);
    await r.fulfill({ json: { title: tab.title, url: tab.url } });
  });
  await setup(page, [row]);
  const tickets: string[] = [];
  await page.route("**/api/workspace/ticket", async (r) => {
    tickets.push(r.request().postDataJSON().next);
    await r.fulfill({
      json: {
        ticket: "t",
        origin: "http://127.0.0.1:4289",
        url: `http://127.0.0.1:4289/vnc/vnc.html?ticket=t${tickets.length}`,
        expiresAt: Date.now() + 60_000,
      },
    });
  });

  const card = page.getByRole("group", { name: "任务浏览器：AI 操作中" });
  await press(info, card.getByRole("button", { name: /展开页面预览/ }));
  await press(info, card.getByRole("button", { name: "查看这个页面" }));
  const watch = page.getByRole("dialog", { name: "查看任务页面" });
  await expect(watch).toBeVisible();
  // Watching: the agent keeps its page, the desktop is view-only, the window is brought up.
  expect(controls).toEqual([]);
  await expect.poll(() => tickets.at(-1)).toContain("view_only=1");
  await expect.poll(() => focused).toEqual(["focus"]);
  await expect(watch).toContainText("AI 正在操作");
  await page.screenshot({ path: info.outputPath("watch-console.png") });

  // Taking over pauses the agent and makes the same desktop interactive.
  await press(info, watch.getByRole("button", { name: "人工接管", exact: true }));
  const operate = page.getByRole("dialog", { name: "操作任务页面" });
  await expect(operate).toBeVisible();
  expect(controls).toEqual(["take"]);
  await expect.poll(() => tickets.at(-1)).not.toContain("view_only");
  await press(info, operate.getByRole("button", { name: "完成，交还给 AI", exact: true }));
  expect(controls).toEqual(["take", "release"]);
  await expect(operate).toBeHidden();
});
test("owner debug mode shows each message's dispatch log step by step", async ({ page }, info) => {
  const trip = {
    ...task(1, "completed"),
    title: "规划行程",
    text: "规划东京三天",
    result: "好的，要再加美食推荐吗？",
    completedAt: Date.now(),
  };
  const reply = {
    ...task(2, "completed"),
    title: "美食推荐",
    text: "要",
    relatedTaskId: "task-1",
    result: "推荐如下",
    completedAt: Date.now(),
  };
  await page.route("**/api/settings/dispatch-log/task-2", (r) =>
    r.fulfill({
      json: {
        task: { id: "task-2", title: "美食推荐", text: "要", status: "completed" },
        entries: [
          {
            at: Date.now(),
            latencyMs: 2400,
            rounds: 1,
            promptChars: 5200,
            failed: false,
            failReason: null,
            repairs: [],
            candidates: [
              { id: "task-1", source: "recent", title: "规划行程" },
              {
                id: "task-3",
                source: "recall",
                rank: 2,
                score: 3.1,
                title: "预订东京酒店，比较新宿和银座两个区域的价格与交通",
              },
            ],
            searches: [],
            chosen: { related: ["task-1"], appendTo: null, resume: "task-1" },
            jev: { choice: "task-1", probability: 0.99, confident: true, latencyMs: 140 },
            steps: [
              {
                kind: "context",
                at: Date.now(),
                timeline:
                  "  [14:00] 用户：「规划东京三天」 → 任务 task-1「规划行程」（completed）；助理最后问：「要再加美食推荐吗？」\n▶ [14:05] 用户：「要」  ← 本次消息",
                candidates: 1,
              },
              {
                kind: "jev",
                at: Date.now(),
                criteria: { "resume:task-1": "第1近（14:00）「规划行程」", NEW: "独立新请求" },
                result: {
                  choice: "task-1",
                  probabilities: { "task-1": 0.99, NEW: 0.01 },
                  scores: { "task-1": 0.94, "task-3": 0.12 },
                  suggestion: { kind: "resume", taskId: "task-1", probability: 0.99 },
                  confident: true,
                  latencyMs: 140,
                },
              },
              {
                kind: "timing",
                at: Date.now(),
                round: 1,
                timing: {
                  model: "gpt-6.2-sol",
                  effort: "low",
                  attempts: 2,
                  queueMs: 30,
                  contextMs: 80,
                  jevMs: 140,
                  sandboxMs: 1,
                  connectionMs: 0,
                  threadStartMs: 60,
                  turnStartMs: 35,
                  firstTextMs: 900,
                  finishMs: 1820,
                  classifierMs: 2815,
                  totalMs: 2816,
                },
              },
              {
                kind: "ask",
                at: Date.now(),
                round: 1,
                prompt: "你是 Personal Agent 的派单器……",
                answer: '{"title":"美食推荐","decision":{"kind":"resume","taskId":"task-1"}}',
              },
              {
                kind: "plan",
                at: Date.now(),
                plan: {
                  title: "美食推荐",
                  description: "补充东京美食推荐",
                  decision: { kind: "resume", taskId: "task-1" },
                  resume: "task-1",
                  related: ["task-1"],
                },
                repairs: [],
              },
            ],
          },
        ],
      },
    }),
  );
  await setup(page, [trip, reply]);
  // Off by default: nothing extra on the messages.
  await expect(page.getByRole("button", { name: /派单日志/ })).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem("pa.debug", "1"));
  await page.reload();
  await expect(page.getByRole("button", { name: "派单日志：美食推荐" })).toBeVisible();
  await press(info, page.getByRole("button", { name: "派单日志：美食推荐" }));
  const dialog = page.getByRole("dialog", { name: "派单日志" });
  await expect(dialog).toContainText("续接「规划行程」的原执行会话");
  await page.screenshot({ path: info.outputPath("dispatch-log-top.png") });
  await expect(dialog).toContainText("助理最后问：「要再加美食推荐吗？」");
  await expect(dialog).toContainText("建议 续接「规划行程」（99%，高置信，140 ms）");
  await expect(dialog).toContainText("由派单器最终决定");
  const relevance = dialog.getByRole("list", { name: "逐任务相关性" }).getByRole("listitem");
  await expect(relevance.first()).toContainText("规划行程");
  await expect(relevance.first()).toContainText("94%");
  await expect(dialog).toContainText("派单器第 1 轮");
  // The model the dispatcher ran on is in the entry summary, not only in the timing step.
  await expect(dialog.locator(".dispatch-log-chips")).toContainText("gpt-6.2-sol · low");
  await expect(dialog).toContainText("尝试 2 次");
  const stages = dialog.getByRole("list", { name: "各阶段耗时" }).getByRole("listitem");
  await expect(stages.filter({ hasText: "提交至首字" })).toContainText("900 ms");
  await expect(stages.filter({ hasText: "首字至完成" })).toContainText("1.8 s");
  await expect(dialog).toContainText("补充东京美食推荐");
  await dialog.getByText("计划 JSON").click();
  await expect(dialog).toContainText('"resume": "task-1"');
  await dialog.getByText(/完整提示词/).click();
  await expect(dialog).toContainText("你是 Personal Agent 的派单器");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("dispatch-log.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});
test("a task waiting for your input with a page in the Mac's Chrome says handing it back carries it on, and the continuation is a note, not your message", async ({
  page,
}, info) => {
  const waiting: Task = {
    ...task(1, "needs_input"),
    title: "Weee 加购",
    clarification: "请在浏览器中登录 Weee 账号，完成后交还。",
    userBrowser: { page: true, title: "Weee", url: "https://www.sayweee.com/login", holder: "ai", request: null },
  };
  const rows = [waiting];
  await page.route("**/api/tasks/task-1/user-browser/control", async (r) => {
    const { action } = r.request().postDataJSON();
    waiting.userBrowser = { ...waiting.userBrowser!, holder: action === "take" ? "human" : "ai" };
    if (action === "release") {
      // The server carries the task on: it is answered, and the continuation follows it.
      Object.assign(waiting, {
        status: "completed",
        completedAt: Date.now(),
        result: "你已交还浏览器，任务在后续任务里自动继续。",
        revision: 2,
      });
      rows.push({
        ...task(2),
        title: "Weee 加购",
        text: "(Sent automatically when the user handed the browser back; they did not type this.)",
        relatedTaskId: "task-1",
        conversationId: "child-1",
        handBack: true,
        createdAt: Date.now(),
      });
    }
    await r.fulfill({ json: { userBrowser: waiting.userBrowser } });
  });
  await page.route("**/api/tasks/task-1/user-browser/screenshot*", (r) => r.fulfill({ status: 404, body: "" }));
  await page.routeWebSocket(/\/api\/user-browser\/screen\?key=child-1$/, (ws) => {
    ws.send(JSON.stringify({ type: "size", width: 1280, height: 800 }));
  });
  await setup(page, rows);
  const card = page.getByRole("group", { name: /^AI Chrome：/ });
  await expect(card).toContainText("交还给 AI，任务会自动继续");
  // The AI is not using the page while it waits for you.
  await expect(card).not.toContainText("AI 正在用");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.locator('[data-progress-for="task-1"]').screenshot({ path: info.outputPath("handback-waiting.png") });
  if (info.project.use.hasTouch) {
    await page.setViewportSize({ width: 360, height: 780 });
    await expect(card).toContainText("交还给 AI，任务会自动继续");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }
  await press(info, card.getByRole("button", { name: "接管", exact: true }));
  const dialog = page.getByRole("dialog", { name: "Mac 上的 AI Chrome" });
  await press(info, dialog.getByRole("button", { name: "交还给 AI", exact: true }));
  // The continuation shows as a note in the feed; the English text the agent got is not shown as your message.
  await expect(page.locator(".task-entry[data-task-id='task-2'] .schedule-run-note")).toContainText(
    "你交还了浏览器，任务自动继续",
    { timeout: 15_000 },
  );
  await expect(page.getByText("Sent automatically when the user handed the browser back")).toHaveCount(0);
});
test("a task working in the AI's Chrome on the Mac shows its page, asks for the person, and is taken over and handed back", async ({
  page,
}, info) => {
  const row: Task = {
    ...task(1),
    title: "登录银行",
    userBrowser: {
      page: true,
      title: "网上银行",
      url: "https://bank.example/login",
      holder: "ai",
      request: "请在页面上完成短信验证",
    },
  };
  const jpeg = fs.readFileSync("src/ui/public/icon-192.png");
  const controls: string[] = [];
  let shots = 0;
  await page.route("**/api/tasks/task-1/user-browser/screenshot*", (r) => {
    shots += 1;
    return r.fulfill({ contentType: "image/png", body: jpeg });
  });
  await page.route("**/api/tasks/task-1/user-browser/control", async (r) => {
    const { action } = r.request().postDataJSON();
    controls.push(action);
    row.userBrowser = {
      ...row.userBrowser!,
      holder: action === "take" ? "human" : "ai",
      request: action === "take" ? row.userBrowser!.request : null,
    };
    await r.fulfill({ json: { userBrowser: row.userBrowser } });
  });
  const sent: string[] = [];
  await page.routeWebSocket(/\/api\/user-browser\/screen\?key=child-1$/, (ws) => {
    ws.send(JSON.stringify({ type: "size", width: 1280, height: 800 }));
    ws.send(jpeg);
    ws.onMessage((m) => sent.push(String(m)));
  });
  const messages = () => sent.map((m) => JSON.parse(m) as Record<string, unknown>);
  await setup(page, [row]);
  const card = page.getByRole("group", { name: "AI Chrome：需要你在 AI Chrome 里操作" });
  await expect(card).toContainText("bank.example/login");
  await expect(card).toContainText("请在页面上完成短信验证");
  await expect(card.getByRole("img")).toHaveCount(0);
  expect(shots).toBe(0);
  await press(info, card.getByRole("button", { name: "展开 bank.example/login 的画面" }));
  await expect(card.getByRole("img", { name: "bank.example/login 的画面" })).toBeVisible();
  await expect.poll(() => shots).toBe(1);
  await card.screenshot({ path: info.outputPath("user-browser-card.png") });

  // Taking over opens the live page; input goes out only now.
  await press(info, card.getByRole("button", { name: "接管", exact: true }));
  const dialog = page.getByRole("dialog", { name: "Mac 上的 AI Chrome" });
  const live = dialog.getByRole("application", { name: "页面画面" });
  await expect(live).toBeVisible();
  await expect(dialog.locator("canvas.user-browser-picture")).toHaveJSProperty("width", 192);
  expect(controls).toEqual(["take"]);
  const box = (await live.boundingBox())!;
  const picture = () =>
    dialog.locator("canvas.user-browser-picture").evaluate((el) => el.getBoundingClientRect().width);
  if (info.project.use.hasTouch) {
    // A tap is a click, sent once it is clear no second tap follows.
    await live.tap({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect.poll(() => messages().find((m) => m.t === "click")).toMatchObject({ t: "click", button: "left" });
  } else {
    // The mouse is a mouse: press and release where it is, its wheel scrolls the page, and a click lets the keyboard type into it.
    await live.click({ position: { x: box.width / 2, y: box.height / 2 } });
    await expect
      .poll(() =>
        messages()
          .filter((m) => m.t === "pointer" && m.phase !== "move")
          .map((m) => m.phase),
      )
      .toEqual(["down", "up"]);
    await page.mouse.wheel(0, 300);
    await expect.poll(() => messages().find((m) => m.t === "wheel")).toMatchObject({ dx: 0, dy: 300 });
    await page.keyboard.type("ab");
    await page.keyboard.press("Enter");
    await expect
      .poll(() =>
        messages()
          .filter((m) => m.t === "text" || m.t === "key")
          .map((m) => m.s ?? m.k),
      )
      .toEqual(["a", "b", "Enter"]);
  }
  if (info.project.name === "mobile") {
    const cdp = await page.context().newCDPSession(page);
    const c = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    // One finger up scrolls the page down (the zoomed picture has no height to move); two fingers zoom the picture.
    await cdp.send("Input.synthesizeScrollGesture", {
      x: c.x,
      y: c.y,
      xDistance: 0,
      yDistance: -200,
      gestureSourceType: "touch",
      speed: 600,
    });
    await expect
      .poll(() =>
        messages()
          .filter((m) => m.t === "wheel")
          .reduce((n, m) => n + Number(m.dy), 0),
      )
      .toBeGreaterThan(300);
    const before = await picture();
    await cdp.send("Input.synthesizePinchGesture", {
      x: c.x,
      y: c.y,
      scaleFactor: 2,
      relativeSpeed: 600,
      gestureSourceType: "touch",
    });
    await expect.poll(picture).toBeGreaterThan(before * 1.6);
    // A long press holds the mouse button; moving then drags (a slider, a "press and hold" check).
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: c.x, y: c.y }] });
    await expect.poll(() => messages().some((m) => m.t === "pointer" && m.phase === "down")).toBe(true);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: c.x + 40, y: c.y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect
      .poll(() =>
        messages()
          .filter((m) => m.t === "pointer")
          .map((m) => m.phase),
      )
      .toEqual(["down", "move", "up"]);
  }
  await dialog.getByRole("textbox", { name: "发送到页面的文字" }).fill("123456");
  await dialog.getByRole("button", { name: "发送", exact: true }).click();
  await expect
    .poll(() => messages().find((m) => m.t === "text" && m.s === "123456"))
    .toEqual({ t: "text", s: "123456" });
  await page.screenshot({ path: info.outputPath("user-browser-live.png") });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);

  // Done hands the page back to the waiting agent.
  await dialog.getByRole("button", { name: "完成，继续", exact: true }).click();
  expect(controls).toEqual(["take", "release"]);
  await expect(dialog.getByRole("button", { name: "接管", exact: true })).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "发送到页面的文字" })).toHaveCount(0);
});
test("card titles lead in the text colour, and a failure's status word is red, in both themes", async ({ page }) => {
  const rows: Task[] = [
    { ...task(1, "completed"), result: "已办好。", completedAt: 2001 },
    { ...task(2, "failed"), error: "网络超时", completedAt: 2002 },
    { ...task(3, "unknown"), error: "连接中断，结果未知", completedAt: 2003 },
    { ...task(4, "interrupted"), completedAt: 2004 },
    { ...task(5), messages: ["正在查资料。"] },
    { ...task(6, "needs_input"), clarification: "几位用餐？", options: ["2 位", "4 位"] },
  ];
  await setup(page, rows);
  /** What a theme colour token resolves to right now, as the browser writes colours. */
  const token = (name: string) =>
    page.evaluate((name) => {
      const probe = document.body.appendChild(document.createElement("div"));
      probe.style.color = `var(${name})`;
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    }, name);
  const style = (target: Locator) =>
    target.evaluate((el) => {
      const s = getComputedStyle(el);
      return { size: parseFloat(s.fontSize), weight: Number(s.fontWeight), color: s.color };
    });
  const status = (id: string) => page.locator(`.task-report[data-task-id="${id}"] .task-report-heading > .muted`);
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    await expect(page.locator(".task-report")).toHaveCount(4);
    const text = await token("--text");
    for (const id of ["task-1", "task-2", "task-3", "task-4"]) {
      const title = await style(page.locator(`.task-report[data-task-id="${id}"] .task-report-title`));
      expect(title.size).toBe(14);
      expect(title.weight).toBeGreaterThanOrEqual(600);
      expect(title.color).toBe(text);
    }
    expect((await style(status("task-2"))).color).toBe(await token("--error"));
    expect((await style(status("task-3"))).color).toBe(await token("--error"));
    expect((await style(status("task-1"))).color).toBe(await token("--done"));
    expect((await style(status("task-4"))).color).toBe(await token("--text-dim"));
    const running = page.locator('.task-progress.turn-ai[data-progress-for="task-5"]');
    const progressTitle = await style(running.locator(".task-progress-title"));
    expect(progressTitle.size).toBe(14);
    expect(progressTitle.color).toBe(text);
    expect((await style(running.locator(".task-progress-label"))).size).toBeLessThanOrEqual(12);
    // Only the person's turn stays loud.
    const yours = await style(page.locator('.task-progress.turn-you[data-progress-for="task-6"] .task-progress-label'));
    expect(yours.color).toBe(await token("--you"));
    expect(yours.weight).toBeGreaterThanOrEqual(700);
    expect(yours.size).toBeGreaterThan(12);
  }
  // A long title is cut on one line, never pushing the page sideways.
  const long = "帮我把下周去杭州出差的高铁酒店和会议室全部订好并发日程提醒我";
  expect(long.length).toBe(30);
  rows[0]!.title = long;
  rows[4]!.title = long;
  await page.setViewportSize({ width: 360, height: 780 });
  for (const scheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
    for (const title of [
      page.locator('.task-report[data-task-id="task-1"] .task-report-title'),
      page.locator('.task-progress[data-progress-for="task-5"] .task-progress-title'),
    ]) {
      await expect(title).toHaveText(long);
      const box = await title.evaluate((el) => ({
        scroll: el.scrollWidth,
        client: el.clientWidth,
        height: el.getBoundingClientRect().height,
      }));
      expect(box.scroll).toBeGreaterThan(box.client);
      expect(box.height).toBeLessThanOrEqual(22);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }
});
