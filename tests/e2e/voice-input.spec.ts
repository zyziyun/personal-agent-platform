import { test, expect, type Page } from "@playwright/test";
import { mockConsole } from "./mock-api";

// Chromium's fake microphone (a tone) stands in for a voice; the speech server is mocked.
test.use({ launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] } });

async function open(
  page: Page,
  opts: { enabled?: boolean; heard?: string; locales?: string[] | null; hang?: number; stall?: number } = {},
) {
  const posted: Buffer[] = [];
  const warms: number[] = [],
    timings: Record<string, unknown>[] = [];
  await mockConsole(page, { conversations: [] });
  await page.route(
    (url) => url.pathname === "/api/asr/warm",
    (r) => {
      warms.push(Date.now());
      return r.fulfill({ status: 204 });
    },
  );
  await page.route(
    (url) => url.pathname === "/api/asr/timing",
    (r) => {
      timings.push(r.request().postDataJSON());
      return r.fulfill({ status: 204 });
    },
  );
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [], nextBefore: null } }));
  await page.route(
    (url) => url.pathname === "/api/asr",
    async (r) => {
      if (r.request().method() === "GET")
        return r.fulfill({
          json: {
            enabled: opts.enabled ?? true,
            ...(opts.locales === null ? {} : { locales: opts.locales ?? ["zh-CN", "zh-TW", "en"] }),
          },
        });
      posted.push(Buffer.from((r.request().postDataJSON() as { audioBase64: string }).audioBase64, "base64"));
      // A server that never answers.
      if (posted.length <= (opts.hang ?? 0)) return;
      await r.fulfill({ json: { text: opts.heard ?? "打开走廊灯。", ref: "ref-1" } });
    },
  );
  // An upload stuck on the phone's network: the first `stall` recordings never leave the browser.
  if (opts.stall)
    await page.addInitScript((stall) => {
      const open = XMLHttpRequest.prototype.open,
        send = XMLHttpRequest.prototype.send;
      let stalled = 0;
      XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest & { asr?: boolean },
        method: string,
        url: string | URL,
      ) {
        this.asr = String(url).endsWith("/api/asr");
        return open.call(this, method, url, true);
      } as typeof XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.send = function (
        this: XMLHttpRequest & { asr?: boolean },
        body?: Document | XMLHttpRequestBodyInit | null,
      ) {
        if (this.asr && stalled < stall) {
          // It starts uploading and never finishes.
          stalled += 1;
          this.upload.dispatchEvent(new ProgressEvent("loadstart"));
          this.abort = () => {
            this.dispatchEvent(new ProgressEvent("abort"));
          };
          return;
        }
        return send.call(this, body);
      };
    }, opts.stall);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  return Object.assign(posted, { warms, timings });
}

test("records from the microphone, sends 16 kHz mono WAV and adds what was said to the draft", async ({
  page,
}, info) => {
  const posted = await open(page);
  const composer = page.locator(".composer"),
    input = page.getByRole("textbox", { name: "消息", exact: true });
  const mic = composer.getByRole("button", { name: "语音输入" });
  await expect(mic).toBeVisible();
  await input.fill("已有内容，");
  await mic.click();
  const stop = composer.getByRole("button", { name: /停止录音/ });
  await expect(stop).toHaveAttribute("aria-pressed", "true");
  await expect(stop).toHaveClass(/recording/);
  // The ring follows the fake microphone, which beeps about twice a second.
  await expect
    .poll(() => stop.evaluate((el) => Number(el.style.getPropertyValue("--voice-level"))), {
      intervals: [50],
      timeout: 3000,
    })
    .toBeGreaterThan(0.3);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: info.outputPath("recording.png") });
  await stop.click();
  await expect(input).toHaveValue("已有内容，打开走廊灯。");
  await expect(mic).toBeEnabled();
  await expect(input).toBeFocused();

  expect(posted).toHaveLength(1);
  const wav = posted[0]!;
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
  expect(wav.readUInt16LE(20)).toBe(1); // PCM
  expect(wav.readUInt16LE(22)).toBe(1); // mono
  expect(wav.readUInt32LE(24)).toBe(16_000);
  expect(wav.readUInt16LE(34)).toBe(16);
  const seconds = wav.readUInt32LE(40) / 2 / 16_000;
  expect(seconds).toBeGreaterThan(1);
  expect(seconds).toBeLessThan(5);
  // The fake microphone's tone is in there, not silence.
  let peak = 0;
  for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
  expect(peak).toBeGreaterThan(1000);
  // The speech server is woken as recording starts, and the console reports its side of the timing.
  expect(posted.warms.length).toBeGreaterThanOrEqual(1);
  await expect.poll(() => posted.timings.length).toBe(1);
  expect(posted.timings[0]).toMatchObject({
    ref: "ref-1",
    prepareMs: expect.any(Number),
    roundTripMs: expect.any(Number),
    attempts: 1,
  });
  // WebKit (the iPhone) says when the upload is done; Chromium under Playwright's interception does not.
  if (info.project.name === "mobile-webkit") expect(posted.timings[0]!.uploadMs).toEqual(expect.any(Number));
  await page.screenshot({ path: info.outputPath("transcribed.png") });
});

