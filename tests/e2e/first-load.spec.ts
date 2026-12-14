import { test, expect } from "@playwright/test";
import { mockConsole } from "./mock-api";

const task = (i: number) => ({
  id: `task-${i}`,
  revision: 1,
  title: `任务 ${i}`,
  text: `第 ${i} 件事`,
  conversationId: `child-${i}`,
  status: "completed",
  result: `第 ${i} 件办完了。`,
  error: null,
  attachments: [],
  relatedTaskId: null,
  dependencies: [],
  approvals: 0,
  createdAt: 1000 + i * 1000,
  completedAt: 1500 + i * 1000,
});

test("opening the console: the drawn mark until the feed is here, then it fades to the conversation as it is", async ({
  page,
}, info) => {
  await mockConsole(page, { conversations: [] });
  let releaseSession!: () => void, releaseFeed!: () => void;
  const session = new Promise<void>((r) => {
    releaseSession = r;
  });
  const feed = new Promise<void>((r) => {
    releaseFeed = r;
  });
  await page.route(
    (url) => url.pathname === "/api/auth/session",
    async (r) => {
      await session;
      await r.fulfill({ json: { authenticated: true, username: "owner" } });
    },
  );
  let calls = 0;
  await page.route("**/api/main*", async (r) => {
    // The app's own first look answers at once; the feed's first load waits.
    if (++calls > 1) await feed;
    await r.fulfill({
      json: { mode: "tasks", version: "v1", tasks: Array.from({ length: 6 }, (_, k) => task(k + 1)), nextBefore: null },
    });
  });
  // The opening is reported once, step by step, when the mark lifts (src/ui/src/bootTiming.ts).
  const boots: Array<Record<string, unknown>> = [];
  await page.route("**/api/analytics", (r) => {
    const body = r.request().postDataJSON();
    if (body?.name === "boot_timing") boots.push(body.props);
    return r.fulfill({ status: 204, body: "" });
  });
  await page.goto("/");
  // Before the session answers: the loading screen shows the mark, and the page is not white.
  const boot = page.getByRole("status").filter({ hasText: "加载中…" });
  await expect(boot).toBeVisible();
  await expect(boot.locator(".loading-mark")).toBeVisible();
  const bg = await page.evaluate(() => getComputedStyle(document.querySelector(".boot-loading")!).backgroundColor);
  expect(bg).not.toBe("rgb(255, 255, 255)");
  await page.screenshot({ path: info.outputPath("boot.png") });

  releaseSession();
  // The console is there under it, but the feed has not come: still the mark, no placeholder, no empty state.
  const cover = page.locator(".boot-cover");
  await expect(cover).toBeVisible();
  await expect(page.locator(".task-feed")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator(".feed-skeleton, .feed-loading")).toHaveCount(0);
  await expect(page.getByText("你好，我是 Personal Agent")).toHaveCount(0);
  await expect(cover.locator(".loading-mark")).toBeVisible();

  // Released early in a drawing, the cover fades at once instead of waiting for the drawing to finish.
  await page.waitForFunction(() => performance.now() % 2800 < 1200);
  const released = await page.evaluate(() => performance.now());
  releaseFeed();
  await expect(page.locator(".msg.user", { hasText: "第 6 件事" })).toBeAttached();
  await expect(cover).toHaveClass(/lifting/);
  await expect(cover).toHaveCount(0, { timeout: 4000 });
  expect((await page.evaluate(() => performance.now())) - released).toBeLessThan(1000);
  await expect.poll(() => boots.length).toBe(1);
  const timing = boots[0]!;
  expect(Object.keys(timing).sort()).toEqual(["build", "cover", "dom", "feed", "page", "session", "ttfb", "version"]);
  // The build is the entry script's name, so an opening on an old saved page can be told apart.
  expect(timing.build).toMatch(/^index-[\w-]+$/);
  // In order along the opening: the session before the feed, the feed before the mark lifted.
  expect(timing.session as number).toBeGreaterThan(0);
  expect(timing.feed as number).toBeGreaterThan(timing.session as number);
  expect(timing.cover as number).toBeGreaterThanOrEqual(timing.feed as number);

  // The conversation is simply there: no message rising in, the latest at the bottom.
  const opacity = await page
    .locator(".task-feed .msg")
    .evaluateAll((els) => els.map((e) => getComputedStyle(e).opacity));
  expect(opacity.every((o) => o === "1")).toBe(true);
  await expect(page.locator(".msg.user", { hasText: "第 6 件事" })).toBeInViewport();
  expect(await page.locator(".task-feed").evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight)).toBeLessThan(
    80,
  );
  await page.screenshot({ path: info.outputPath("conversation.png") });
});

