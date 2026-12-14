import { test, expect } from "@playwright/test";
import { mockConsole } from "./mock-api";

/** A picture of the given shape, drawn as SVG so the test carries no binary fixtures. */
const picture = (w: number, h: number, a: string, b: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w * 0.7}" cy="${h * 0.35}" r="${Math.min(w, h) * 0.16}" fill="#fff8"/></svg>`;
const pictures: Record<string, string> = {
  "/home/gem/workspace/uploads/IMG_1378.png": picture(1170, 2532, "#3a3f8f", "#d98a5b"),
  "/home/gem/workspace/uploads/a.jpg": picture(1600, 1200, "#1f6f5c", "#9fd8b0"),
  "/home/gem/workspace/uploads/b.jpg": picture(1200, 1200, "#6b4fe0", "#f0b2d0"),
  "/home/gem/workspace/uploads/c.jpg": picture(900, 1200, "#a15f00", "#ffd38a"),
};
const att = (path: string) => ({
  path,
  name: path.split("/").pop()!,
  size: 120_000,
  mimeType: path.endsWith(".pdf") ? "application/pdf" : "image/png",
});
const base = {
  revision: 1,
  error: null,
  relatedTaskId: null,
  dependencies: [],
  approvals: 0,
  status: "completed",
  result: "好的，已经看过了。",
};