test("a tap while the words come back cancels: nothing is added and nothing is said", async ({ page }, info) => {
  const posted = await open(page, { hang: 1 });
  const composer = page.locator(".composer"),
    input = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.getByRole("button", { name: "语音输入" }).click();
  await page.waitForTimeout(1200);
  await composer.getByRole("button", { name: /停止录音/ }).click();
  const cancel = composer.getByRole("button", { name: "识别中，点按取消" });
  await expect(cancel).toBeEnabled();
  await page.screenshot({ path: info.outputPath("transcribing.png") });
  await cancel.click();
  const mic = composer.getByRole("button", { name: "语音输入" });
  await expect(mic).toBeEnabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(input).toHaveValue("");
  expect(posted).toHaveLength(1);
});

test("an upload that stalls is sent again, and the words still arrive", async ({ page }) => {
  const posted = await open(page, { stall: 1 });
  const composer = page.locator(".composer"),
    input = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.getByRole("button", { name: "语音输入" }).click();
  await page.waitForTimeout(1200);
  await composer.getByRole("button", { name: /停止录音/ }).click();
  // The first upload is given about four seconds for this short clip.
  await expect(input).toHaveValue("打开走廊灯。", { timeout: 15_000 });
  expect(posted).toHaveLength(1);
  await expect.poll(() => posted.timings.length).toBe(1);
  expect(posted.timings[0]).toMatchObject({ attempts: 2 });
});

test("says so when nothing was heard", async ({ page }) => {
  await open(page, { heard: "" });
  const mic = page.getByRole("button", { name: "语音输入" });
  await mic.click();
  await page.waitForTimeout(1200);
  await page.getByRole("button", { name: /停止录音/ }).click();
  await expect(page.getByRole("alert")).toContainText("没听清");
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toHaveValue("");
});

test("a tap shorter than a second is ignored: nothing is sent and nothing is said", async ({ page }) => {
  const posted = await open(page);
  const composer = page.locator(".composer"),
    input = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.getByRole("button", { name: "语音输入" }).click();
  await composer.getByRole("button", { name: /停止录音/ }).click();
  const mic = composer.getByRole("button", { name: "语音输入" });
  await expect(mic).toBeEnabled();
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await page.waitForTimeout(500);
  expect(posted).toHaveLength(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(input).toHaveValue("");
});

test("has no microphone when no speech recognizer is configured", async ({ page }) => {
  await open(page, { enabled: false });
  await expect(page.locator(".composer .file-button")).toBeVisible();
  await expect(page.getByRole("button", { name: "语音输入" })).toHaveCount(0);
});

test("an older control plane that lists no languages still offers the microphone", async ({ page }) => {
  await open(page, { locales: null });
  await expect(page.getByRole("button", { name: "语音输入" })).toBeVisible();
});

test.describe("in a language the speech server does not hear", () => {
  test.use({ locale: "es-ES" });
  test("has no microphone", async ({ page }) => {
    await open(page);
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect(page.locator(".composer .file-button")).toBeVisible();
    await expect(page.getByTestId("voice-button")).toHaveCount(0);
  });
});

test("on a phone the microphone sits beside send without covering the text", async ({ page }, info) => {
  test.skip(!info.project.name.startsWith("mobile"));
  await open(page);
  const composer = page.locator(".composer"),
    input = page.getByRole("textbox", { name: "消息", exact: true });
  for (const width of [390, 360]) {
    await page.setViewportSize({ width, height: 844 });
    await input.evaluate((n) => n.blur());
    const mic = (await composer.getByRole("button", { name: "语音输入" }).boundingBox())!;
    const send = (await composer.getByRole("button", { name: "发送", exact: true }).boundingBox())!;
    const attach = (await composer.locator(".file-button").boundingBox())!;
    expect(mic.width).toBeGreaterThanOrEqual(44);
    expect(mic.x + mic.width).toBeLessThanOrEqual(send.x + 1);
    expect(mic.x).toBeGreaterThan(attach.x + attach.width);
    const field = await input.evaluate((n) => {
      const r = n.getBoundingClientRect(),
        s = getComputedStyle(n);
      return { right: r.right - parseFloat(s.paddingRight) };
    });
    expect(field.right).toBeLessThanOrEqual(mic.x + 1);
    await page.screenshot({ path: info.outputPath(`idle-${width}.png`) });
  }
});
