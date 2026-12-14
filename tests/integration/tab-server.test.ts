import { afterAll, beforeAll, expect, it } from "vitest";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { chromium, type Browser } from "playwright-core";
import { patchedPatchright } from "../helpers/patchright.js";

// The real tab server against a real headless Chromium over CDP. CI has no
// browser installed, so the test only runs where Playwright's Chromium exists.
const hasChromium = fs.existsSync(chromium.executablePath());
const require = createRequire(import.meta.url);
const SCRIPT = require.resolve("../../src/control/browser/scripts/tab-server.cjs");

async function freePort(): Promise<number> {
  return await new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

let browser: Browser;
let patchright = "";
let cgroup = "";
/** The fake cgroup the server reads: a 1 GB limit (or `max` bytes), `fraction` of it in use. */
const setMemory = (fraction: number, kills = 0, max = 1e9) => {
  fs.writeFileSync(path.join(cgroup, "memory.max"), `${max}\n`);
  fs.writeFileSync(path.join(cgroup, "memory.current"), `${Math.round(fraction * max)}\n`);
  fs.writeFileSync(path.join(cgroup, "memory.stat"), "anon 1\ninactive_file 0\n");
  fs.writeFileSync(path.join(cgroup, "memory.events"), `oom 0\noom_kill ${kills}\n`);
};
let base = "";
let server: import("node:http").Server;
let readyServer: http.Server;
let readyCalls = 0;
let readyStatus = 200;

/** Load a fresh copy of the server module (a restart), listening on its own port. */
async function startServer(): Promise<void> {
  delete require.cache[SCRIPT];
  server = (require(SCRIPT) as { server: import("node:http").Server }).server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

beforeAll(async () => {
  if (!hasChromium) return;
  const cdpPort = await freePort();
  readyServer = http.createServer(async (req, res) => {
    readyCalls += 1;
    expect(req.method).toBe("POST");
    expect(req.headers.authorization).toBe("Bearer test-ready-token");
    // No Chromium exists until a real tool call passes the recovery barrier.
    if (readyStatus === 200 && !browser)
      browser = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${cdpPort}`] });
    res.writeHead(readyStatus).end();
  });
  await new Promise<void>((resolve) => readyServer.listen(0, "127.0.0.1", resolve));
  process.env.PA_TABS_READY_URL = `http://127.0.0.1:${(readyServer.address() as net.AddressInfo).port}/browser/ready`;
  process.env.PA_TABS_READY_TOKEN = "test-ready-token";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tabs-"));
  process.env.PA_TABS_CDP = `http://127.0.0.1:${cdpPort}`;
  // The library as the sandbox runs it: patched by the build (scripts/patchright-patch.mjs).
  patchright = await patchedPatchright();
  process.env.PA_TABS_PLAYWRIGHT = patchright;
  process.env.PA_TABS_OUTPUT = dir;
  process.env.PA_TABS_WORKSPACE = path.join(dir, "workspace");
  cgroup = path.join(dir, "cgroup");
  fs.mkdirSync(cgroup);
  setMemory(0.1);
  process.env.PA_TABS_CGROUP = cgroup;
  process.env.PA_TABS_PERSON_IDLE_MS = "300";
  process.env.PA_TABS_STRAY_IDLE_MS = "300";
  process.env.PA_TABS_SPARE_IDLE_MS = "300";
  process.env.PA_TABS_STATE = path.join(dir, "state.json");
  process.env.PA_TABS_MAX_FINISHED = "2";
  process.env.PA_TABS_HUMAN_WAIT_MS = "3000";
  process.env.PA_TABS_TOOL_DEADLINE_MS = "4000";
  process.env.PA_TABS_PROBE_MS = "1500";
  process.env.PA_TABS_VAULT_STEP_MS = "1200";
  process.env.PA_TABS_CONSOLE_HOST = "console.example";
  process.env.PA_TABS_WORKSPACE_HOST = "workspace.example";
  await startServer();
});

afterAll(async () => {
  if (!hasChromium) return;
  server.close();
  readyServer.close();
  delete process.env.PA_TABS_READY_URL;
  delete process.env.PA_TABS_READY_TOKEN;
  await browser.close();
  fs.rmSync(patchright, { recursive: true, force: true });
});

type Rpc = {
  result?: { content: Array<{ type: string; text?: string }>; isError?: boolean };
  error?: { message: string };
};
async function call(
  task: string | null,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Rpc> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (task) Object.assign(headers, { "x-pa-task": task, "x-pa-task-title": encodeURIComponent(`任务${task}`) });
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers,
    signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return (await res.json()) as Rpc;
}
const text = (r: Rpc) => (r.result?.content ?? []).map((c) => c.text ?? "<image>").join("\n");
const post = async (route: string, body: unknown = {}) =>
  (await fetch(`${base}${route}`, { method: "POST", body: JSON.stringify(body) })).json();
type TabRecord = {
  id: string;
  key: string;
  title: string;
  finishedAt: number | null;
  holder: string;
  request: { reason: string } | null;
  url?: string;
  loginReport?: unknown;
};
const records = async (key?: string) =>
  ((await (await fetch(`${base}/tabs${key ? `?key=${key}` : ""}`)).json()) as { tabs: TabRecord[] }).tabs;
const control = async (tab: string, action: string, key?: string) =>
  fetch(`${base}/control`, { method: "POST", body: JSON.stringify({ tab, action, key }) });
const page = (title: string, body: string) =>
  `data:text/html,<title>${title}</title><p id="p">${body}</p><input id="q"><a href="data:text/html,<title>Next</title>next">go</a>`;
const tabIdOf = (r: Rpc) => /Tab (t\d+)/.exec(text(r))?.[1];

it.skipIf(!hasChromium)(
  "cold-starts on tool use, leaves metadata asleep and never navigates after recovery fails",
  async () => {
    const before = readyCalls;
    await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(readyCalls).toBe(before);
    expect(browser).toBeUndefined();
    readyStatus = 503;
    try {
      const failed = await call("lazy", "browser_navigate", { url: page("lazy", "must not open") });
      expect(failed.result?.isError).toBe(true);
      expect(text(failed)).toContain("automatic recovery failed");
      expect(await records("lazy")).toEqual([]);
      expect(browser).toBeUndefined();
    } finally {
      readyStatus = 200;
    }
    const opened = await call("lazy", "browser_navigate", { url: page("lazy", "recovered") });
    expect(opened.result?.isError).not.toBe(true);
    expect(text(await call("lazy", "browser_get_text"))).toContain("recovered");
    await call("lazy", "browser_tab_close");
    expect(readyCalls).toBe(before + 4);
  },
);

it.skipIf(!hasChromium)(
  "never opens the console it runs in, nor asks to sign in to it, and says which tools to use instead",
  async () => {
    for (const [name, args] of [
      ["browser_navigate", { url: "https://console.example/u/owner?camera=x" }],
      ["browser_tab_new", { url: "https://app.console.example/" }],
    ] as const) {
      const refused = await call("own", name, args);
      expect(refused.result?.isError).toBe(true);
      expect(text(refused)).toContain("console.example is the console you are running in");
      expect(text(refused)).toContain("camera_recording_clip");
    }
    expect(await records("own")).toEqual([]);
    // Any other page still opens.
    expect((await call("own", "browser_navigate", { url: page("own", "not the console") })).result?.isError).not.toBe(
      true,
    );
    await call("own", "browser_tab_close");
  },
);

it.skipIf(!hasChromium)("tells the agent to retry a human check in a fresh tab before asking the person", async () => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  const instructions = ((await res.json()) as { result: { instructions: string } }).result.instructions;
  const rule = instructions.split("\n").find((line) => line.includes("Press & Hold"))!;
  expect(rule).toContain("browser_tab_new");
  expect(rule.indexOf("browser_tab_new")).toBeLessThan(rule.indexOf("browser_request_human"));
});

it.skipIf(!hasChromium)("records each tab's creator: it alone may act, others may only read", async () => {
  const [a, b] = await Promise.all([
    call("A", "browser_navigate", { url: page("Alpha", "alpha body") }),
    call("B", "browser_navigate", { url: page("Beta", "beta body") }),
  ]);
  const tabA = tabIdOf(a)!,
    tabB = tabIdOf(b)!;
  expect(tabA).not.toBe(tabB);
  expect(await records()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: tabA, key: "A", title: "任务A", finishedAt: null }),
      expect.objectContaining({ id: tabB, key: "B", title: "任务B", finishedAt: null }),
    ]),
  );

  // B sees A's tab as read-only, and may read it.
  expect(text(await call("B", "browser_tab_list"))).toMatch(new RegExp(`\\[${tabA}\\].*task "任务A", read-only`));
  expect(text(await call("B", "browser_get_text", { tab: tabA }))).toContain("alpha body");
  expect((await call("B", "browser_screenshot", { tab: tabA })).result?.content[0]?.type).toBe("image");
  // …but never act on it.
  for (const [tool, args] of [
    ["browser_click", { selector: "text=go" }],
    ["browser_fill", { selector: "#q", text: "x" }],
    ["browser_navigate", { url: "about:blank" }],
    ["browser_evaluate", { script: "1" }],
    ["browser_tab_close", {}],
  ] as const) {
    const r = await call("B", tool, { ...args, tab: tabA });
    expect(r.result?.isError, tool).toBe(true);
    expect(text(r)).toContain("other tasks have read-only access");
  }
  // The creator still acts on its own tab.
  await call("A", "browser_fill", { selector: "#q", text: "hello" });
  expect(text(await call("A", "browser_evaluate", { script: "document.querySelector('#q').value" }))).toBe("hello");
  expect(text(await call("B", "browser_get_text"))).toContain("beta body");
  // No identity: refused; unknown tab: a tool error, the server keeps serving.
  expect((await call(null, "browser_get_text")).error?.message).toBe("missing task identity");
  expect((await call("B", "browser_get_text", { tab: "t999" })).result?.isError).toBe(true);
  expect(text(await call("A", "browser_get_text"))).toContain("alpha body");
  // The agent's script runs in the page's own world, so it sees what the page's scripts defined.
  await call("G", "browser_navigate", {
    url: "data:text/html,<title>G</title><script>window.pageGlobal = 42</script>",
  });
  expect(text(await call("G", "browser_evaluate", { script: "window.pageGlobal" }))).toBe("42");
  await call("G", "browser_tab_close", {});
});