test("pictures the person sent show as pictures, files as cards under them", async ({ page }, info) => {
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/documents/image*", (r) => {
    const svg = pictures[new URL(r.request().url()).searchParams.get("path")!];
    return svg ? r.fulfill({ contentType: "image/svg+xml", body: svg }) : r.fulfill({ status: 404, body: "missing" });
  });
  const tasks = [
    {
      ...base,
      id: "t1",
      title: "导读博客",
      text: "帮我找到这篇博客并中文导读",
      conversationId: "c1",
      attachments: [att("/home/gem/workspace/uploads/IMG_1378.png")],
      createdAt: Date.now() - 600_000,
      completedAt: Date.now() - 500_000,
    },
    {
      ...base,
      id: "t2",
      title: "整理照片",
      text: "这几张照片和行程单一起整理一下",
      conversationId: "c2",
      attachments: ["a.jpg", "b.jpg", "c.jpg"]
        .map((n) => att(`/home/gem/workspace/uploads/${n}`))
        .concat(att("/home/gem/workspace/uploads/行程单.pdf")),
      createdAt: Date.now() - 60_000,
      completedAt: Date.now() - 30_000,
    },
  ];
  await page.route("**/api/main*", (r) =>
    r.fulfill({ json: { mode: "tasks", version: "v1", tasks, nextBefore: null } }),
  );
  await page.goto("/");

  const first = page.locator(".msg.user").filter({ hasText: "中文导读" });
  const single = first.locator('[data-testid="file-card"][data-kind="image"]');
  // The feed opens at the latest message; pictures load as they come near.
  await single.scrollIntoViewIfNeeded();
  await expect(single.getByTestId("file-card-thumb")).toBeVisible({ timeout: 60_000 });
  // The picture keeps its own (portrait) shape and no file name or "点击预览" line.
  // A tall screenshot is shown narrower and cut at 3:4, not as a long strip.
  await expect
    .poll(async () => {
      const b = (await single.boundingBox())!;
      return b.height / b.width;
    })
    .toBeCloseTo(4 / 3, 1);
  expect((await single.boundingBox())!.height).toBeLessThanOrEqual(280);
  await page.screenshot({ path: info.outputPath("sent-tall.png") });
  await expect(first).not.toContainText("点击预览");
  await expect(single.getByRole("link", { name: "下载 IMG_1378.png" })).toHaveAttribute("download", "IMG_1378.png");

  const second = page.locator(".msg.user").filter({ hasText: "行程单一起" });
  await expect(second.locator('[data-kind="image"] [data-testid="file-card-thumb"]')).toHaveCount(3);
  await expect(second.locator('[data-testid="file-card"][data-kind="pdf"]')).toContainText("行程单.pdf");
  // Nothing spills sideways on a phone.
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  await second.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath("sent-attachments.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));
  await page.screenshot({ path: info.outputPath("sent-attachments-dark.png") });

  // Tapping the picture opens its preview.
  await single.getByRole("button", { name: "预览 IMG_1378.png" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("pictures are kept on the device: reopening shows them at once and asks behind them whether a workspace picture changed", async ({
  page,
}, info) => {
  // Playwright's WebKit cannot fulfill a 304; there an unanswered check stands in (the kept copy is shown either way).
  const no304 = info.project.name === "mobile-webkit";
  await mockConsole(page, { conversations: [] });
  const PATH = "/home/gem/workspace/uploads/a.jpg",
    WEB = "https://m.media-amazon.com/images/I/saros.jpg";
  // The file as first written (1600 wide) and as written again (900 wide).
  const bodies: Record<string, string> = { '"v1"': pictures[PATH], '"v2"': picture(900, 1200, "#a15f00", "#ffd38a") };
  const asked: Array<{ known: string | null }> = [];
  let webAsked = 0,
    version = '"v1"';
  // While set, the image endpoint does not answer: a sandbox that is slow to reach.
  let held: Promise<void> | null = null;
  await page.route("**/api/documents/image*", async (r) => {
    const known = new URL(r.request().url()).searchParams.get("known");
    asked.push({ known });
    if (held) await held;
    if (known === version) return no304 ? r.abort("failed") : r.fulfill({ status: 304, headers: { etag: version } });
    return r.fulfill({ contentType: "image/svg+xml", headers: { etag: version }, body: bodies[version] });
  });
  await page.route("**/api/documents/web-image*", (r) => {
    webAsked++;
    return r.fulfill({ contentType: "image/svg+xml", body: pictures[PATH] });
  });
  const products = [{ name: "Roborock Saros 10R", image: WEB, price: "$899", store: "Amazon" }];
  const tasks = [
    {
      ...base,
      id: "t1",
      title: "看图",
      text: "看看这张",
      conversationId: "c1",
      attachments: [att(PATH)],
      result: `比价：\n\n\`\`\`products\n${JSON.stringify(products)}\n\`\`\``,
      createdAt: Date.now() - 60_000,
      completedAt: Date.now() - 30_000,
    },
  ];
  await page.route("**/api/main*", (r) =>
    r.fulfill({ json: { mode: "tasks", version: "v1", tasks, nextBefore: null } }),
  );
  const thumb = page.locator('.msg.user [data-testid="file-card-thumb"]');
  const drawn = () => thumb.evaluate((el) => (el as HTMLImageElement).naturalWidth).catch(() => 0);

  await page.goto("/");
  await expect.poll(drawn, { timeout: 60_000 }).toBe(1600);
  await expect.poll(() => webAsked).toBe(1);
  expect(asked).toEqual([{ known: null }]);

  // Reopening: the kept picture is drawn while the check is still unanswered, and the web picture is not asked at all.
  let answer = () => {};
  held = new Promise((resolve) => {
    answer = resolve;
  });
  await page.reload();
  await expect.poll(() => asked.length).toBe(2);
  await expect.poll(drawn, { timeout: 15_000 }).toBe(1600);
  expect(asked.at(-1)).toEqual({ known: '"v1"' });
  held = null;
  answer();
  await page.waitForTimeout(500);
  expect(webAsked).toBe(1);
  expect(await drawn()).toBe(1600);

  // The file was written again: the kept picture shows first, then the new one replaces it and is kept.
  version = '"v2"';
  held = new Promise((resolve) => {
    answer = resolve;
  });
  await page.reload();
  await expect.poll(() => asked.length).toBe(3);
  await expect.poll(drawn, { timeout: 15_000 }).toBe(1600);
  held = null;
  answer();
  await expect.poll(drawn, { timeout: 15_000 }).toBe(900);
  expect(asked.at(-1)).toEqual({ known: '"v1"' });
  await page.reload();
  await expect.poll(drawn, { timeout: 60_000 }).toBe(900);
  await expect.poll(() => asked.at(-1)).toEqual({ known: '"v2"' });

  const keptCount = () =>
    page.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const req = indexedDB.open("pa-images");
          req.onsuccess = () => {
            const c = req.result.transaction("meta").objectStore("meta").count();
            c.onsuccess = () => {
              resolve(c.result);
              req.result.close();
            };
          };
        }),
    );
  expect(await keptCount()).toBe(2);

  // Offline: the kept copy is still shown.
  await page.unroute("**/api/documents/image*");
  await page.route("**/api/documents/image*", (r) => r.abort("internetdisconnected"));
  await page.reload();
  await expect.poll(drawn, { timeout: 60_000 }).toBeGreaterThan(0);

  // A file that is gone takes its kept copy with it: the next opening asks afresh and says it is missing.
  await page.unroute("**/api/documents/image*");
  await page.route("**/api/documents/image*", (r) => {
    asked.push({ known: new URL(r.request().url()).searchParams.get("known") });
    return r.fulfill({ status: 404, json: { error: "not_found" } });
  });
  await page.reload();
  await expect.poll(keptCount).toBe(1);
  await page.reload();
  await expect.poll(() => asked.at(-1)).toEqual({ known: null });
  await expect(thumb).toHaveCount(0);

  // Signing out takes the account's pictures off the device.
  await page.route("**/api/auth/logout", (r) => r.fulfill({ json: { ok: true } }));
  if (info.project.name !== "desktop")
    await page
      .getByRole("button", { name: /菜单|导航/ })
      .first()
      .click();
  await page.getByRole("button", { name: "配置", exact: true }).click();
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect.poll(keptCount).toBe(0);
});

