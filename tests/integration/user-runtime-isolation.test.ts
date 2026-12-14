import { it, expect } from "vitest";
import { startHarness, login, rawUpgrade } from "../helpers/harness.js";
import { createMember } from "../../src/control/auth/owner.js";
import { userNamespace, workspacePrefix, workspaceConfig } from "../../src/control/auth/workspaceHost.js";
import { memberConfig, UserRuntimes } from "../../src/control/tenants.js";
import type { AppContext } from "../../src/control/context.js";

it("binds workspace tickets, HTTP, WebSocket and API collaborators to the authenticated member by path, never owner", async () => {
  const root = await startHarness(),
    member = await startHarness();
  try {
    const user = await createMember(root.ctx.db, "isolated-user", "member-secret-123");
    member.ctx.db
      .prepare(
        "INSERT INTO owners(id,username,role,password_hash,password_salt,password_params,created_at) VALUES (?,?,'member','x','x','{}',0)",
      )
      .run(user.id, user.username);
    member.ctx.sessions = root.ctx.sessions;
    member.ctx.tickets = root.ctx.tickets;
    const prefix = workspacePrefix(user.username);
    expect(prefix).toBe("/u/isolated-user");
    member.ctx.cfg = { ...member.ctx.cfg, ...workspaceConfig(root.ctx.cfg), sandbox: member.ctx.cfg.sandbox };
    root.ctx.runtimeForUser = async (id) => {
      if (id === "owner_1") return root.ctx;
      if (id === user.id) return member.ctx;
      throw Error("unknown");
    };
    const owner = await login(root);
    const ownerConv = root.ctx.agent.createConversation({ title: "private owner conversation" });
    const m = root.ctx.sessions.create(user.id, "primary");
    const headers = {
      cookie: `pa_session=${m.token}; pa_csrf=${m.csrfToken}`,
      "x-csrf-token": m.csrfToken,
      "content-type": "application/json",
    };
    const main = await root.request("/api/main", { headers });
    expect(main.status).toBe(200);
    expect(await main.text()).not.toContain(ownerConv.id);
    expect((await root.request("/api/conversations/" + ownerConv.id, { headers })).status).toBe(404);
    expect((await root.request("/api/settings", { headers })).status).toBe(403);
    expect((await root.request("/api/sandbox/shell-sessions", { method: "POST", headers, body: "{}" })).status).toBe(
      201,
    );
    expect(member.sandbox.requests.some((r) => r.url === "/v1/shell/terminal-url")).toBe(true);
    expect(root.sandbox.requests.some((r) => r.url === "/v1/shell/terminal-url")).toBe(false);

    // The member ticket points at the shared companion origin under the member's own path.
    const ticket = await root.request("/api/workspace/ticket", {
      method: "POST",
      headers,
      body: JSON.stringify({ next: "/terminal" }),
    });
    const link = new URL(((await ticket.json()) as { url: string }).url);
    expect(link.pathname).toBe(`${prefix}/_bootstrap`);
    expect(link.searchParams.get("next")).toBe(`${prefix}/terminal`);
    const boot = await root.request(link.pathname + link.search, { host: "workspace" });
    expect(boot.status).toBe(303);
    expect(boot.headers.get("location")).toBe(`${prefix}/terminal`);
    const cookies = boot.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .join("; ");
    const token = /pa_ws_session=([^;]+)/.exec(cookies)![1];
    expect(root.ctx.sessions.resolve("workspace", token)?.ownerId).toBe(user.id);

    // Prefixed requests reach the member sandbox with the prefix removed.
    expect(
      (await root.request(`${prefix}/set-cookie`, { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(200);
    // Absolute sub-resources without the prefix follow the workspace session's own account.
    expect(
      (await root.request("/set-cookie?absolute=1", { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(200);
    expect(member.sandbox.requests.filter((r) => r.url.startsWith("/set-cookie")).map((r) => r.url)).toEqual([
      "/set-cookie",
      "/set-cookie?absolute=1",
    ]);
    expect(root.sandbox.requests.some((r) => r.url.startsWith("/set-cookie") || r.url.startsWith("/u/"))).toBe(false);
    const ws = await rawUpgrade(root.primaryPort, `${prefix}/v1/shell/ws`, {
      Host: `127.0.0.1:${root.primaryPort}`,
      Origin: `http://127.0.0.1:${root.primaryPort}`,
      Cookie: cookies,
      "Sec-WebSocket-Key": "isolation",
    });
    expect(ws.statusLine).toContain("101");
    expect(
      (await root.request("/api/workspace/session", { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(200);

    // Fail closed: another account's session never opens this member's path, and an unknown path is not found.
    const ownerWs = root.ctx.sessions.create("owner_1", "workspace");
    expect(
      (
        await root.request(`${prefix}/set-cookie`, {
          host: "workspace",
          headers: { cookie: `pa_ws_session=${ownerWs.token}` },
        })
      ).status,
    ).toBe(401);
    // A link from before usernames (the account hash) still opens this member's workspace.
    expect(
      (
        await root.request(`/u/${userNamespace(user.id)}/set-cookie?old=1`, {
          host: "workspace",
          headers: { cookie: cookies },
        })
      ).status,
    ).toBe(200);
    // A /u/... naming no account is a sandbox app's own path: it stays in this session's own sandbox, unstripped.
    await root.request("/u/00000000000000000000/set-cookie", { host: "workspace", headers: { cookie: cookies } });
    expect(member.sandbox.requests.some((r) => r.url === "/u/00000000000000000000/set-cookie")).toBe(true);
    expect(member.sandbox.requests.filter((r) => r.url.startsWith("/set-cookie"))).toHaveLength(3);
    // Replaying the spent member ticket: its own session passes, another account's session does not.
    expect(
      (await root.request(link.pathname + link.search, { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(303);
    expect(
      (
        await root.request(link.pathname + link.search, {
          host: "workspace",
          headers: { cookie: `pa_ws_session=${ownerWs.token}` },
        })
      ).status,
    ).toBe(403);

    root.ctx.runtimeForUser = async (id) => {
      if (id === "owner_1") return root.ctx;
      throw Error("failed");
    };
    expect((await root.request("/api/main", { headers })).status).toBe(503);
    expect(
      (await root.request(`${prefix}/set-cookie`, { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(503);
    expect((await root.request("/api/main", { headers: { cookie: owner.cookie } })).status).toBe(200);
  } finally {
    await member.shutdown();
    await root.shutdown();
  }
});

it("derives disjoint persistent data, volumes and networks, coalesces concurrent creation and denies unknown accounts", async () => {
  const h = await startHarness();
  try {
    const u = await createMember(h.ctx.db, "independent-user", "member-secret-123");
    const a = memberConfig(h.ctx.cfg, u.id, 19001),
      b = memberConfig(h.ctx.cfg, "user_other", 19002);
    for (const key of ["dbPath", "dataDir", "logDir"] as const) expect(a[key]).not.toBe(b[key]);
    for (const key of [
      "workspaceVolume",
      "codexVolume",
      "browserVolume",
      "networkName",
      "containerName",
      "hostPort",
    ] as const) {
      expect(a.sandbox[key]).not.toBe(b.sandbox[key]);
      expect(a.sandbox[key]).not.toBe(h.ctx.cfg.sandbox[key]);
    }
    expect(a.memberRuntime).toBe(true);
    expect(a.bridge.models).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    const oauth = memberConfig(
      { ...h.ctx.cfg, googleClientId: "owner-client", googleClientSecret: "owner-secret" },
      u.id,
      19001,
    );
    expect(oauth.googleClientId).toBe("");
    expect(oauth.googleClientSecret).toBe("");
    // Only the fixed Chromium flag reaches a member container, never the owner's extra env.
    expect(
      memberConfig({ ...h.ctx.cfg, sandbox: { ...h.ctx.cfg.sandbox, extraEnv: ["OWNER_ONLY=1"] } }, u.id, 19001).sandbox
        .extraEnv,
    ).toEqual(["BROWSER_NO_SANDBOX=--no-sandbox"]);
    expect(a.memberModel).toBe("gpt-6.2-sol");
    // Every browser, the owner's included, is released when idle unless switched off.
    expect(h.ctx.cfg.browser.releaseWhenIdle).toBe(true);
    expect(a.browser.releaseWhenIdle).toBe(true);
    expect(
      memberConfig({ ...h.ctx.cfg, browser: { ...h.ctx.cfg.browser, memberReleaseWhenIdle: false } }, u.id, 19001)
        .browser.releaseWhenIdle,
    ).toBe(false);
    // Only the administrator's assignment picks another model, and only from the member list.
    expect(() => memberConfig(h.ctx.cfg, u.id, 19001, "claude-opus-5-5")).toThrow("Unsupported member model");
    // A GPT member's models (its own, and Terra for scheduled runs) are what its gateway provider serves; a Claude member's runs on Claude Code.
    const g = memberConfig(h.ctx.cfg, u.id, 19001, "gpt-6.2-sol");
    expect(g.bridge.models).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(g.agent.defaultModel).toBe("gpt-6.2-sol");
    expect(memberConfig(h.ctx.cfg, u.id, 19001, "claude-sonnet-5-5").bridge.models).toEqual([]);
    h.ctx.db.prepare("INSERT INTO meta(key,value) VALUES(?,?)").run(`member_model:${u.id}`, "claude-sonnet-5-5");
    let calls = 0;
    const registry = new UserRuntimes(h.ctx, async (opts) => {
      calls++;
      expect(opts?.identity?.id).toBe(u.id);
      expect(opts?.config?.memberModel).toBe("claude-sonnet-5-5");
      expect(opts?.config?.agent.defaultModel).toBe("claude-sonnet-5-5");
      return { ctx: h.ctx, db: h.ctx.db, shutdown: async () => {} };
    });
    await Promise.all([registry.resolve(u.id), registry.resolve(u.id)]);
    expect(calls).toBe(1);
    expect(await registry.resolve("owner_1")).toBe(h.ctx);
    await expect(registry.resolve("user_unknown")).rejects.toThrow("Unknown account");
    await registry.shutdown();
    // An assignment no longer offered (DeepSeek, removed) runs on the default instead of failing.
    h.ctx.db.prepare("UPDATE meta SET value=? WHERE key=?").run("deepseek-v4.1-flash", `member_model:${u.id}`);
    let fallback: string | undefined;
    const legacy = new UserRuntimes(h.ctx, async (opts) => {
      fallback = opts?.config?.memberModel;
      return { ctx: h.ctx, db: h.ctx.db, shutdown: async () => {} };
    });
    await legacy.resolve(u.id);
    expect(fallback).toBe("gpt-6.2-sol");
    await legacy.shutdown();
  } finally {
    await h.shutdown();
  }
});

it("creates a runtime without starting a container found stopped; a running or missing one is brought up as before", async () => {
  const h = await startHarness();
  try {
    Object.assign(h.ctx.container, { protectMemberPorts: async () => {} });
    const make = (state: { exists: boolean; running: boolean }, releaseWhenIdle = true) => {
      const calls: string[] = [];
      const ctx = {
        cfg: {
          ...h.ctx.cfg,
          browser: { ...h.ctx.cfg.browser, enabled: false },
          sandbox: { ...h.ctx.cfg.sandbox, autostart: true, releaseWhenIdle },
        },
        log: h.ctx.log,
        db: h.ctx.db,
        sandboxSetupError: null,
        sandboxSurfaces: null,
        container: {
          node: { check: async () => ({ ok: true }) },
          inspect: async () => state,
          isReady: async () => state.running,
          ensureRunning: async () => {
            calls.push("ensureRunning");
            state.exists = state.running = true;
            return { image: "img", healthy: true };
          },
          alignBrowserIdentity: async () => false,
          patchNoVnc: async () => false,
          surfaces: async () => ({}),
        },
        agent: {
          init: async (o?: { cold?: boolean }) => {
            calls.push(o?.cold ? "agent.init cold" : "agent.init");
          },
          setSandboxGate: () => {
            calls.push("gate");
          },
          ensureSession: async () => {
            calls.push("session");
          },
          status: async () => ({ activeTurns: [], queuedTurns: 0 }),
          listPendingRequests: () => [],
        },
        tasks: {
          init: () => {
            calls.push("tasks.init");
          },
          setSandboxWake: () => {},
          setQuota: () => {},
          setLastOpened: () => {},
        },
        codex: { ready: true },
        documents: { ensureProvisioned: async () => {} },
      } as unknown as AppContext;
      return { ctx, calls };
    };
    let n = 0;
    const create = async (state: { exists: boolean; running: boolean }, releaseWhenIdle = true) => {
      const u = await createMember(h.ctx.db, `lazy-user-${++n}`, "member-secret-123");
      const made = make(state, releaseWhenIdle);
      const registry = new UserRuntimes(h.ctx, async () => ({ ctx: made.ctx, db: h.ctx.db, shutdown: async () => {} }));
      await registry.resolve(u.id);
      return { ...made, registry };
    };
    // Stopped: nothing starts it or asks anything of it, and the gate is in place before queued work resumes.
    const asleep = await create({ exists: true, running: false });
    expect(asleep.calls).toEqual(["gate", "agent.init cold", "tasks.init"]);
    expect(asleep.ctx.idle?.state).toBe("parked");
    // The first use brings up the container and the session, once.
    await Promise.all([asleep.ctx.idle!.wake(), asleep.ctx.idle!.wake()]);
    expect(asleep.calls.slice(3)).toEqual(["ensureRunning", "session"]);
    expect(asleep.ctx.idle?.state).toBe("running");
    await asleep.registry.shutdown();
    // Running (someone may be using it) and missing (a new account) are brought up at creation.
    for (const state of [
      { exists: true, running: true },
      { exists: false, running: false },
    ]) {
      const up = await create(state);
      expect(up.calls).toEqual(["ensureRunning", "agent.init", "tasks.init", "session", "gate"]);
      expect(up.ctx.idle?.state).toBe("running");
      await up.registry.shutdown();
    }
    // With idle stopping switched off nothing would wake it later, so it starts now.
    const resident = await create({ exists: true, running: false }, false);
    expect(resident.calls).toEqual(["ensureRunning", "agent.init", "tasks.init", "session"]);
    expect(resident.ctx.idle).toBeUndefined();
    await resident.registry.shutdown();
  } finally {
    await h.shutdown();
  }
});

it("gives the owner a /u/owner workspace too, and keeps root links working", async () => {
  const root = await startHarness();
  try {
    root.ctx.runtimeForUser = async (id) => {
      if (id === "owner_1") return root.ctx;
      throw Error("unknown");
    };
    const owner = await login(root);
    const headers = { cookie: owner.cookie, "x-csrf-token": owner.csrf, "content-type": "application/json" };
    const link = new URL(
      (
        (await (
          await root.request("/api/workspace/ticket", {
            method: "POST",
            headers,
            body: JSON.stringify({ next: "/terminal" }),
          })
        ).json()) as { url: string }
      ).url,
    );
    expect(link.pathname).toBe("/u/owner/_bootstrap");
    expect(link.searchParams.get("next")).toBe("/u/owner/terminal");
    const boot = await root.request(link.pathname + link.search, { host: "workspace" });
    expect(boot.headers.get("location")).toBe("/u/owner/terminal");
    const cookies = boot.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .join("; ");
    expect(
      (await root.request("/u/owner/set-cookie?p=1", { host: "workspace", headers: { cookie: cookies } })).status,
    ).toBe(200);
    expect((await root.request("/set-cookie?p=2", { host: "workspace", headers: { cookie: cookies } })).status).toBe(
      200,
    );
    expect(root.sandbox.requests.filter((r) => r.url.startsWith("/set-cookie")).map((r) => r.url)).toEqual([
      "/set-cookie?p=1",
      "/set-cookie?p=2",
    ]);
  } finally {
    await root.shutdown();
  }
});

it("gives each member its own daily-feed minutes after the owner, kept across restarts", async () => {
  const h = await startHarness();
  try {
    const a = await createMember(h.ctx.db, "feed-slot-a", "member-secret-123"),
      b = await createMember(h.ctx.db, "feed-slot-b", "member-secret-123");
    const seen: Record<string, string | undefined> = {};
    const make = () =>
      new UserRuntimes(h.ctx, async (opts) => {
        seen[opts!.identity!.id] = opts?.config?.agent.dailyFeedAt;
        return { ctx: h.ctx, db: h.ctx.db, shutdown: async () => {} };
      });
    let registry = make();
    await registry.resolve(a.id);
    await registry.resolve(b.id);
    await registry.shutdown();
    expect([seen[a.id], seen[b.id]]).toEqual(["08:04", "08:08"]);
    // A restart (or the order accounts are first used in) does not move anyone's feed.
    registry = make();
    await registry.resolve(b.id);
    await registry.resolve(a.id);
    await registry.shutdown();
    expect([seen[a.id], seen[b.id]]).toEqual(["08:04", "08:08"]);
    expect(h.ctx.cfg.agent.dailyFeedAt).toBeUndefined();
  } finally {
    await h.shutdown();
  }
});