it.skipIf(!hasChromium)("keeps a finished task's tabs for a follow-up and destroys them on demand", async () => {
  const pages = async () =>
    ((await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{ type: string }>).filter(
      (t) => t.type === "page",
    ).length;
  const before = await pages();
  expect(await post("/finish", { key: "A" })).toEqual({ finished: 1 });
  expect(await pages()).toBe(before);
  // A follow-up turn of A continues on its tab, which is live again.
  expect(text(await call("A", "browser_get_text"))).toContain("alpha body");
  expect((await records()).find((t) => t.key === "A")?.finishedAt).toBeNull();

  // Pruning (before an idle release) closes only finished tasks' tabs.
  await post("/finish", { key: "B" });
  expect(await post("/prune")).toEqual({ closed: 1 });
  expect(await pages()).toBe(before - 1);
  expect((await records()).map((t) => t.key)).toEqual(["A"]);

  // At most two finished tabs are kept; the least recently used goes first.
  for (const k of ["C", "D", "E"]) {
    await call(k, "browser_navigate", { url: page(k, k) });
    await post("/finish", { key: k });
  }
  await call("F", "browser_navigate", { url: page("F", "f") });
  expect((await records()).map((t) => t.key).sort()).toEqual(["A", "D", "E", "F"]);
});

it.skipIf(!hasChromium)("re-claims recorded tabs after the server restarts", async () => {
  const beforeRestart = await records();
  server.close();
  await startServer();
  // The first tool call reconnects and matches Chromium's target ids to the record.
  expect(text(await call("A", "browser_get_text"))).toContain("alpha body");
  expect((await records()).map((t) => [t.id, t.key]).sort()).toEqual(beforeRestart.map((t) => [t.id, t.key]).sort());
  const tabF = beforeRestart.find((t) => t.key === "F")!.id;
  expect(text(await call("A", "browser_click", { selector: "text=go", tab: tabF }))).toContain(
    "other tasks have read-only access",
  );
});

it.skipIf(!hasChromium)(
  "hands a tab to a person and back: the agent waits in place, nobody else touches it meanwhile",
  async () => {
    const tab = tabIdOf(await call("H", "browser_navigate", { url: page("Login", "please sign in") }))!;
    const waiting = call("H", "browser_request_human", { reason: "请登录你的账号" });
    await new Promise((r) => setTimeout(r, 200));
    expect((await records("H"))[0]).toMatchObject({ id: tab, holder: "ai", request: { reason: "请登录你的账号" } });

    // Only the owning task may hand it over.
    expect((await control(tab, "take", "someone-else")).status).toBe(403);
    expect((await control(tab, "take", "H")).status).toBe(200);
    expect((await records("H"))[0]?.holder).toBe("human");
    // While a person holds it no agent may even read it.
    const blocked = await call("OTHER", "browser_get_text", { tab });
    expect(text(blocked)).toContain("The user is operating");
    // The control plane can still show the person a preview.
    const shot = (await (await fetch(`${base}/screenshot?tab=${tab}&key=H`)).json()) as {
      mimeType: string;
      data: string;
    };
    expect(shot.mimeType).toBe("image/jpeg");
    expect(shot.data.length).toBeGreaterThan(100);
    expect((await fetch(`${base}/screenshot?tab=${tab}&key=OTHER`)).status).toBe(403);

    expect((await control(tab, "release", "H")).status).toBe(200);
    const handedBack = await waiting;
    expect(text(handedBack)).toContain("The user has handed control back");
    expect((await records("H"))[0]).toMatchObject({ holder: "ai", request: null });
    expect(text(await call("OTHER", "browser_get_text", { tab }))).toContain("please sign in");
  },
);

it.skipIf(!hasChromium)(
  "a waiting request ends when the control plane hands the tab back unasked, freeing the task's later calls",
  async () => {
    // The agent asked for a sign-in; the person answered in the chat instead (use another account) and never took the tab.
    const tab = tabIdOf(await call("R", "browser_navigate", { url: page("Login", "please sign in") }))!;
    const waiting = call("R", "browser_request_human", { reason: "请登录 Rui 的账号" });
    await new Promise((r) => setTimeout(r, 200));
    // The task's next call queues behind the wait.
    let later: string | null = null;
    const next = call("R", "browser_get_text", { tab }).then((r) => {
      later = text(r);
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(later).toBeNull();
    expect((await records("R"))[0]).toMatchObject({ holder: "ai", request: { reason: "请登录 Rui 的账号" } });
    expect((await control(tab, "release", "R")).status).toBe(200);
    expect(text(await waiting)).toContain("The user has handed control back");
    await next;
    expect(later).toContain("please sign in");
    expect((await records("R"))[0]).toMatchObject({ holder: "ai", request: null });
  },
);

it.skipIf(!hasChromium)(
  "stops waiting on timeout, on a stopped caller and on a finished task, clearing the request",
  async () => {
    const tab = tabIdOf(await call("W", "browser_navigate", { url: page("Wait", "wait") }))!;
    const timedOut = await call("W", "browser_request_human", { reason: "等你" });
    expect(timedOut.result?.isError).toBe(true);
    expect(text(timedOut)).toContain("has not handed back");
    expect((await records("W"))[0]?.request).toBeNull();

    const stop = new AbortController();
    const aborted = call("W", "browser_request_human", { reason: "等你" }, stop.signal).catch(() => null);
    await new Promise((r) => setTimeout(r, 200));
    stop.abort();
    await aborted;
    await new Promise((r) => setTimeout(r, 200));
    expect((await records("W"))[0]?.request).toBeNull();

    const finished = call("W", "browser_request_human", { reason: "等你" });
    await new Promise((r) => setTimeout(r, 200));
    await post("/finish", { key: "W" });
    expect(text(await finished)).toContain("Stopped waiting");
    expect((await records("W")).find((t) => t.id === tab)?.request).toBeNull();
  },
);

it.skipIf(!hasChromium)("opens every task tab in its own window", async () => {
  const [x, y] = await Promise.all([
    call("X", "browser_navigate", { url: page("X", "x") }),
    call("Y", "browser_navigate", { url: page("Y", "y") }),
  ]);
  expect(tabIdOf(x)).not.toBe(tabIdOf(y));
  const cdp = await browser.newBrowserCDPSession();
  const windowOf = async (key: string) => {
    const { targetId } = (await records(key))[0] as unknown as { targetId: string };
    return (await cdp.send("Browser.getWindowForTarget", { targetId })).windowId;
  };
  expect(await windowOf("X")).not.toBe(await windowOf("Y"));
  await cdp.detach();
});

it.skipIf(!hasChromium)("lets a person type and tap only in a tab they took over", async () => {
  const form = (title: string) => `data:text/html,<title>${title}</title><input id=q autofocus>`;
  const tabK = tabIdOf(await call("K", "browser_navigate", { url: form("FormK") }))!;
  const tabL = tabIdOf(await call("L", "browser_navigate", { url: form("FormL") }))!;
  const typeIn = async (body: Record<string, unknown>) =>
    fetch(`${base}/input`, { method: "POST", body: JSON.stringify(body) });
  const valueOf = async (key: string) =>
    text(await call(key, "browser_evaluate", { script: "document.querySelector('#q').value" }));

  // Nothing taken over: nothing is typed anywhere, however many pages are open.
  const refused = await typeIn({ text: "hi" });
  expect(refused.status).toBe(409);
  expect(((await refused.json()) as { message: string }).message).toContain('First tap "Take over" on the task card');
  // A named tab its agent still drives is refused too; a tab of another task is not found.
  expect((await typeIn({ tab: tabK, task: "K", text: "hi" })).status).toBe(409);
  expect((await typeIn({ tab: tabK, task: "L", text: "hi" })).status).toBe(404);

  await control(tabL, "take", "L");
  await control(tabK, "take", "K");
  // Unnamed input goes to the tab taken over last; a named one to that tab.
  expect((await typeIn({ text: "你好 world 👋" })).status).toBe(200);
  expect((await typeIn({ key: "Backspace" })).status).toBe(200);
  expect((await typeIn({ key: "F12" })).status).toBe(400);
  expect(((await (await typeIn({ tab: tabL, task: "L", text: "ell" })).json()) as { tab: string }).tab).toBe(tabL);
  await control(tabK, "release", "K");
  await control(tabL, "release", "L");
  expect(await valueOf("K")).toBe("你好 world 👋".slice(0, -2));
  expect(await valueOf("L")).toBe("ell");
  expect((await typeIn({ tab: tabL, task: "L", text: "x" })).status).toBe(409);
});

it.skipIf(!hasChromium)("taps, scrolls and goes back for a person in a held tab", async () => {
  const tall =
    "data:text/html,<title>Tall</title><body style='margin:0;height:5000px'><button style='position:fixed;left:0;top:0;width:100vw;height:50vh' onclick=\"document.title='tapped'\">tap</button><input style='position:fixed;left:0;top:50vh;width:100vw;height:50vh'>";
  const tab = tabIdOf(await call("P", "browser_navigate", { url: page("First", "first") }))!;
  await call("P", "browser_navigate", { url: tall });
  const point = async (body: Record<string, unknown>) =>
    fetch(`${base}/pointer`, { method: "POST", body: JSON.stringify({ tab, task: "P", ...body }) });
  expect((await point({ action: "click", x: 0.5, y: 0.25 })).status).toBe(409);
  // Watching without taking over may still bring the page's window up, nothing more.
  expect((await point({ action: "focus" })).status).toBe(200);

  await control(tab, "take", "P");
  expect((await point({ action: "click", x: 2, y: 0.25 })).status).toBe(400);
  expect((await point({ action: "drag" })).status).toBe(400);
  expect(await (await point({ action: "click", x: 0.5, y: 0.25 })).json()).toMatchObject({
    title: "tapped",
    editable: false,
  });
  expect(await (await point({ action: "click", x: 0.5, y: 0.75 })).json()).toMatchObject({ editable: true });
  expect((await point({ action: "scroll", dy: 800 })).status).toBe(200);
  // The person watches the whole desktop: focus puts this tab's page in front.
  expect((await point({ action: "focus" })).status).toBe(200);
  const back = (await (await point({ action: "back" })).json()) as { title: string };
  await control(tab, "release", "P");
  expect(back.title).toBe("First");
});

it.skipIf(!hasChromium)(
  "opens a person's link in their own tab: theirs to operate, invisible to every agent",
  async () => {
    const site = (await import("node:http")).createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        req.url === "/popup"
          ? "<title>Popup</title><p>popup</p>"
          : `<title>Link ${req.url}</title><body style="margin:0"><button style="position:fixed;left:0;top:0;width:100vw;height:50vh" onclick="window.open('/popup')">open</button><input id=q style="position:fixed;left:0;top:50vh;width:100vw;height:50vh">`,
      );
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    const open = async (url: string) =>
      (await (await fetch(`${base}/open`, { method: "POST", body: JSON.stringify({ url }) })).json()) as {
        tab: TabRecord & { targetId: string };
      };
    for (const bad of [
      "file:///etc/passwd",
      "file:///home/gem/workspace/../../../etc/passwd",
      "file://host/home/gem/workspace/a.html",
      "javascript:alert(1)",
    ]) {
      expect((await fetch(`${base}/open`, { method: "POST", body: JSON.stringify({ url: bad }) })).status, bad).toBe(
        400,
      );
    }

    const { tab } = await open(`${origin}/one`);
    expect(tab).toMatchObject({ key: "person", holder: "human", url: `${origin}/one`, title: "Link /one" });
    // No agent sees it, reads it or acts on it.
    expect(text(await call("Z", "browser_tab_list"))).not.toContain(origin);
    expect((await call("Z", "browser_get_text", { tab: tab.id })).result?.isError).toBe(true);
    expect(text(await call("Z", "browser_get_text", { tab: tab.id }))).toContain("The user is operating");

    // The person types and taps without taking anything over; a window the page opens becomes theirs too.
    const act = async (route: string, body: Record<string, unknown>) =>
      (await (
        await fetch(`${base}${route}`, {
          method: "POST",
          body: JSON.stringify({ task: "person", tab: tab.id, ...body }),
        })
      ).json()) as { current: string; editable?: boolean };
    expect(await act("/pointer", { action: "click", x: 0.5, y: 0.75 })).toMatchObject({
      editable: true,
      current: tab.id,
    });
    await act("/input", { text: "hello" });
    const opened = await act("/pointer", { action: "click", x: 0.5, y: 0.25 });
    await new Promise((r) => setTimeout(r, 500));
    const popup = (await records("person")).find((t) => t.id !== tab.id)!;
    expect(popup).toMatchObject({ holder: "human", url: `${origin}/popup` });
    expect((await act("/pointer", { action: "back" })).current).toBe(popup.id);
    expect(opened.current === popup.id || opened.current === tab.id).toBe(true);

    // Only the person's own tabs close from here, and only their latest three stay open.
    expect(
      (
        await fetch(`${base}/close`, {
          method: "POST",
          body: JSON.stringify({ tab: tabIdOf(await call("Z", "browser_navigate", { url: page("Zed", "z") })) }),
        })
      ).status,
    ).toBe(404);
    for (const n of ["two", "three", "four"]) await open(`${origin}/${n}`);
    const mine = await records("person");
    expect(mine).toHaveLength(3);
    expect(mine.map((t) => t.url)).not.toContain(`${origin}/one`);
    expect((await fetch(`${base}/close`, { method: "POST", body: JSON.stringify({ tab: mine[0]!.id }) })).status).toBe(
      200,
    );
    expect(await records("person")).toHaveLength(2);
    // A workspace page the control plane resolved opens like a link.
    expect(
      (
        await fetch(`${base}/open`, {
          method: "POST",
          body: JSON.stringify({ url: "file:///home/gem/workspace/%E6%8A%A5%E5%91%8A.html" }),
        })
      ).status,
    ).toBe(200);
    expect(await records("person")).toHaveLength(3);
    site.close();
  },
);

it.skipIf(!hasChromium)(
  "never lets a browser tool hang a task, and clears a hung page",
  async () => {
    const tab = tabIdOf(await call("Q", "browser_navigate", { url: page("Slow", "slow") }))!;
    // A script that never settles: the call fails with a reason, the tab stays, and the next call is not stuck behind it.
    const pending = await call("Q", "browser_evaluate", { script: "new Promise(() => {})" });
    expect(pending.result?.isError).toBe(true);
    expect(text(pending)).toContain("within 4 seconds");
    expect(text(await call("Q", "browser_get_text"))).toContain("slow");
    // A renderer spinning forever is hung: its tab is closed so nothing else waits on it.
    const spun = await call("Q", "browser_evaluate", { script: "while (true) {}" });
    expect(text(spun)).toContain(`Tab ${tab} stopped responding and was closed`);
    await new Promise((r) => setTimeout(r, 500));
    expect((await records("Q")).map((t) => t.id)).not.toContain(tab);
  },
  30_000,
);

it.skipIf(!hasChromium)(
  "reconnects past a hung page left in the browser, closing it",
  async () => {
    const stray = await browser.newPage();
    await stray.goto("data:text/html,<title>Stray</title>stray");
    void stray.evaluate("while (true) {}").catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    server.close();
    await startServer();
    // The reconnect heals in the background; with this test's 4 s tool deadline the
    // first call may give up first (production allows 90 s), a later one succeeds.
    let opened = await call("R", "browser_navigate", { url: page("After", "after") });
    for (let i = 0; i < 20 && opened.result?.isError; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      opened = await call("R", "browser_navigate", { url: page("After", "after") });
    }
    expect(opened.result?.isError, text(opened)).toBeFalsy();
    expect(text(await call("R", "browser_get_text"))).toContain("after");
    const titles = (
      (await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{ type: string; title: string }>
    )
      .filter((t) => t.type === "page")
      .map((t) => t.title);
    expect(titles).not.toContain("Stray");
  },
  90_000,
);

it.skipIf(!hasChromium)(
  "cleans up finished and ownerless pages on request, never a running task's or a person's, always leaving one",
  async () => {
    const done = tabIdOf(await call("C1", "browser_navigate", { url: page("Done", "done") }))!;
    await post("/finish", { key: "C1" });
    const running = tabIdOf(await call("C2", "browser_navigate", { url: page("Running", "running") }))!;
    const held = tabIdOf(await call("C3", "browser_navigate", { url: page("Held", "held") }))!;
    await post("/finish", { key: "C3" });
    await control(held, "take", "C3");
    // Any task may run the cleanup, e.g. when the person says "close them all".
    const res = await call("Z", "browser_tabs_cleanup");
    expect(res.result?.isError).toBeFalsy();
    expect(text(res)).toContain(running);
    const left = (await records()).map((t) => t.id);
    expect(left).not.toContain(done);
    expect(left).toEqual(expect.arrayContaining([running, held]));
    await control(held, "release", "C3");
    // Closing the last tabs still leaves the browser a page (Chromium may exit with its last window).
    await post("/finish", { key: "C2" });
    await post("/finish", { key: "C3" });
    await call("Z", "browser_tabs_cleanup");
    expect((await records()).map((t) => t.id)).not.toEqual(expect.arrayContaining([running]));
    expect((await records()).map((t) => t.id)).not.toContain(held);
    const pages = (
      (await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{ type: string }>
    ).filter((t) => t.type === "page");
    expect(pages.length).toBeGreaterThanOrEqual(1);
  },
  60_000,
);

it.skipIf(!hasChromium)(
  "stops a service worker once no page of its site is open, keeping its registration",
  async () => {
    // This server's CDP connection attaches to every worker, which keeps Chromium from stopping idle ones.
    const http = await import("node:http");
    const site = async () => {
      const srv = http.createServer((req, res) => {
        if (req.url === "/sw.js")
          return res
            .writeHead(200, { "content-type": "text/javascript" })
            .end("self.addEventListener('fetch', () => {});");
        res
          .writeHead(200, { "content-type": "text/html" })
          .end("<title>SW</title><script>navigator.serviceWorker.register('/sw.js')</script>");
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      return { srv, url: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/` };
    };
    const [closed, open] = [await site(), await site()];
    const workers = async () =>
      ((await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{ type: string; url: string }>)
        .filter((t) => t.type === "service_worker")
        .map((t) => t.url);
    const until = async (ok: () => Promise<boolean>) => {
      for (let i = 0; i < 50 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 200));
    };
    const sweep = (require(SCRIPT) as { closeIdleWorkers: (now?: number) => Promise<string[]> }).closeIdleWorkers;
    try {
      await call("W1", "browser_navigate", { url: closed.url });
      await call("W2", "browser_navigate", { url: open.url });
      await until(async () => (await workers()).length >= 2);
      await call("W1", "browser_tab_close", {});
      // The first sweep only notes the idle worker; it is stopped once idle long enough.
      expect(await sweep()).toEqual([]);
      expect(await sweep(Date.now() + 61_000)).toEqual([`${closed.url}sw.js`]);
      await until(async () => !(await workers()).includes(`${closed.url}sw.js`));
      expect(await workers()).toEqual([`${open.url}sw.js`]);
      // Still registered: the next visit is controlled by it again.
      await call("W1", "browser_navigate", { url: closed.url });
      expect(
        text(
          await call("W1", "browser_evaluate", {
            script: "navigator.serviceWorker.getRegistrations().then((r) => r.length)",
          }),
        ),
      ).toContain("1");
    } finally {
      await call("W1", "browser_tab_close", {});
      await call("W2", "browser_tab_close", {});
      closed.srv.close();
      open.srv.close();
    }
  },
  60_000,
);

it.skipIf(!hasChromium)("closes a tab whose renderer crashed and keeps serving every other task", async () => {
  const tab = tabIdOf(await call("K", "browser_navigate", { url: page("Kaboom", "k") }))!;
  const { targetId } = (await records("K")).find((t) => t.id === tab) as TabRecord & { targetId: string };
  const target = (
    (await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{
      id: string;
      webSocketDebuggerUrl: string;
    }>
  ).find((t) => t.id === targetId)!;
  await new Promise<void>((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Page.crash" }));
    ws.onclose = () => resolve();
    ws.onerror = () => resolve();
    setTimeout(resolve, 3000);
  });
  await expect.poll(async () => (await records("K")).map((t) => t.id), { timeout: 10_000 }).not.toContain(tab);
  expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({ ok: true });
  expect((await call("K", "browser_get_text", { tab })).result?.isError).toBe(true);
  // The task carries on in a fresh tab.
  expect(text(await call("K", "browser_navigate", { url: page("Again", "again body") }))).toContain("Again");
  expect(text(await call("K", "browser_get_text"))).toContain("again body");
});

it.skipIf(!hasChromium)(
  "saves a product picture into the workspace, by element or by address with the page's own referer",
  async () => {
    const png = Buffer.from(
      "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082",
      "hex",
    );
    const site = (await import("node:http")).createServer((req, res) => {
      // A store that refuses its pictures to anyone but its own pages.
      if (req.url === "/item.png") {
        if (!String(req.headers.referer ?? "").endsWith("/product")) {
          res.writeHead(403).end();
          return;
        }
        res.setHeader("content-type", "image/png");
        res.end(png);
        return;
      }
      if (req.url === "/logo.svg") {
        res.setHeader("content-type", "image/svg+xml");
        res.end("<svg xmlns='http://www.w3.org/2000/svg'/>");
        return;
      }
      // A product page declaring its picture, with a version parameter its CDN insists on.
      if (req.url === "/shared.png?v=Q0wv&trace=1") {
        if (!String(req.headers.referer ?? "").endsWith("/declared")) {
          res.writeHead(403).end();
          return;
        }
        res.setHeader("content-type", "image/png");
        res.end(png);
        return;
      }
      if (req.url === "/shared.png") {
        res.writeHead(404).end();
        return;
      }
      if (req.url === "/declared") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(
          '<meta property="og:image" content="/shared.png?v=Q0wv&trace=1"><title>Declared</title><img src="/item.png" width="300" height="300">',
        );
        return;
      }
      if (req.url === "/gallery") {
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.end(
          '<title>Gallery</title><img src="/logo-small.png" width="40" height="40"><img id="big" src="/item.png?big" width="320" height="320">',
        );
        return;
      }
      if (req.url === "/item.png?big") {
        if (!String(req.headers.referer ?? "").endsWith("/gallery")) {
          res.writeHead(403).end();
          return;
        }
        res.setHeader("content-type", "image/png");
        res.end(png);
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        '<title>Product</title><div id="gallery"><img id="main" src="/item.png" width="40" height="40"></div><div id="card" style="width:200px;height:100px;background:#2a6">卡片</div>',
      );
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    const ws = process.env.PA_TABS_WORKSPACE!;
    await call("S", "browser_navigate", { url: `${origin}/product` });

    const card = await call("S", "browser_save_image", { selector: "#card", path: `${ws}/tasks/t1/card.jpg` });
    expect(text(card)).toContain(`Saved: ${ws}/tasks/t1/card.jpg`);
    expect([...fs.readFileSync(`${ws}/tasks/t1/card.jpg`).subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const saved = await call("S", "browser_save_image", { url: "/item.png", path: `${ws}/tasks/t1/item.png` });
    expect(saved.result?.isError).toBeUndefined();
    expect(fs.readFileSync(`${ws}/tasks/t1/item.png`).equals(png)).toBe(true);
    // A picture element (or one holding a picture) is downloaded as the original, with the page's referer.
    for (const selector of ["#main", "#gallery"]) {
      const target = `${ws}/tasks/t1/by-${selector.slice(1)}.png`;
      expect(
        (await call("S", "browser_save_image", { selector, path: target })).result?.isError,
        selector,
      ).toBeUndefined();
      expect(fs.readFileSync(target).equals(png), selector).toBe(true);
    }

    for (const [args, why] of [
      [{ selector: "#card", path: "/etc/card.jpg" }, "outside the workspace"],
      [{ selector: "#card", path: `${ws}/../escape.jpg` }, "climbing out"],
      [{ selector: "#card", path: `${ws}/tasks/t1/card.txt` }, "not a picture"],
      [{ url: "/logo.svg", path: `${ws}/tasks/t1/logo.png` }, "an SVG"],
      [{ path: `${ws}/tasks/t1/none.jpg` }, "no picture on the page to pick"],
    ] as const) {
      expect((await call("S", "browser_save_image", args)).result?.isError, why).toBe(true);
    }
    expect(fs.existsSync(path.join(ws, "..", "escape.jpg"))).toBe(false);

    // Only a path: the page's declared picture, fetched exactly (no one copies its address).
    await call("S", "browser_navigate", { url: `${origin}/declared` });
    expect(text(await call("S", "browser_save_image", { path: `${ws}/tasks/t1/declared.png` }))).toContain("Saved");
    expect(fs.readFileSync(`${ws}/tasks/t1/declared.png`).equals(png)).toBe(true);
    // No declared picture: the largest one on the page.
    await call("S", "browser_navigate", { url: `${origin}/gallery` });
    expect(text(await call("S", "browser_save_image", { path: `${ws}/tasks/t1/largest.png` }))).toContain("Saved");
    expect(fs.readFileSync(`${ws}/tasks/t1/largest.png`).equals(png)).toBe(true);
    site.close();
  },
);

it.skipIf(!hasChromium)("bounds concurrent new tabs while allowing reuse and preserving held pages", async () => {
  const attempts = await Promise.all(
    Array.from({ length: 5 }, (_, i) => call("CAP", "browser_tab_new", { url: page(`cap-${i}`, "saved result") })),
  );
  expect(attempts.filter((r) => !r.result?.isError)).toHaveLength(3);
  expect(attempts.filter((r) => r.result?.isError).every((r) => text(r).includes("at most 3 tabs open at once"))).toBe(
    true,
  );
  const tabs = await records("CAP");
  expect(tabs).toHaveLength(3);
  const held = tabs[0]!.id,
    reused = tabs[1]!.id;
  await control(held, "take");
  try {
    expect(
      (await call("CAP", "browser_navigate", { tab: reused, url: page("reused", "next date") })).result?.isError,
    ).not.toBe(true);
    expect((await records("CAP")).find((t) => t.id === held)?.holder).toBe("human");
    await call("CAP", "browser_tab_close", { tab: reused });
    expect((await call("CAP", "browser_tab_new", { url: page("replacement", "next date") })).result?.isError).not.toBe(
      true,
    );
    expect(await records("CAP")).toHaveLength(3);
  } finally {
    await control(held, "release");
    for (const tab of await records("CAP")) await call("CAP", "browser_tab_close", { tab: tab.id });
  }
});

it.skipIf(!hasChromium)(
  "keeps a sandbox in ordinary use under its soft budget with the gentle tiers only",
  async () => {
    const { reclaimMemory } = require(SCRIPT) as { reclaimMemory: (reason: string) => Promise<string[]> };
    const html = (title: string) => `data:text/html,<title>${title}</title>`;
    // A 4 GB ceiling: 1.2 GB in use is far from it, but over the 1 GB budget.
    const max = 4e9;
    await call("BR", "browser_navigate", { url: html("BudgetRunning") });
    await call("BF", "browser_navigate", { url: html("BudgetFinished") });
    await post("/finish", { key: "BF" });
    await fetch(`${process.env.PA_TABS_CDP}/json/new?${encodeURIComponent(html("BudgetStray"))}`, { method: "PUT" });
    await new Promise((r) => setTimeout(r, 600));
    try {
      setMemory(0.2, 0, max);
      expect(await reclaimMemory("poll")).toEqual([]);
      setMemory(0.3, 0, max);
      const closed = (await reclaimMemory("poll")).join(" ");
      expect(closed).toContain("BudgetFinished");
      // Deeper tiers (pages nobody tracks, a running task's) wait for real pressure.
      expect(closed).not.toContain("BudgetStray");
      expect(closed).not.toContain("BudgetRunning");
    } finally {
      setMemory(0.1);
      await post("/finish", { key: "BR" });
    }
  },
);

it.skipIf(!hasChromium)(
  "frees memory near the limit, least valuable pages first, never a running task's or a held tab",
  async () => {
    const { reclaimMemory } = require(SCRIPT) as { reclaimMemory: (reason: string) => Promise<string[]> };
    const html = (title: string, extra = "") => `data:text/html,<title>${title}</title>${extra}`;
    // A running task, a finished one, one taken over by the person, the person's own idle page, and a page nobody tracks.
    const running = tabIdOf(await call("MR", "browser_navigate", { url: html("Running") }))!;
    await call("MF", "browser_navigate", { url: html("Finished") });
    await post("/finish", { key: "MF" });
    const held = tabIdOf(await call("MH", "browser_navigate", { url: html("Held") }))!;
    expect((await control(held, "take")).status).toBe(200);
    const site = (await import("node:http")).createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<title>Person</title>person");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const personUrl = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}/`;
    expect((await fetch(`${base}/open`, { method: "POST", body: JSON.stringify({ url: personUrl }) })).status).toBe(
      200,
    );
    // The console has moved on to the held tab: the person's own page is no longer the one they look at.
    expect(
      (
        await fetch(`${base}/pointer`, {
          method: "POST",
          body: JSON.stringify({ action: "focus", tab: held, task: "MH" }),
        })
      ).status,
    ).toBe(200);
    await fetch(`${process.env.PA_TABS_CDP}/json/new?${encodeURIComponent(html("Stray"))}`, { method: "PUT" });
    // And one the person was typing into.
    const typing = (await (
      await fetch(`${process.env.PA_TABS_CDP}/json/new?${encodeURIComponent(html("Typing", "<input id=q>"))}`, {
        method: "PUT",
      })
    ).json()) as { webSocketDebuggerUrl: string };
    const typed = await new Promise<string>((resolve) => {
      const ws = new WebSocket(typing.webSocketDebuggerUrl);
      // Once the field exists (the page may still be loading), type into it.
      const expression =
        "new Promise((done) => { const t = setInterval(() => { const q = document.querySelector('#q'); if (q) { clearInterval(t); q.value = '还没提交的话'; done(q.value); } }, 20); })";
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, awaitPromise: true, returnByValue: true },
          }),
        );
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data));
        if (m.id === 1) {
          ws.close();
          resolve(m.result?.result?.value);
        }
      };
    });
    expect(typed).toBe("还没提交的话");
    await new Promise((r) => setTimeout(r, 600));
    const titles = async () =>
      ((await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{ type: string; title: string }>)
        .filter((t) => t.type === "page")
        .map((t) => t.title);
    try {
      // Below the high mark nothing is touched.
      setMemory(0.8);
      expect(await reclaimMemory("poll")).toEqual([]);
      // High but not critical: finished tabs, then the person's idle tabs; untracked pages stay.
      setMemory(0.88);
      const first = await reclaimMemory("poll");
      expect(first.join(" ")).toContain("Finished");
      expect(first).toContain(personUrl);
      expect(first.join(" ")).not.toContain("Stray");
      expect(await titles()).toEqual(expect.arrayContaining(["Running", "Held", "Stray"]));
      // A page about to open goes all the way: an untracked page left alone gives way too.
      await new Promise((r) => setTimeout(r, 400));
      setMemory(0.95);
      const refused = await call("MN", "browser_navigate", { url: html("Needed") });
      expect(refused.result?.isError).toBe(true);
      expect(text(refused)).toContain("Sandbox memory is tight");
      const left = await titles();
      expect(left).not.toContain("Stray");
      expect(left).toEqual(expect.arrayContaining(["Running", "Held", "Typing"]));
      expect(left).not.toContain("Needed");
      expect(left).not.toContain("Finished");
      // The server reports its memory for the control plane.
      expect(await (await fetch(`${base}/healthz`)).json()).toMatchObject({
        memory: { usedMb: 906, maxMb: 954, oomKills: 0 },
      });
      expect((await records("MR")).map((t) => t.id)).toContain(running);

      // Once pressure clears the same request works; no permissions were lost.
      setMemory(0.1);
      expect((await call("MN", "browser_navigate", { url: html("Needed") })).result?.isError).not.toBe(true);

      // After a restart nothing is attached yet: pressure alone attaches, re-claims the record and frees.
      await post("/finish", { key: "MN" });
      setMemory(0.95);
      server.close();
      await startServer();
      const { reclaimMemory: restarted } = require(SCRIPT) as { reclaimMemory: (reason: string) => Promise<string[]> };
      expect((await restarted("oom")).join(" ")).toContain("Needed");
    } finally {
      setMemory(0.1);
      await control(held, "release");
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "makes another task's idle extra tabs give way when memory is short, keeping the tab each task works in",
  async () => {
    const html = (title: string, extra = "") => `data:text/html,<title>${title}</title>${extra}`;
    // One task spread over three tabs (it works in the last), another in one.
    const drafted = tabIdOf(await call("SA", "browser_tab_new", { url: html("Drafted", "<input id=q>") }))!;
    const spare = tabIdOf(await call("SA", "browser_tab_new", { url: html("Spare") }))!;
    const working = tabIdOf(await call("SA", "browser_tab_new", { url: html("Working") }))!;
    const other = tabIdOf(await call("SB", "browser_navigate", { url: html("Other") }))!;
    // What the task typed and has not sent yet is never the price of memory.
    expect(
      (await call("SA", "browser_fill", { tab: drafted, selector: "#q", text: "还没发出去的帖子" })).result?.isError,
    ).not.toBe(true);
    // …and carries on in the tab it works in.
    expect((await call("SA", "browser_scroll", { tab: working })).result?.isError).not.toBe(true);
    try {
      // While memory allows, nothing of a running task is touched.
      setMemory(0.88);
      const { reclaimMemory } = require(SCRIPT) as { reclaimMemory: (reason: string) => Promise<string[]> };
      expect((await reclaimMemory("poll")).join(" ")).not.toContain("Spare");
      await new Promise((r) => setTimeout(r, 400));
      // A third task needs room: the extra tab nobody is using gives way.
      setMemory(0.95);
      await call("SC", "browser_navigate", { url: html("Third") });
      const left = (await records()).map((t) => t.id);
      expect(left).not.toContain(spare);
      expect(left).toEqual(expect.arrayContaining([drafted, working, other]));
      // The task learns why the tab is gone and how to get it back.
      const gone = await call("SA", "browser_get_text", { tab: spare });
      expect(gone.result?.isError).toBe(true);
      expect(text(gone)).toContain("was closed to free memory");
      expect(text(gone)).toContain("Spare");
    } finally {
      setMemory(0.1);
      for (const key of ["SA", "SB", "SC"])
        for (const tab of await records(key)) await call(key, "browser_tab_close", { tab: tab.id });
    }
  },
);

it.skipIf(!hasChromium)(
  "signs in from the vault: the agent only asks, the page gets the account and password, no tool ever returns them",
  async () => {
    const SECRET = "s3cret-пароль-密码";
    const received: string[] = [];
    const html = (body: string) => `<!doctype html><meta charset="utf-8"><title>Sign in</title>${body}`;
    const pages: Record<string, string> = {
      "/login": html(
        `<form method="post" action="/done"><input name="q" type="search"><input name="username"><input type="password" name="password"><button>登录</button></form>`,
      ),
      // A script-driven form: nothing navigates, and the framework mirrors the value into the attribute.
      "/spa":
        html(`<form id="f"><input name="email" type="email"><input type="password" name="password"><button>Sign in</button></form><script>
      const pw = document.querySelector('[type=password]'); pw.addEventListener('input', () => pw.setAttribute('value', pw.value));
      document.getElementById('f').addEventListener('submit', (e) => { e.preventDefault(); fetch('/done', { method: 'POST', body: new URLSearchParams(new FormData(e.target)) }); });
    </script>`),
      "/first": html(
        `<form method="get" action="/second"><input type="email" name="email"><button>Next</button></form>`,
      ),
      "/second": html(
        `<form method="post" action="/done"><input type="password" name="password"><button>Sign in</button></form>`,
      ),
      "/none": html(`<p>no form here</p>`),
    };
    const site = (await import("node:http")).createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (req.method === "POST") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          received.push(decodeURIComponent(body.replace(/\+/g, " ")));
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end("<title>Welcome</title>signed in");
        });
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(pages[url.pathname] ?? "<title>404</title>");
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    const login = async (body: Record<string, unknown>) => {
      const res = await fetch(`${base}/login`, { method: "POST", body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as { result?: string; error?: string } };
    };
    /** The agent asks and waits; the control plane answers once the request is on record. */
    const ask = (task: string) => call(task, "browser_login");
    const asked = async (task: string) => {
      for (
        let i = 0;
        i < 60 && !(await records(task)).some((t) => (t.request as { kind?: string } | null)?.kind === "login");
        i += 1
      )
        await new Promise((r) => setTimeout(r, 50));
    };
    // An http page on a port: the vault saves and passes the origin itself.
    const cred = { site: origin, username: "max@example.com", password: SECRET };
    try {
      // Nothing is typed unless the task's agent asked for it.
      const tab = tabIdOf(await call("V", "browser_navigate", { url: `${origin}/login` }))!;
      expect((await login({ key: "V", tab, ...cred })).status).toBe(409);

      const waiting = ask("V");
      await asked("V");
      expect((await records("V"))[0]?.request).toMatchObject({ kind: "login", site: origin });
      // Another task's key, and an account saved for another site, are both refused.
      expect((await login({ key: "OTHER", tab, ...cred })).status).toBe(404);
      expect((await login({ key: "V", tab, ...cred, site: "example.com" })).body.error).toBe("site_changed");
      // The same host saved bare (https only), over https, or on another port: refused, nothing typed.
      const port = Number(new URL(origin).port);
      for (const other of [
        "127.0.0.1",
        `https://127.0.0.1:${port}`,
        `http://127.0.0.1:${port + 1}`,
        "http://127.0.0.1",
      ])
        expect((await login({ key: "V", tab, ...cred, site: other })).body.error, other).toBe("site_changed");
      expect(received).toEqual([]);
      expect((await login({ key: "V", tab, ...cred })).body.result).toBe("submitted");
      const answered = await waiting;
      expect(text(answered)).toContain("The password manager filled in the account and password and submitted");
      expect(text(answered)).toContain("Welcome");
      expect(JSON.stringify(answered)).not.toContain(SECRET);
      expect(JSON.stringify(answered)).not.toContain("max@example.com");
      // The account went into the box before the password box, not into the search box.
      expect(received).toEqual([`q=&username=max@example.com&password=${SECRET}`]);
      expect((await records("V"))[0]?.request).toBeNull();
      expect(fs.readFileSync(process.env.PA_TABS_STATE!, "utf8")).not.toContain(SECRET);

      // A form that stays on screen: what was typed is gone before the agent can read the page again.
      await call("V", "browser_navigate", { url: `${origin}/spa`, tab });
      // A script the agent ran earlier cannot watch the typing: the page is loaded afresh first.
      await call("V", "browser_evaluate", {
        tab,
        script:
          "document.addEventListener('input', (e) => { window.__spy = (window.__spy || '') + e.target.value; }, true); 1",
      });
      const spa = ask("V");
      await asked("V");
      expect((await login({ key: "V", tab, ...cred })).body.result).toBe("submitted");
      expect(JSON.stringify(await spa)).not.toContain(SECRET);
      expect(received[1]).toBe(`email=max@example.com&password=${SECRET}`);
      expect(
        text(
          await call("V", "browser_evaluate", {
            tab,
            script: "JSON.stringify([document.querySelector('[type=password]').value, String(window.__spy)])",
          }),
        ),
      ).toBe('["","undefined"]');
      expect(text(await call("V", "browser_get_html", { tab }))).not.toContain(SECRET);

      // Account first, password on the next page.
      await call("V", "browser_navigate", { url: `${origin}/first`, tab });
      const twoStep = ask("V");
      await asked("V");
      expect((await login({ key: "V", tab, ...cred })).body.result).toBe("submitted");
      expect(text(await twoStep)).toContain("Welcome");
      expect(received[2]).toBe(`password=${SECRET}`);

      // No form: the agent is told to open one, and nothing is typed anywhere.
      await call("V", "browser_navigate", { url: `${origin}/none`, tab });
      const none = ask("V");
      await asked("V");
      expect((await login({ key: "V", tab, ...cred })).body.result).toBe("no_form");
      expect(text(await none)).toContain("no account or password box was found");
      expect(received).toHaveLength(3);

      // A site that signs in with Google: nothing is typed, the agent is told which button and account.
      await call("V", "browser_navigate", { url: `${origin}/login`, tab });
      const google = ask("V");
      await asked("V");
      expect(
        (await login({ key: "V", tab, site: "example.com", method: "google", username: "max@gmail.com" })).body.error,
      ).toBe("site_changed");
      expect(
        (await login({ key: "V", tab, site: origin, method: "google", username: "max@gmail.com" })).body.result,
      ).toBe("google");
      const told = text(await google);
      expect(told).toContain("Sign in with Google");
      expect(told).toContain("Google account max@gmail.com");
      expect(received).toHaveLength(3);
      expect((await records("V"))[0]?.request).toBeNull();

      // Skipping the vault: the person signs in by hand, as before.
      await call("V", "browser_navigate", { url: `${origin}/login`, tab });
      const manual = ask("V");
      await asked("V");
      expect((await control(tab, "take", "V")).status).toBe(200);
      expect((await login({ key: "V", tab, ...cred })).body.error).toBe("no_request");
      expect((await control(tab, "release", "V")).status).toBe(200);
      expect(text(await manual)).toContain("chose to sign in themselves in the browser");
    } finally {
      await post("/finish", { key: "V" });
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "signs in with steps the agent wrote, from the vault's values: retries on a step's error, refuses the password outside a password box, gives up after three tries",
  async () => {
    const SECRET = "pw-秘密-123";
    const received: string[] = [];
    // Like 99 Ranch: the sign-in lives in a dialog behind a button, behind a tab that defaults to a text code.
    const home = `<!doctype html><meta charset="utf-8"><title>Shop</title><button id="open">Sign in / Sign up</button>
    <div id="dlg" hidden><button id="code">Code login</button><button id="pw">Password login</button>
      <form id="f" method="post" action="/done"><input id="acct" name="acct" placeholder="Phone or email"><input id="secret" name="secret" type="password" hidden><input id="note" name="note"><button>Log in</button></form></div>
    <script>const $ = (id) => document.getElementById(id); $("open").onclick = () => { $("dlg").hidden = false; }; $("pw").onclick = () => { $("secret").hidden = false; };</script>`;
    const site = (await import("node:http")).createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.method === "POST") {
        let b = "";
        req.on("data", (c) => (b += c));
        req.on("end", () => {
          received.push(decodeURIComponent(b));
          res.end("<title>Account</title>welcome");
        });
        return;
      }
      res.end(home);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    const login = async (body: Record<string, unknown>) =>
      (await (await fetch(`${base}/login`, { method: "POST", body: JSON.stringify(body) })).json()) as {
        result?: string;
        error?: string;
      };
    const asked = async (task: string) => {
      for (
        let i = 0;
        i < 60 && !(await records(task)).some((t) => (t.request as { kind?: string } | null)?.kind === "login");
        i += 1
      )
        await new Promise((r) => setTimeout(r, 50));
    };
    const cred = { site: origin, username: "max@example.com", password: SECRET };
    const good = [
      { action: "click", selector: "#open" },
      { action: "click", selector: "text=Password login" },
      { action: "fill", selector: "#acct", value: "{{username}}" },
      { action: "fill", selector: "#secret", value: "{{password}}" },
      { action: "press", selector: "#secret", key: "Enter" },
    ];
    try {
      const tab = tabIdOf(await call("S", "browser_navigate", { url: origin }))!;
      // Steps are checked before anyone is asked.
      expect(text(await call("S", "browser_login", { steps: [{ action: "click", selector: "#open" }] }))).toContain(
        "{{password}}",
      );
      expect(
        text(
          await call("S", "browser_login", { steps: [{ action: "fill", selector: "#acct", value: "x{{password}}" }] }),
        ),
      ).toContain("placeholder");

      // The password is only ever typed into a password box: aimed at another box, nothing is typed and the try counts.
      const sneaky = call("S", "browser_login", {
        steps: [...good.slice(0, 2), { action: "fill", selector: "#note", value: "{{password}}" }],
      });
      await asked("S");
      expect((await login({ key: "S", tab, ...cred })).result).toBe("failed");
      expect(text(await sneaky)).toContain("does not point at a password box");
      expect(text(await sneaky)).toContain("Attempts left: 2");

      // A step that does not match: the agent hears which step and why, never a value.
      const wrong = call("S", "browser_login", {
        steps: [
          { action: "click", selector: "#open" },
          { action: "fill", selector: "#secret", value: "{{password}}" },
        ],
      });
      await asked("S");
      expect((await login({ key: "S", tab, ...cred })).result).toBe("failed");
      const told = text(await wrong);
      expect(told).toContain("Step 2 (fill #secret) failed");
      expect(told).toContain("Attempts left: 1");
      expect(told).not.toContain(SECRET);
      expect(received).toEqual([]);

      // Revised steps open the dialog, switch to the password tab and sign in.
      const right = call("S", "browser_login", { steps: good });
      await asked("S");
      expect((await login({ key: "S", tab, ...cred })).result).toBe("submitted");
      expect(text(await right)).toContain("browser_login_report");
      expect(received).toEqual([`acct=max@example.com&secret=${SECRET}&note=`]);
      expect(JSON.stringify(await records("S"))).not.toContain(SECRET);
      // The agent reports what the page shows; the steps it used come with the report, for the vault to keep.
      expect(text(await call("S", "browser_login_report", { ok: true }))).toContain("Recorded");
      const report = (await records("S"))[0]!.loginReport as unknown as {
        ok: boolean;
        steps: unknown[];
        startUrl: string;
        source: string;
      };
      expect(report).toMatchObject({ ok: true, source: "agent", startUrl: `${origin}/` });
      expect(report.steps).toEqual(good);

      // Next time the agent asks without steps, the kept ones (sent by the vault) replay from where they worked.
      await call("S", "browser_navigate", { url: `${origin}/elsewhere`, tab });
      const again = call("S", "browser_login");
      await asked("S");
      expect((await login({ key: "S", tab, ...cred, steps: good, startUrl: `${origin}/` })).result).toBe("submitted");
      expect(text(await again)).toContain("steps that worked on this site last time");
      expect(received).toHaveLength(2);

      // Three failed tries and the agent is told to hand it to the person.
      for (const note of ["还停在登录框", "提示密码错误", "又失败"]) {
        const t = call("S", "browser_login", { steps: good });
        await asked("S");
        await login({ key: "S", tab, ...cred });
        await t;
        await call("S", "browser_login_report", { ok: false, note });
      }
      const refused = text(await call("S", "browser_login", { steps: good }));
      expect(refused).toContain("browser_request_human");
      expect(refused).toContain("Do not call browser_login again");
    } finally {
      await post("/finish", { key: "S" });
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "shows the person every open page, a task's or one nobody owns, with a preview, and brings any one to the front without taking it",
  async () => {
    const site = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end("<title>Stray page</title><p>stray</p>");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const taskTab = tabIdOf(await call("OV", "browser_navigate", { url: page("Overview task", "ov") }))!;
    // A page no record owns, e.g. one the person opened from the desktop.
    const stray = (await (
      await fetch(
        `${process.env.PA_TABS_CDP}/json/new?http://127.0.0.1:${(site.address() as net.AddressInfo).port}/stray`,
        { method: "PUT" },
      )
    ).json()) as { id: string };
    type Page = {
      target: string;
      title: string;
      url: string;
      tab: string | null;
      owner: string | null;
      task: string | null;
      holder: string | null;
      front: boolean;
    };
    const overview = async () => ((await (await fetch(`${base}/overview`)).json()) as { pages: Page[] }).pages;
    const front = (target: string) =>
      fetch(`${base}/overview/front`, { method: "POST", body: JSON.stringify({ target }) });
    await expect.poll(async () => (await overview()).find((p) => p.target === stray.id)?.title).toBe("Stray page");
    const pages = await overview();
    const mine = pages.find((p) => p.tab === taskTab)!;
    expect(mine).toMatchObject({ owner: "task", task: "任务OV", holder: "ai", title: "Overview task" });
    expect(pages.find((p) => p.target === stray.id)).toMatchObject({
      tab: null,
      owner: null,
      task: null,
      holder: null,
    });
    for (const target of [mine.target, stray.id]) {
      const shot = (await (await fetch(`${base}/overview/shot?target=${target}`)).json()) as {
        mimeType: string;
        data: string;
      };
      expect(shot.mimeType).toBe("image/jpeg");
      expect([...Buffer.from(shot.data, "base64").subarray(0, 2)]).toEqual([0xff, 0xd8]);
    }
    expect((await fetch(`${base}/overview/shot?target=FFFFFFFFFFFFFFFF`)).status).toBe(404);
    // A task's tab comes forward and is kept on top, still its agent's to drive.
    expect((await front(mine.target)).status).toBe(200);
    expect((await overview()).find((p) => p.tab === taskTab)).toMatchObject({ front: true, holder: "ai" });
    expect((await call("OV", "browser_get_text", { tab: taskTab })).result?.isError).toBeFalsy();
    // A page nobody owns comes forward too; nothing pinned is raised over it afterwards.
    expect((await front(stray.id)).status).toBe(200);
    expect((await overview()).some((p) => p.front)).toBe(false);
    expect((await front("0000000000000000")).status).toBe(404);
    await fetch(`${process.env.PA_TABS_CDP}/json/close/${stray.id}`);
    await post("/finish", { key: "OV" });
    site.close();
  },
  60_000,
);

// ------------------------------------------------ each test below starts from an empty record

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Reclaim = (reason: string, opts?: { need?: number; exceptKey?: string }) => Promise<string[]>;
const reclaim: Reclaim = (reason, opts) => (require(SCRIPT) as { reclaimMemory: Reclaim }).reclaimMemory(reason, opts);
const plain = (title: string, extra = "") => `data:text/html,<title>${title}</title>${extra}`;
/** Close every recorded tab (handing held ones back first), so nothing pinned or left over weighs in. */
async function clearTabs(): Promise<void> {
  setMemory(0.1);
  // A tool call passes the ready barrier, so the browser exists even when this test runs alone.
  await call("SETUP", "browser_tab_list");
  for (const t of await records()) {
    if (t.key === "person") {
      await post("/close", { tab: t.id });
      continue;
    }
    if (t.holder === "human") await control(t.id, "release");
    await call(t.key, "browser_tab_close", { tab: t.id });
  }
  expect(await records()).toEqual([]);
}
async function siteOf(handler: http.RequestListener): Promise<{ origin: string; close: () => void }> {
  const site = http.createServer(handler);
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  return { origin: `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`, close: () => site.close() };
}

it.skipIf(!hasChromium)(
  "signs in on a tab one run at a time: a second vault request while one is typing is refused",
  async () => {
    await clearTabs();
    const received: string[] = [];
    const site = await siteOf((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.method === "POST") {
        let b = "";
        req.on("data", (c) => (b += c));
        req.on("end", () => {
          received.push(b);
          res.end("<title>In</title>in");
        });
        return;
      }
      res.end(
        '<title>Sign in</title><form method="post" action="/done"><input id="u" name="u"><input id="p" name="p" type="password"><button>Go</button></form>',
      );
    });
    const login = async (body: Record<string, unknown>) => {
      const res = await fetch(`${base}/login`, { method: "POST", body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as { result?: string; error?: string } };
    };
    try {
      const tab = tabIdOf(await call("VL", "browser_navigate", { url: `${site.origin}/login` }))!;
      // A slow first step keeps the first run typing while the second request arrives (a retry after a timeout).
      const steps = [
        { action: "wait", ms: 1000 },
        { action: "fill", selector: "#u", value: "{{username}}" },
        { action: "fill", selector: "#p", value: "{{password}}" },
        { action: "press", selector: "#p", key: "Enter" },
      ];
      const waiting = call("VL", "browser_login", { steps });
      await expect.poll(async () => (await records("VL"))[0]?.request).toMatchObject({ kind: "login" });
      const cred = { key: "VL", tab, site: site.origin, username: "max", password: "pw-1" };
      const first = login(cred);
      await sleep(300);
      expect((await login(cred)).status).toBe(409);
      expect((await first).body.result).toBe("submitted");
      expect(text(await waiting)).toContain("filled in the account and password using the steps and submitted");
      expect(received).toEqual(["u=max&p=pw-1"]);
    } finally {
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "keeps a finished tab the person took over, or is looking at, when the finished-tab cap closes others",
  async () => {
    await clearTabs();
    const open = async (key: string) => tabIdOf(await call(key, "browser_navigate", { url: page(key, key) }))!;
    const held = await open("FA");
    await post("/finish", { key: "FA" });
    const watched = await open("FB");
    await post("/finish", { key: "FB" });
    // "Please pay yourself": the person took a finished task's tab over; the console shows another one.
    expect((await control(held, "take", "FA")).status).toBe(200);
    expect(await post("/pointer", { action: "focus", tab: watched, task: "FB" })).toMatchObject({ tab: watched });
    try {
      for (const k of ["FC", "FD", "FE"]) {
        await open(k);
        await post("/finish", { key: k });
      }
      await open("FF");
      const left = await records();
      expect(left.map((t) => t.id)).toEqual(expect.arrayContaining([held, watched]));
      // The cap still holds for the others: the oldest of them went.
      expect(left.filter((t) => t.finishedAt && t.id !== held && t.id !== watched).map((t) => t.key)).toEqual([
        "FD",
        "FE",
      ]);
    } finally {
      await control(held, "release", "FA");
    }
  },
);

it.skipIf(!hasChromium)(
  "hands a finished task's taken-over tab back when another task opens a page, and lets it give way unless it holds something typed",
  async () => {
    await clearTabs();
    type Page = { target: string; tab: string | null; holder: string | null; closable: boolean };
    const overview = async () => ((await (await fetch(`${base}/overview`)).json()) as { pages: Page[] }).pages;
    const closePage = (target: string) =>
      fetch(`${base}/overview/close`, { method: "POST", body: JSON.stringify({ target }) });
    const takeFinished = async (key: string, typed = "") => {
      const tab = tabIdOf(await call(key, "browser_navigate", { url: page(key, key) }))!;
      if (typed)
        await call(key, "browser_evaluate", {
          script: `document.querySelector('#q').value = ${JSON.stringify(typed)}`,
        });
      await post("/finish", { key });
      expect((await control(tab, "take", key)).status).toBe(200);
      return tab;
    };
    try {
      // The person took over the pages of three tasks that have since finished, and never handed them back.
      const typed = await takeFinished("LA", "还没提交的话");
      const empty = await takeFinished("LB");
      const watched = await takeFinished("LC");
      // The console still shows the last one.
      await post("/pointer", { action: "focus", tab: watched, task: "LC" });
      setMemory(0.95);
      const refused = await call("LN", "browser_navigate", { url: page("Needed", "needed") });
      const left = await records();
      // The one nobody looks at and holding nothing went; the one with unsent words stays, back with the agent; the watched one is untouched.
      expect(left.map((t) => t.id).sort()).toEqual([typed, watched].sort());
      expect(left.find((t) => t.id === typed)).toMatchObject({ holder: "ai", key: "LA" });
      expect(left.find((t) => t.id === watched)).toMatchObject({ holder: "human" });
      expect(left.some((t) => t.id === empty)).toBe(false);
      // Still no room: the task learns which pages the person keeps, to say so instead of only "memory is tight".
      expect(refused.result?.isError).toBe(true);
      expect(text(refused)).toContain("Sandbox memory is tight");
      expect(text(refused)).toContain("The user keeps these pages open");
      expect(text(refused)).toContain("taken over by the user in the task");
      expect(text(refused)).toContain("tabs button");
      // The person closes them from the overview; a running task's own tab is not theirs to close.
      setMemory(0.1);
      const running = tabIdOf(await call("LN", "browser_navigate", { url: page("Needed", "needed") }))!;
      const pages = await overview();
      const of = (tab: string) => pages.find((p) => p.tab === tab)!;
      expect(of(typed).closable).toBe(true);
      expect(of(watched).closable).toBe(true);
      expect(of(running).closable).toBe(false);
      const inUse = await closePage(of(running).target);
      expect(inUse.status).toBe(409);
      expect(await inUse.json()).toMatchObject({ error: "in_use" });
      expect((await closePage(of(typed).target)).status).toBe(200);
      expect((await closePage(of(watched).target)).status).toBe(200);
      expect((await closePage("FFFFFFFFFFFFFFFF")).status).toBe(404);
      await expect.poll(async () => (await records()).map((t) => t.id)).toEqual([running]);
    } finally {
      setMemory(0.1);
    }
  },
  60_000,
);

it.skipIf(!hasChromium)(
  "gives the person a window opened from the tab they hold, and leaves the task's cursor where it was",
  async () => {
    await clearTabs();
    const site = await siteOf((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(
        req.url === "/pay"
          ? '<title>Pay</title><p>card form</p><input id="card" autofocus>'
          : `<title>Shop</title><body style="margin:0"><button style="position:fixed;left:0;top:0;width:100vw;height:100vh" onclick="window.open('/pay')">pay</button>`,
      );
    });
    try {
      const opener = tabIdOf(await call("PO", "browser_navigate", { url: `${site.origin}/` }))!;
      expect((await control(opener, "take", "PO")).status).toBe(200);
      await post("/pointer", { tab: opener, task: "PO", action: "click", x: 0.5, y: 0.5 });
      await expect.poll(async () => (await records("PO")).length).toBe(2);
      const popup = (await records("PO")).find((t) => t.id !== opener)!;
      expect(popup).toMatchObject({ holder: "human" });
      // The agent's next call does not land in the payment window…
      const read = await call("PO", "browser_get_text");
      expect(read.result?.isError).toBe(true);
      expect(text(read)).toContain("The user is operating");
      // …and the person's phone input goes into it.
      expect(
        (
          await fetch(`${base}/input`, {
            method: "POST",
            body: JSON.stringify({ task: "PO", tab: popup.id, text: "4242" }),
          })
        ).status,
      ).toBe(200);
    } finally {
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "frees memory without closing a page the person looks at, has typed into or just used",
  async () => {
    await clearTabs();
    const site = await siteOf((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<title>P ${req.url}</title><input style="position:fixed;left:0;top:0;width:100vw;height:100vh">`);
    });
    const open = async (url: string) =>
      (
        (await (await fetch(`${base}/open`, { method: "POST", body: JSON.stringify({ url }) })).json()) as {
          tab: TabRecord;
        }
      ).tab.id;
    const act = (route: string, tab: string, body: Record<string, unknown>) =>
      fetch(`${base}${route}`, { method: "POST", body: JSON.stringify({ task: "person", tab, ...body }) });
    try {
      await open(`${site.origin}/idle`);
      const typed = await open(`${site.origin}/typed`);
      const used = await open(`${site.origin}/used`);
      await act("/pointer", typed, { action: "click", x: 0.5, y: 0.5 });
      expect((await act("/input", typed, { text: "还没发出去的话" })).status).toBe(200);
      const watched = tabIdOf(await call("FT", "browser_navigate", { url: plain("Watched") }))!;
      await post("/finish", { key: "FT" });
      // The console shows the finished task's tab.
      await post("/pointer", { action: "focus", tab: watched, task: "FT" });
      await sleep(400);
      // A key pressed on the phone: that tab is in use, however long ago it opened.
      expect((await act("/input", used, { key: "ArrowDown" })).status).toBe(200);
      setMemory(0.88);
      const closed = await reclaim("poll");
      expect(closed).toContain(`${site.origin}/idle`);
      expect((await records()).map((t) => t.id)).toEqual(expect.arrayContaining([watched, typed, used]));
    } finally {
      setMemory(0.1);
      site.close();
    }
  },
);

it.skipIf(!hasChromium)(
  "checks each page again right before closing it: one the person took over meanwhile stays",
  async () => {
    await clearTabs();
    await call("RY", "browser_navigate", { url: plain("RY") });
    await post("/finish", { key: "RY" });
    for (const i of [1, 2, 3]) await call("RX", "browser_tab_new", { url: plain(`RX${i}`) });
    await post("/finish", { key: "RX" });
    const last = (await records("RX")).at(-1)!.id;
    setMemory(0.88);
    try {
      // Each close waits for the renderer to give its memory back; the person takes the last tab over meanwhile.
      const run = reclaim("poll");
      await sleep(500);
      expect((await control(last, "take", "RX")).status).toBe(200);
      const closed = await run;
      expect(closed.join(" ")).not.toContain("RX3");
      expect((await records()).map((t) => t.id)).toContain(last);
    } finally {
      setMemory(0.1);
    }
  },
);

it.skipIf(!hasChromium)(
  "keeps the tab a task works in by its number, and a tab just handed back, when memory is short",
  async () => {
    await clearTabs();
    const worked = tabIdOf(await call("WT", "browser_tab_new", { url: plain("Worked") }))!;
    await call("WT", "browser_tab_new", { url: plain("OpenedLast") });
    const handed = tabIdOf(await call("WR", "browser_tab_new", { url: plain("Handed") }))!;
    await call("WR", "browser_tab_new", { url: plain("WRlast") });
    const elsewhere = tabIdOf(await call("WE", "browser_navigate", { url: plain("Elsewhere") }))!;
    expect((await control(handed, "take", "WR")).status).toBe(200);
    await sleep(400);
    // The task keeps working in its first tab, naming it.
    expect((await call("WT", "browser_scroll", { tab: worked })).result?.isError).toBeFalsy();
    await sleep(400);
    expect((await control(handed, "release", "WR")).status).toBe(200);
    // The console moves on to another task's tab: neither is the one on top.
    await post("/pointer", { action: "focus", tab: elsewhere, task: "WE" });
    setMemory(0.95);
    try {
      await call("WN", "browser_navigate", { url: plain("Needed") });
      expect((await records()).map((t) => t.id)).toEqual(expect.arrayContaining([worked, handed]));
    } finally {
      setMemory(0.1);
    }
  },
);

it.skipIf(!hasChromium)(
  "refuses a task at its tab cap before closing anyone's pages, and a page that fits closes no other task's tab",
  async () => {
    await clearTabs();
    for (const i of [1, 2, 3]) await call("CA", "browser_tab_new", { url: plain(`CA${i}`) });
    const spare = tabIdOf(await call("CB", "browser_tab_new", { url: plain("CBspare") }))!;
    await call("CB", "browser_tab_new", { url: plain("CBworking") });
    const nav = tabIdOf(await call("NA", "browser_navigate", { url: plain("NA") }))!;
    await sleep(400);
    try {
      setMemory(0.95);
      const refused = await call("CA", "browser_tab_new", { url: plain("CA4") });
      expect(text(refused)).toContain("at most 3 tabs open at once");
      expect((await records()).map((t) => t.id)).toContain(spare);
      // 3.2 of 4 GB in use: above the low mark, but the page fits: nobody else's tab gives way.
      setMemory(0.8, 0, 4e9);
      expect((await call("NA", "browser_navigate", { url: plain("NA2"), tab: nav })).result?.isError).toBeFalsy();
      expect((await records()).map((t) => t.id)).toContain(spare);
    } finally {
      setMemory(0.1);
    }
  },
);

it.skipIf(!hasChromium)("does not let a crash's memory request settle for a lighter look already running", async () => {
  await clearTabs();
  await fetch(`${process.env.PA_TABS_CDP}/json/new?${encodeURIComponent(plain("Joined stray"))}`, { method: "PUT" });
  await sleep(300);
  // A look notes the untracked page; it counts as unused once it has stayed put a while.
  await reclaim("poll");
  await sleep(400);
  setMemory(0.88);
  try {
    const [poll, crash] = await Promise.all([reclaim("poll"), reclaim("crash")]);
    expect(poll.join(" ")).not.toContain("Joined");
    expect(crash.join(" ")).toContain("Joined");
  } finally {
    setMemory(0.1);
  }
});

it.skipIf(!hasChromium)("types for a person only into a held tab of the task named", async () => {
  await clearTabs();
  const held = tabIdOf(await call("HT", "browser_navigate", { url: plain("Held", "<input id=q autofocus>") }))!;
  expect((await control(held, "take", "HT")).status).toBe(200);
  const typeIn = (body: Record<string, unknown>) =>
    fetch(`${base}/input`, { method: "POST", body: JSON.stringify(body) });
  expect((await typeIn({ task: "OTHER", text: "x" })).status).toBe(409);
  expect((await typeIn({ task: "person", text: "x" })).status).toBe(409);
  expect(
    (
      await fetch(`${base}/pointer`, {
        method: "POST",
        body: JSON.stringify({ task: "OTHER", action: "scroll", dy: 10 }),
      })
    ).status,
  ).toBe(409);
  expect((await typeIn({ task: "HT", text: "ok" })).status).toBe(200);
  await control(held, "release", "HT");
  expect(text(await call("HT", "browser_evaluate", { script: "document.querySelector('#q').value" }))).toBe("ok");
});

it.skipIf(!hasChromium)(
  "past the deadline closes the hung tab the tool used, never the person's",
  async () => {
    await clearTabs();
    const stuck = tabIdOf(await call("BT", "browser_tab_new", { url: plain("Stuck") }))!;
    const busy = tabIdOf(await call("BT", "browser_tab_new", { url: plain("Busy") }))!;
    const { targetId } = (await records("BT")).find((t) => t.id === busy) as TabRecord & { targetId: string };
    const target = (
      (await (await fetch(`${process.env.PA_TABS_CDP}/json/list`)).json()) as Array<{
        id: string;
        webSocketDebuggerUrl: string;
      }>
    ).find((t) => t.id === targetId)!;
    try {
      // The task's current tab runs a heavy script, and the person has taken it over.
      await new Promise<void>((resolve) => {
        const ws = new WebSocket(target.webSocketDebuggerUrl);
        ws.onopen = () => {
          ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: "while (true) {}" } }));
          setTimeout(() => {
            ws.close();
            resolve();
          }, 300);
        };
      });
      void control(busy, "take", "BT").catch(() => undefined);
      await expect.poll(async () => (await records("BT")).find((t) => t.id === busy)?.holder).toBe("human");
      const r = await call("BT", "browser_evaluate", { tab: stuck, script: "while (true) {}" });
      expect(text(r)).toContain(`Tab ${stuck} stopped responding and was closed`);
      expect((await records("BT")).find((t) => t.id === busy)).toMatchObject({ holder: "human" });
    } finally {
      await fetch(`${process.env.PA_TABS_CDP}/json/close/${targetId}`).catch(() => undefined);
      await expect.poll(async () => (await records("BT")).map((t) => t.id)).not.toContain(busy);
    }
  },
  30_000,
);

it.skipIf(!hasChromium)(
  "reopens the page a finished task left as a new tab of that task, held by the person",
  async () => {
    const site = http.createServer((req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(`<title>Checkout ${req.url}</title><p>checkout</p>`);
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}/spc`;
    const reopen = (body: unknown) => fetch(`${base}/reopen`, { method: "POST", body: JSON.stringify(body) });
    for (const bad of [
      { key: "RO", url: "file:///etc/passwd" },
      { key: "RO", url: "javascript:alert(1)" },
      { key: "person", url },
      { url },
    ]) {
      expect((await reopen(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    // Two taps at once (or a retry after a lost answer): one tab, the same for both.
    const [res, again] = await Promise.all([
      reopen({ key: "RO", url, title: "旧标题" }),
      reopen({ key: "RO", url, title: "旧标题" }),
    ]);
    expect(res.status).toBe(200);
    const { tab } = (await res.json()) as { tab: TabRecord };
    expect(tab).toMatchObject({ key: "RO", holder: "human", url });
    expect(((await again.json()) as { tab: TabRecord }).tab.id).toBe(tab.id);
    expect((await records("RO")).map((t) => t.id)).toEqual([tab.id]);
    // The answer comes once the page is on its way; its own title follows when it has loaded.
    await expect.poll(async () => (await records("RO")).find((t) => t.id === tab.id)?.title).toBe("Checkout /spc");
    // A finished task's page: handed back, it is cleared like the task's other finished tabs.
    expect(tab.finishedAt).toEqual(expect.any(Number));
    // The task's agent (a follow-up) is shut out until the person hands it back.
    expect(text(await call("RO", "browser_get_text", { tab: tab.id }))).toContain("The user is operating");
    expect((await control(tab.id, "release", "RO")).status).toBe(200);
    expect((await records("RO")).find((t) => t.id === tab.id)).toMatchObject({ holder: "ai" });
    site.close();
  },
);
