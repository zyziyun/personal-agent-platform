import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AgentManager } from "../../src/control/codex/manager.js";
import { openDb, type Db } from "../../src/control/db.js";
import { Logger } from "../../src/common/logger.js";
import {
  handBackToAgent,
  HUMAN_WAIT_HINT,
  pruneBeforeSnapshot,
  TAB_POLICY,
  tabMcpServers,
  tabThreadConfig,
  type BrowserTask,
  type TabRecord,
} from "../../src/control/browser/tabs.js";
import type { BrowserRuntimeLike } from "../../src/control/browser/lifecycle.js";
import { FakeCodex, testConfig } from "../helpers/harness.js";
import { KB_POLICY } from "../../src/control/kb.js";
import { SCHEDULE_POLICY } from "../../src/control/scheduleTool.js";
import { IMAGE_POLICY } from "../../src/control/imageTool.js";
import type { Config } from "../../src/control/config.js";
import { macNativeMcpServers, macNativeThreadServers } from "../../src/control/mac/macNative.js";
import { REQUEST_HUMAN_TOOL, USER_BROWSER_POLICY } from "../../src/control/userBrowser/userBrowser.js";

class RecordingCodex extends FakeCodex {
  threadOpts: Array<{ browserTask?: BrowserTask; developerInstructions?: string }> = [];
  resumes: Array<[string, string | undefined, BrowserTask | undefined]> = [];
  override async startThread(
    opts: Parameters<FakeCodex["startThread"]>[0] & { browserTask?: BrowserTask; developerInstructions?: string },
  ) {
    this.threadOpts.push(opts);
    return super.startThread(opts);
  }
  override async resumeThread(threadId: string, developerInstructions?: string, browserTask?: BrowserTask) {
    this.resumes.push([threadId, developerInstructions, browserTask]);
  }
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
let db: Db, agent: AgentManager, codex: RecordingCodex, cfg: Config;
const log: string[] = [];
let releaseGate!: () => void;

beforeEach(async () => {
  log.length = 0;
  db = openDb(":memory:");
  codex = new RecordingCodex();
  const tabs = {
    ensure: async () => void log.push("ensure"),
    // The finish is slow on purpose: the browser hold must outlive it.
    finish: (key: string) =>
      new Promise<void>((resolve) => {
        log.push(`finish:${key}`);
        releaseGate = () => {
          log.push("finished");
          resolve();
        };
      }),
    prune: async () => void log.push("prune"),
    list: async () => [],
    control: async () => null,
    screenshot: async () => null,
    input: async () => ({ status: 200, body: {} }),
    pointer: async () => ({ status: 200, body: {} }),
    open: async () => ({ status: 200, body: {} }),
    close: async () => ({ status: 200, body: {} }),
    login: async () => ({ status: 409, body: {} }),
  };
  const browser = { reserveTurn: () => () => void log.push("lease-end"), ready: async () => void log.push("ready") };
  cfg = testConfig("/tmp/pa-tabs-wiring", 1);
  agent = new AgentManager({ cfg, db, codex, log: new Logger("error", undefined, false), browser, tabs });
  await agent.init();
});

afterEach(() => {
  agent.shutdown();
  db.close();
});

it("tells the executor about the knowledge base only when this runtime was granted it", async () => {
  const plain = agent.createConversation({ title: "没有知识库" });
  agent.submitTurn({ conversationId: plain.id, text: "hi", clientMessageId: "k1" });
  await tick();
  expect(codex.threadOpts[0]?.developerInstructions).not.toContain(KB_POLICY);

  cfg.kb = { url: "http://host.docker.internal:4996/kb/token/mcp" };
  const granted = agent.createConversation({ title: "有知识库" });
  agent.submitTurn({ conversationId: granted.id, text: "hi", clientMessageId: "k2" });
  await tick();
  expect(codex.threadOpts[1]?.developerInstructions).toContain(TAB_POLICY);
  expect(codex.threadOpts[1]?.developerInstructions?.endsWith(KB_POLICY)).toBe(true);
});

it("tells the executor its schedules are the account's, kept outside the conversation", async () => {
  const plain = agent.createConversation({ title: "没有定时工具" });
  agent.submitTurn({ conversationId: plain.id, text: "hi", clientMessageId: "s1" });
  await tick();
  expect(codex.threadOpts[0]?.developerInstructions).not.toContain(SCHEDULE_POLICY);

  cfg.schedule = { url: "http://host.docker.internal:4996/schedule/token/mcp" };
  const granted = agent.createConversation({ title: "有定时工具" });
  agent.submitTurn({ conversationId: granted.id, text: "hi", clientMessageId: "s2" });
  await tick();
  expect(codex.threadOpts[1]?.developerInstructions).toContain(SCHEDULE_POLICY);
  expect(SCHEDULE_POLICY).toContain("Do not say that scheduled tasks only last for the current session");
});

it("tells the executor to draw pictures with the image tool only when this runtime has one", async () => {
  const plain = agent.createConversation({ title: "没有出图工具" });
  agent.submitTurn({ conversationId: plain.id, text: "hi", clientMessageId: "i1" });
  await tick();
  expect(codex.threadOpts[0]?.developerInstructions).not.toContain(IMAGE_POLICY);

  cfg.image = { url: "http://host.docker.internal:4996/image/token/mcp" };
  const granted = agent.createConversation({ title: "有出图工具" });
  agent.submitTurn({ conversationId: granted.id, text: "hi", clientMessageId: "i2" });
  await tick();
  expect(codex.threadOpts[1]?.developerInstructions).toContain(IMAGE_POLICY);
  expect(IMAGE_POLICY).toContain("![description](path)");
  expect(IMAGE_POLICY).toContain("pa-graphic skill");
  expect(IMAGE_POLICY).toContain("one image_generate call that draws the whole image");
  expect(IMAGE_POLICY).toContain("pass it in reference_paths");
});

it("records every execution thread's tabs against its task and marks them finished before the browser hold ends", async () => {
  const conv = agent.createConversation({ title: "查网页" });
  agent.submitTurn({ conversationId: conv.id, text: "open a page", clientMessageId: "w1", requiresBrowser: true });
  await tick();
  expect(log.slice(0, 2)).toEqual(["ready", "ensure"]);
  expect(codex.threadOpts[0]?.browserTask).toEqual({ key: conv.id, title: "查网页" });
  expect(codex.threadOpts[0]?.developerInstructions).toContain(TAB_POLICY);

  codex.completeTurn(codex.startedTurns[0]!.turnId);
  await tick();
  expect(log).toContain(`finish:${conv.id}`);
  expect(log).not.toContain("lease-end");
  releaseGate();
  await tick();
  expect(log.slice(-2)).toEqual(["finished", "lease-end"]);
  // Finishing never destroys: only a prune (before an idle release) does.
  expect(log).not.toContain("prune");

  // A later turn resumes the same thread under the same identity.
  agent.submitTurn({ conversationId: conv.id, text: "again", clientMessageId: "w2" });
  await tick();
  expect(codex.resumes.at(-1)?.[2]).toEqual({ key: conv.id, title: "查网页" });
  codex.completeTurn(codex.startedTurns[1]!.turnId);
  await tick();
  releaseGate();
});

it("wires Codex threads and Claude Code turns to the task's identity and title", () => {
  const headers = { "X-PA-Task": "conv_1", "X-PA-Task-Title": encodeURIComponent("任务：订机票") };
  expect(tabThreadConfig({ key: "conv_1", title: "任务：订机票" })).toEqual({
    // A browser hand-over waits up to 30 minutes inside one tool call; the client must allow it.
    mcp_servers: {
      pa_browser: { enabled: false },
      pa_tabs: { url: "http://127.0.0.1:8190/mcp", http_headers: headers, tool_timeout_sec: 31 * 60 },
    },
  });
  expect(tabMcpServers({ key: "conv_1", title: "任务：订机票" })).toEqual({
    pa_tabs: { type: "http", url: "http://127.0.0.1:8190/mcp", headers },
  });
});

it("destroys finished tasks' tabs right before an idle snapshot, and only then", async () => {
  const calls: string[] = [];
  const runtime = {
    status: async () => (calls.push("status"), {}),
    snapshot: async () => (calls.push("snapshot"), {}),
    stop: async () => (calls.push("stop"), {}),
    wake: async () => (calls.push("wake"), {}),
  } as unknown as BrowserRuntimeLike;
  const wrapped = pruneBeforeSnapshot(runtime, {
    ensure: async () => undefined,
    finish: async () => undefined,
    prune: async () => void calls.push("prune"),
    list: async () => [],
    control: async () => null,
    screenshot: async () => null,
    input: async () => ({ status: 200, body: {} }),
    pointer: async () => ({ status: 200, body: {} }),
    open: async () => ({ status: 200, body: {} }),
    close: async () => ({ status: 200, body: {} }),
    login: async () => ({ status: 409, body: {} }),
  });
  await wrapped.status();
  await wrapped.wake();
  await wrapped.snapshot();
  await wrapped.stop();
  expect(calls).toEqual(["status", "wake", "prune", "snapshot", "stop"]);
});

it("makes sure the current tab server runs before typing for a person", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const seen: string[] = [];
  const container = {
    execInSandbox: async (argv: string[]) => {
      const route = argv.find((a) => a.startsWith("http://127.0.0.1:8190/")) ?? argv[0]!;
      seen.push(route.replace("http://127.0.0.1:8190", ""));
      if (route.endsWith("/healthz")) return { code: 0, stdout: JSON.stringify({ version: "old" }), stderr: "" };
      if (route.endsWith("/input")) return { code: 0, stdout: '{"title":"t","url":"u"}\n200', stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    writeFileInSandbox: async () => undefined,
    execDetached: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  const runtime = { ensureScripts: async () => undefined };
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-input", 1),
    new Logger("error", undefined, false),
    container as never,
    runtime as never,
  );
  // The stale server is replaced (it never reports the new version here, so ensure gives up and input refuses honestly).
  const out = await tabs.input({ text: "hi" });
  expect(seen[0]).toBe("/healthz");
  expect(out.status).toBe(503);
  expect(seen).not.toContain("/input");
}, 20_000);

/** A container whose tab server answers health checks as scripted; every other call is recorded. */
function scriptedTabServer(answers: Array<"silent" | "current">) {
  const version = createHash("sha256")
    .update(
      fs.readFileSync(path.resolve(import.meta.dirname, "../../src/control/browser/scripts/tab-server.cjs"), "utf8"),
    )
    .digest("hex")
    .slice(0, 16);
  const seen: string[] = [];
  let started = false;
  const container = {
    execInSandbox: async (argv: string[]) => {
      if (argv.some((a) => a.endsWith("/healthz"))) {
        const answer = started ? "current" : (answers.shift() ?? "silent");
        seen.push(`health:${answer}`);
        return answer === "current"
          ? { code: 0, stdout: JSON.stringify({ version }), stderr: "" }
          : { code: 28, stdout: "", stderr: "" };
      }
      seen.push(argv.join(" "));
      return { code: 0, stdout: "", stderr: "" };
    },
    writeFileInSandbox: async () => undefined,
    execDetached: async () => {
      seen.push("start");
      started = true;
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { container, seen };
}

it("stops a tab server that holds the port but no longer answers, then starts the current one", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const { container, seen } = scriptedTabServer(["silent", "silent"]);
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-stuck", 1),
    new Logger("error", undefined, false),
    container as never,
    { ensureScripts: async () => undefined } as never,
  );
  await tabs.ensure();
  // Only that exact script's process is killed (its event loop is stuck, so only SIGKILL ends it).
  expect(seen.filter((s) => !s.startsWith("chmod"))).toEqual([
    "health:silent",
    "health:silent",
    `pkill -KILL -f -x node ${tabs.scriptPath}`,
    "start",
    "health:current",
  ]);
});

it("leaves a tab server alone when it answers the second time", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const { container, seen } = scriptedTabServer(["silent", "current"]);
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-busy", 1),
    new Logger("error", undefined, false),
    container as never,
    { ensureScripts: async () => undefined } as never,
  );
  await tabs.ensure();
  expect(seen).toEqual(["health:silent", "health:current"]);
});