test("the composer shows what is about to be sent as thumbnails, and a sent picture appears without fetching it back", async ({
  page,
}, info) => {
  await mockConsole(page, { conversations: [] });
  const PNG = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000020000000108020000007b40e8dd0000000f49444154789c63f8cfc0c0b0200000079101f0e7755c1d0000000049454e44ae426082",
    "hex",
  );
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/api/sandbox/upload*", async (r) => {
    await gate;
    const name = JSON.parse(r.request().postData() ?? "{}").name as string;
    const image = name.endsWith(".png");
    return r.fulfill({
      json: {
        path: `/home/gem/workspace/uploads/${name}`,
        name,
        kind: image ? "image" : "file",
        size: image ? 160_000 : 48_000,
      },
    });
  });
  const fetched: string[] = [];
  await page.route("**/api/documents/image*", (r) => {
    fetched.push(r.request().url());
    return r.fulfill({ contentType: "image/png", body: PNG });
  });
  let tasks: unknown[] = [];
  await page.route("**/api/main*", (r) =>
    r.fulfill({ json: { mode: "tasks", version: `v${tasks.length}`, tasks, nextBefore: null } }),
  );
  await page.route("**/api/tasks", async (r) => {
    const body = JSON.parse(r.request().postData()!);
    const task = {
      ...base,
      id: "t-new",
      title: "看看",
      text: body.text,
      conversationId: "c-new",
      attachments: body.attachments,
      status: "planning",
      result: null,
      createdAt: Date.now(),
      completedAt: null,
    };
    tasks = [task];
    return r.fulfill({ json: { task, duplicate: false } });
  });
  await page.goto("/");
  await page.getByTestId("attachment-input").setInputFiles([
    { name: "截图.png", mimeType: "image/png", buffer: PNG },
    { name: "行程单.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n") },
  ]);
  const tray = page.locator(".composer .composer-tray");
  // While uploading: the picture already shows (from the device), dimmed with a spinner.
  await expect(tray.getByLabel("正在上传 截图.png").locator("img")).toBeVisible();
  release();
  const picture = tray.locator(".chip", { hasText: "截图.png" });
  await expect(picture.locator("img")).toBeVisible();
  await expect
    .poll(() => picture.locator("img").evaluate((el) => (el as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  await expect(tray.locator(".chip", { hasText: "行程单.pdf" })).toContainText("PDF");
  await expect(tray.locator(".uploading")).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
  await page.getByRole("textbox", { name: "消息" }).fill("看看这张截图和行程单");
  await page.screenshot({ path: info.outputPath("composer-tray.png") });

  // Removing one leaves the other.
  await tray.locator(".chip", { hasText: "行程单.pdf" }).getByRole("button", { name: "移除附件" }).click();
  await expect(tray.locator(".chip")).toHaveCount(1);

  await page.getByRole("button", { name: "发送" }).click();
  await expect(tray).toHaveCount(0);
  const sent = page.locator('.msg.user [data-testid="file-card-thumb"]');
  await expect.poll(() => sent.evaluate((el) => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(fetched).toEqual([]);
  await page.screenshot({ path: info.outputPath("sent-after-tray.png") });
});

test("ten photos picked at once all go with the message; past twenty the first twenty go and the composer says so", async ({
  page,
}) => {
  await mockConsole(page, { conversations: [] });
  const PNG = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000020000000108020000007b40e8dd0000000f49444154789c63f8cfc0c0b0200000079101f0e7755c1d0000000049454e44ae426082",
    "hex",
  );
  await page.route("**/api/sandbox/upload*", (r) => {
    const name = JSON.parse(r.request().postData() ?? "{}").name as string;
    return r.fulfill({ json: { path: `/home/gem/workspace/uploads/${name}`, name, kind: "image", size: 160_000 } });
  });
  await page.route("**/api/documents/image*", (r) => r.fulfill({ contentType: "image/png", body: PNG }));
  let tasks: unknown[] = [];
  const sent: Array<{ attachments: unknown[] }> = [];
  await page.route("**/api/main*", (r) =>
    r.fulfill({ json: { mode: "tasks", version: `v${tasks.length}`, tasks, nextBefore: null } }),
  );
  await page.route("**/api/tasks", async (r) => {
    const body = JSON.parse(r.request().postData()!);
    sent.push(body);
    const task = {
      ...base,
      id: `t-${sent.length}`,
      title: "摄影棚修图",
      text: body.text,
      conversationId: `c-${sent.length}`,
      attachments: body.attachments,
      status: "planning",
      result: null,
      createdAt: Date.now(),
      completedAt: null,
    };
    tasks = [...tasks, task];
    return r.fulfill({ status: 202, json: { task, duplicate: false } });
  });
  const photos = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `DSC000${String(i).padStart(2, "0")}.png`,
      mimeType: "image/png",
      buffer: PNG,
    }));
  await page.goto("/");
  const tray = page.locator(".composer .composer-tray");
  await page.getByTestId("attachment-input").setInputFiles(photos(10));
  await expect(tray.locator(".chip:not(.uploading)")).toHaveCount(10);
  await expect(page.getByText(/一次最多发/)).toHaveCount(0);
  await page.getByRole("textbox", { name: "消息" }).fill("这些都按摄影棚效果p一下");
  await page.getByRole("button", { name: "发送" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.attachments).toHaveLength(10);

  await page.getByTestId("attachment-input").setInputFiles(photos(25));
  await expect(tray.locator(".chip:not(.uploading)")).toHaveCount(20);
  await expect(page.getByText("一次最多发 20 个附件，已加入前 20 个")).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
  ).toBeLessThanOrEqual(0);
});