test("a feed that does not come gives the console back, with the mark loading in its place", async ({ page }) => {
  await mockConsole(page, { conversations: [] });
  let calls = 0;
  await page.route("**/api/main*", (r) =>
    ++calls === 1
      ? r.fulfill({ json: { mode: "tasks", version: "v1", tasks: [], nextBefore: null } })
      : new Promise(() => undefined),
  );
  await page.goto("/");
  await expect(page.locator(".boot-cover")).toBeVisible();
  await expect(page.locator(".boot-cover")).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(".feed-loading .loading-mark")).toBeVisible();
  await expect(page.getByText("你好，我是 Personal Agent")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toBeVisible();
});

test("an account with nothing yet is greeted once the feed answers, and a starter is sent with one tap", async ({
  page,
}, info) => {
  await mockConsole(page, { conversations: [] });
  const rows: Array<Record<string, unknown>> = [];
  await page.route("**/api/main*", (r) =>
    r.fulfill({ json: { mode: "tasks", version: `v${rows.length}`, tasks: rows, nextBefore: null } }),
  );
  await page.goto("/");
  await expect(page.getByText("你好，我是 Personal Agent")).toBeVisible();
  await expect(page.locator(".boot-cover")).toHaveCount(0);
  // Short: one line of welcome, three things it can do and two starters, all on the first screen.
  await expect(page.locator(".welcome-msg .welcome-beta")).toHaveText("限时内测 · GPT-6.2 Sol 免费使用");
  await expect(page.locator(".welcome-msg p:not(.welcome-beta)")).toHaveText(
    "要办的事直接告诉我，我在自己的电脑上替你办好。",
  );
  const features = page.locator(".welcome-features button");
  await expect(features).toHaveCount(3);
  await expect(features.nth(0)).toContainText("Sharepages 小程序");
  await expect(features.nth(1)).toContainText("共享知识库");
  await expect(features.nth(2)).toContainText("照片精修");
  const starters = page.locator(".welcome-starters button");
  await expect(starters).toHaveCount(2);
  for (const button of [...(await features.all()), ...(await starters.all())]) await expect(button).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath("welcome.png") });
  // A starter goes out at once as its own message; a draft already in the composer stays where it is.
  const bodies: Array<Record<string, any>> = [];
  await page.route("**/api/tasks", async (r) => {
    const body = r.request().postDataJSON();
    bodies.push(body);
    const sent = {
      ...task(1),
      id: "starter",
      title: "家庭记账小程序",
      text: body.text,
      status: "planning",
      result: null,
      completedAt: null,
      clientMessageId: body.clientMessageId,
      createdAt: Date.now(),
    };
    rows.push(sent);
    await r.fulfill({ status: 202, json: { task: sent, duplicate: false } });
  });
  const composer = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.fill("我自己的草稿");
  await features.nth(0).click();
  await expect.poll(() => bodies.length).toBe(1);
  expect(bodies[0]!.text).toMatch(/家庭记账小程序/);
  await expect(page.locator(".feed-welcome")).toHaveCount(0);
  await expect(composer).toHaveValue("我自己的草稿");
  await page.screenshot({ path: info.outputPath("starter-sent.png") });
});

test("a stylesheet lost on a poor network is asked for again, so the page is not left unstyled", async ({ page }) => {
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [], nextBefore: null } }));
  let failed = 0;
  await page.route(
    (url) => /^\/assets\/index-[^/]+\.css$/.test(url.pathname) && !url.search,
    (r) => {
      failed++;
      return r.abort("connectionreset");
    },
  );
  await page.goto("/");
  await expect
    .poll(() => page.evaluate(() => [...document.styleSheets].some((s) => s.href?.includes("?retry="))))
    .toBe(true);
  expect(failed).toBe(1);
  const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(bg).not.toBe("rgba(0, 0, 0, 0)");
});