it("waits for a vault sign-in as long as its longest run can take", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const { container } = scriptedTabServer(["current"]);
  const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
  const exec = container.execInSandbox;
  container.execInSandbox = async (argv: string[], opts?: { timeoutMs?: number }) => {
    calls.push({ argv, timeoutMs: opts?.timeoutMs });
    return exec(argv);
  };
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-login", 1),
    new Logger("error", undefined, false),
    container as never,
    { ensureScripts: async () => undefined } as never,
  );
  await tabs.login("conv_1", "t1", { site: "example.com", username: "u", password: "p" });
  const login = calls.find((c) => c.argv.some((a) => a.endsWith("/login")))!;
  const seconds = Number(login.argv[login.argv.indexOf("-m") + 1]);
  // Giving up earlier leaves the run typing while the vault asks again into the same page:
  // a 3-step load, 15 steps that each check a password box and fill it, then settling (8 s a step).
  expect(seconds).toBeGreaterThanOrEqual(3 * 8 + 15 * 2 * 8 + 8 + 1.5);
  expect(login.timeoutMs).toBeGreaterThan(seconds * 1000);
});

it("words the tab server's refusals, sign-in failures and unworded requests in the reader's language", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const { runInLocale } = await import("../../src/control/i18n/index.js");
  const { container } = scriptedTabServer(["current"]);
  const sent: Record<string, unknown>[] = [];
  const exec = container.execInSandbox;
  const answers: Record<string, string> = {
    "/input":
      JSON.stringify({
        error: "not_held",
        task: "Book flights",
        message: 'Task "Book flights" is operating this page; tap "Take over" first',
      }) + "\n409",
    "/login":
      JSON.stringify({
        result: "failed",
        error: "Step 2 (fill #pw) failed: Timeout",
        failure: { code: "step_failed", step: 2, label: "fill #pw", detail: "Timeout" },
      }) + "\n200",
    "/open": JSON.stringify({ tab: { id: "t9" } }) + "\n200",
    "/tabs": JSON.stringify({
      tabs: [
        { id: "t1", key: "conv_1", title: "x", request: { reason: "", at: 1 } },
        { id: "t2", key: "conv_1", title: "x", request: { kind: "login", site: "example.com", reason: "", at: 1 } },
        { id: "t3", key: "conv_1", title: "x", request: { reason: "Solve the CAPTCHA", at: 1 } },
      ],
    }),
  };
  container.execInSandbox = async (argv: string[], opts?: { stdin?: string }) => {
    const route = Object.keys(answers).find((r) => argv.some((a) => a.split("?")[0]!.endsWith(`8190${r}`)));
    if (!route) return exec(argv);
    if (opts?.stdin) sent.push(JSON.parse(opts.stdin) as Record<string, unknown>);
    return { code: 0, stdout: answers[route]!, stderr: "" };
  };
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-worded", 1),
    new Logger("error", undefined, false),
    container as never,
    { ensureScripts: async () => undefined } as never,
  );
  // Each request is answered in its own language, not the sandbox's English.
  expect((await runInLocale("zh-CN", () => tabs.input({ text: "hi" }))).body.message).toBe(
    "这个页面正由任务「Book flights」操作，请先点“接管”",
  );
  expect((await tabs.input({ text: "hi" })).body.message).toBe(
    'The task "Book flights" is using this page. Tap "Take over" first.',
  );
  expect(
    (await runInLocale("es", () => tabs.login("conv_1", "t1", { site: "example.com", username: "u", password: "p" })))
      .body.error,
  ).toBe("El paso 2 (fill #pw) falló: Timeout");
  // A tab a person opens is named in their language until the page gives its own title.
  await runInLocale("zh-TW", () => tabs.open("https://example.com/"));
  expect(sent.at(-1)).toMatchObject({ url: "https://example.com/", title: "你開啟的網頁" });
  // A request the agent left without words is worded for whoever reads the list; its own words stay.
  const reasons = (await runInLocale("zh-CN", () => tabs.list("conv_1"))).map((tab) => tab.request?.reason);
  expect(reasons).toEqual(["需要你在浏览器里操作", "需要登录 example.com", "Solve the CAPTCHA"]);
  expect((await tabs.list("conv_1"))[1]!.request!.reason).toBe("Sign-in needed for example.com");
});

it("says so when a turn's end never reached the tab server", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  const container = {
    execInSandbox: async () => ({ code: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 500" }),
  };
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    await new TabServer(
      testConfig("/tmp/pa-tabs-finish", 1),
      new Logger("info", undefined, true),
      container as never,
      {} as never,
    ).finish("conv_1");
  } finally {
    spy.mockRestore();
  }
  expect(lines.join("")).toMatch(/"level":"warn".*"route":"\/finish"/);
});

it("marks the tabs of a turn cut off by a restart finished, unless the sandbox is known to be stopped", async () => {
  const finished: string[] = [];
  const tabs = {
    ensure: async () => undefined,
    finish: async (key: string) => void finished.push(key),
    prune: async () => undefined,
    list: async () => [],
    control: async () => null,
    screenshot: async () => null,
    input: async () => ({ status: 200, body: {} }),
    pointer: async () => ({ status: 200, body: {} }),
    open: async () => ({ status: 200, body: {} }),
    close: async () => ({ status: 200, body: {} }),
    login: async () => ({ status: 409, body: {} }),
  };
  const restart = async (cold: boolean) => {
    const conv = agent.createConversation({ title: cold ? "沙箱已停" : "重启前在用浏览器" });
    db.prepare(
      "INSERT INTO turns (id, conversation_id, client_message_id, status, input_text, created_at) VALUES (?,?,?,?,?,?)",
    ).run(`turn_${conv.id}`, conv.id, `m_${conv.id}`, "running", "x", Date.now());
    const fresh = new AgentManager({
      cfg,
      db,
      codex: new RecordingCodex(),
      log: new Logger("error", undefined, false),
      tabs,
    });
    await fresh.init({ cold });
    await tick();
    fresh.shutdown();
    return conv.id;
  };
  // A stopped sandbox has no tab server to tell (and nothing is asked of it).
  await restart(true);
  expect(finished).toEqual([]);
  const cut = await restart(false);
  expect(finished).toEqual([cut]);
});

it("reuses a whole tab listing for a moment, and reads again after a change", async () => {
  const { TabServer } = await import("../../src/control/browser/tabs.js");
  let listings = 0;
  const container = {
    execInSandbox: async (argv: string[]) => {
      if (argv.some((a) => a.endsWith("/tabs"))) {
        listings += 1;
        return { code: 0, stdout: JSON.stringify({ tabs: [] }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ tab: null }), stderr: "" };
    },
    writeFileInSandbox: async () => undefined,
    execDetached: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  const tabs = new TabServer(
    testConfig("/tmp/pa-tabs-reuse", 1),
    new Logger("error", undefined, false),
    container as never,
    { ensureScripts: async () => undefined } as never,
  );
  await tabs.list();
  await tabs.list();
  await tabs.list();
  expect(listings).toBe(1);
  await tabs.control("task_a", "t1", "take");
  await tabs.list();
  expect(listings).toBe(2);
});

it("hands back to the agent every tab waiting on the person: taken over, or asked for and not yet taken", async () => {
  const tab = (id: string, holder: "ai" | "human", request: TabRecord["request"]) =>
    ({
      id,
      key: "conv_1",
      title: id,
      url: "https://example.com/",
      createdAt: 0,
      lastUsed: 0,
      finishedAt: null,
      holder,
      humanSince: null,
      request,
    }) as TabRecord;
  const released: string[] = [];
  const tabs = {
    list: async () => [tab("t1", "human", null), tab("t2", "ai", { reason: "请登录", at: 1 }), tab("t3", "ai", null)],
    control: async (_key: string, id: string) => {
      released.push(id);
      return null;
    },
  };
  // The page on the Mac's AI Chrome too, when the agent waits on it.
  const mac = { waiting: { holder: "ai" as const, request: "请登录" as string | null }, released: 0 };
  const macPage = {
    view: () => mac.waiting,
    control: async () => {
      mac.released += 1;
    },
  };
  expect(await handBackToAgent("conv_1", tabs, macPage)).toBe(3);
  expect(released).toEqual(["t1", "t2"]);
  expect(mac.released).toBe(1);
  // Nothing waiting: nothing handed back.
  mac.waiting = { holder: "ai", request: null };
  expect(
    await handBackToAgent("conv_1", { list: async () => [tab("t3", "ai", null)], control: tabs.control }, macPage),
  ).toBe(0);
  expect(await handBackToAgent("conv_1", null, null)).toBe(0);
  expect(mac.released).toBe(1);
});

it("gives every execution thread on a runtime with a linked Mac its task identity there, so request_human can always wait for the person", async () => {
  cfg.macNative = { url: "http://host.docker.internal:4996/mac-native/token/mcp" };
  const conv = agent.createConversation({ title: "Weee 加购" });
  agent.submitTurn({ conversationId: conv.id, text: "在 Weee 加购", clientMessageId: "m1" });
  await tick();
  const task = codex.threadOpts[0]!.browserTask!;
  expect(task).toEqual({ key: conv.id, title: "Weee 加购" });
  // Both executors reach the Mac's tools under that identity (the header request_human needs).
  expect(macNativeThreadServers(cfg, task)).toMatchObject({
    pa_mac_native: { http_headers: { "X-PA-Task": conv.id } },
  });
  expect(macNativeMcpServers(cfg, task)).toMatchObject({ pa_mac_native: { headers: { "X-PA-Task": conv.id } } });
  // And are told to wait in it for a sign-in rather than end the turn asking.
  expect(codex.threadOpts[0]!.developerInstructions).toContain(USER_BROWSER_POLICY);
  expect(USER_BROWSER_POLICY).toContain("Never end your turn to ask the user to sign in");
  expect(TAB_POLICY).toContain("Never end your turn to ask the user to sign in");

  codex.completeTurn(codex.startedTurns[0]!.turnId);
  await tick();
  releaseGate();
  agent.submitTurn({ conversationId: conv.id, text: "继续", clientMessageId: "m2" });
  await tick();
  expect(codex.resumes.at(-1)?.[2]).toEqual(task);
  codex.completeTurn(codex.startedTurns[1]!.turnId);
  await tick();
  releaseGate();
});

it("lets the user's written go-ahead outrank handing the page over, in both browsers, and still never touches passwords", () => {
  for (const policy of [TAB_POLICY, USER_BROWSER_POLICY]) {
    expect(policy).toMatch(/written authorization in the conversation outranks/);
    // Codes the agent made or the user gave are typed by the agent, not handed over.
    expect(policy).toMatch(/typing a code you generated/);
    // Steps that cannot be undone still need that go-ahead, asked for in the conversation.
    expect(policy).toMatch(/need that authorization/);
  }
  expect(TAB_POLICY).toMatch(/Call browser_request_human only for what you cannot do even with their permission/);
  expect(TAB_POLICY).toMatch(/Never ask for, type or read passwords/);
  expect(TAB_POLICY).not.toMatch(/Do not ask for passwords or verification codes in the conversation/);
  expect(USER_BROWSER_POLICY).toMatch(
    /never type a password yourself, never read password boxes, never ask the user for the password/,
  );
});

it("every tool that waits for the person tells the agent to stay in the call rather than poll it", () => {
  // Codex runs tools in exec cells that yield after 30 seconds; polling the wait in 1-10
  // second steps re-read about 220k tokens each time while the person typed an SMS code.
  const script = fs.readFileSync(
    path.resolve(import.meta.dirname, "../../src/control/browser/scripts/tab-server.cjs"),
    "utf8",
  );
  expect(script).toContain(`const HUMAN_WAIT_HINT = '${HUMAN_WAIT_HINT}';`);
  expect(script.match(/' \+ HUMAN_WAIT_HINT,/g)).toHaveLength(2); // browser_request_human and browser_login
  expect(TAB_POLICY).toContain(HUMAN_WAIT_HINT);
  expect(REQUEST_HUMAN_TOOL.description).toContain(HUMAN_WAIT_HINT);
  expect(HUMAN_WAIT_HINT).toContain('"yield_time_ms": 1800000');
});
