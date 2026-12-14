import { it, expect } from "vitest";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { startHarness } from "../helpers/harness.js";
import { MemberModelGateway, rateLimitWait } from "../../src/control/memberModelGateway.js";
import { memberConfig } from "../../src/control/tenants.js";
it("refuses forged, cross-member and response-lookup requests before anything is forwarded", async () => {
  const h = await startHarness();
  const cfg = { ...h.ctx.cfg, memberModelPort: 0 };
  const gateway = new MemberModelGateway(cfg, h.ctx.log);
  await gateway.start();
  try {
    const a = memberConfig(cfg, "user_alpha", 19082),
      b = memberConfig(cfg, "user_beta", 19083);
    gateway.provision(a);
    gateway.provision(b);
    const token = fs.readFileSync(path.join(a.dataDir, "model-token"), "utf8");
    // A member's sandbox holds only its own gateway token.
    expect(fs.readFileSync(a.bridge.secretsFile, "utf8")).toBe(`PA_MEMBER_MODEL_TOKEN=${token}\n`);
    const url = `http://127.0.0.1:${gateway.port}/u/user_alpha/v1/responses`;
    const post = (data: any, credential = token, target = url) =>
      fetch(target, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify(data),
      });
    expect((await post({}, "é".repeat(64))).status).toBe(403);
    expect((await post({}, token, url.replace("user_alpha", "user_beta"))).status).toBe(403);
    expect((await fetch(url + "/another-response", { headers: { authorization: `Bearer ${token}` } })).status).toBe(
      403,
    );
  } finally {
    gateway.close();
    await h.shutdown();
  }
});
it("forwards only a Claude-assigned member to the Messages API on its model, adding the owner credential on the host", async () => {
  const h = await startHarness();
  const seen: any[] = [];
  const backend = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(data) });
    res.setHeader("content-type", "text/event-stream");
    res.end("event: message_stop\ndata: {}\n\n");
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const owner = path.join(h.dataDir, "claude-code.env");
  fs.writeFileSync(owner, "CLAUDE_CODE_OAUTH_TOKEN=owner-oauth-secret\n", { mode: 0o600 });
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const cfg = {
    ...h.ctx.cfg,
    memberModelPort: 0,
    claudeCode: {
      ...h.ctx.cfg.claudeCode,
      enabled: "auto",
      secretsFile: owner,
      apiBaseUrl: `http://127.0.0.1:${(backend.address() as any).port}`,
    },
  };
  const gateway = new MemberModelGateway(cfg, h.ctx.log);
  await gateway.start();
  try {
    const a = memberConfig(cfg, "user_alpha", 19082, "claude-sonnet-5-5"),
      b = memberConfig(cfg, "user_beta", 19083);
    gateway.provision(a);
    gateway.provision(b);
    const token = fs.readFileSync(path.join(a.dataDir, "model-token"), "utf8"),
      other = fs.readFileSync(path.join(b.dataDir, "model-token"), "utf8");
    // The member sandbox gets its own token and the gateway address, never the owner's credential.
    expect(a.claudeCode.gatewayUrl).toBe(`http://host.docker.internal:${cfg.memberModelPort}/u/user_alpha/anthropic`);
    expect(fs.readFileSync(a.claudeCode.secretsFile, "utf8")).toBe(`ANTHROPIC_AUTH_TOKEN=${token}\n`);
    expect(b.claudeCode.gatewayUrl).toBeUndefined();
    const url = `http://127.0.0.1:${gateway.port}/u/user_alpha/anthropic/v1/messages?beta=true`;
    const post = (
      credential: string,
      target = url,
      data: any = { model: "claude-fable-5-1", max_tokens: 8, messages: [] },
    ) =>
      fetch(target, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credential}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "claude-code-20250219",
        },
        body: JSON.stringify(data),
      });
    expect((await post(other)).status).toBe(403);
    // A member on GPT has no Claude route even with its own valid token.
    expect((await post(other, url.replace("user_alpha", "user_beta"))).status).toBe(403);
    expect((await post(token, url.replace("/v1/messages", "/v1/messages/batches"))).status).toBe(403);
    expect((await post(token, url.replace("/anthropic/v1/messages?beta=true", "/anthropic/v1/models"))).status).toBe(
      403,
    );
    expect(seen).toHaveLength(0);
    const r = await post(token);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("message_stop");
    const count = await post(token, url.replace("/v1/messages", "/v1/messages/count_tokens"));
    expect(count.status).toBe(200);
    expect(seen.map((s) => s.url)).toEqual(["/v1/messages?beta=true", "/v1/messages/count_tokens?beta=true"]);
    for (const s of seen) {
      expect(s.body.model).toBe("claude-sonnet-5-5");
      expect(s.headers.authorization).toBe("Bearer owner-oauth-secret");
      expect(s.headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
    }
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
    gateway.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await h.shutdown();
  }
});
it("sends only a GPT-assigned member to ChatGPT on its model, adding the control plane login on the host", async () => {
  const h = await startHarness();
  const seen: any[] = [];
  const backend = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    seen.push({ url: req.url, headers: req.headers, body });
    if (body.input === "expired") {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("content-type", "text/event-stream");
    res.end('data: {"type":"response.completed"}\n\n');
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const port = (backend.address() as any).port;
  let loggedIn = true,
    invalidated = 0;
  const hostTokens = {
    getTokens: async () => {
      if (!loggedIn) throw new Error("本部署未启用宿主 Codex 登录（PA_HOST_CODEX=off）");
      return {
        accessToken: "owner-chatgpt-access",
        chatgptAccountId: "acct_owner",
        planType: "pro",
        expiresAt: Date.now() + 3600_000,
      };
    },
    invalidate: () => {
      invalidated++;
    },
  };
  const cfg = {
    ...h.ctx.cfg,
    memberModelPort: 0,
    hostCodex: { ...h.ctx.cfg.hostCodex, chatgptUrl: `http://127.0.0.1:${port}/backend-api/codex/` },
  };
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, undefined, hostTokens);
  await gateway.start();
  try {
    const a = memberConfig(cfg, "user_alpha", 19082, "gpt-6.2-sol"),
      b = memberConfig(cfg, "user_beta", 19083),
      c = memberConfig(cfg, "user_gamma", 19084, "claude-sonnet-5-5");
    gateway.provision(a);
    gateway.provision(b);
    gateway.provision(c);
    const token = (m: typeof a) => fs.readFileSync(path.join(m.dataDir, "model-token"), "utf8");
    // The member sandbox only ever gets its own gateway token and address.
    expect(a.bridge.models).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
    expect(a.bridge.baseUrl).toBe(`http://host.docker.internal:${cfg.memberModelPort}/u/user_alpha/v1`);
    expect(a.claudeCode.gatewayUrl).toBeUndefined();
    for (const name of fs.readdirSync(a.dataDir))
      expect(fs.readFileSync(path.join(a.dataDir, name), "utf8")).not.toContain("owner-chatgpt-access");
    const url = (id: string) => `http://127.0.0.1:${gateway.port}/u/${id}/v1/responses`;
    const post = (id: string, credential: string, data: any, extra: Record<string, string> = {}) =>
      fetch(url(id), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", ...extra },
        body: JSON.stringify(data),
      });
    expect((await post("user_alpha", token(b), {})).status).toBe(403);
    expect((await post("user_alpha", token(a), { previous_response_id: "owner-response" })).status).toBe(400);
    expect(
      (
        await fetch(`http://127.0.0.1:${gateway.port}/u/user_alpha/anthropic/v1/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${token(a)}` },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(seen).toHaveLength(0);
    const r = await post(
      "user_alpha",
      token(a),
      {
        model: "gpt-6-astra",
        reasoning: { effort: "max", context: "all_turns" },
        store: true,
        service_tier: "priority",
        input: "hi",
        stream: true,
      },
      {
        originator: "personal-agent",
        "session-id": "s1",
        "x-codex-turn-metadata": '{"turn_id":"t1"}',
        "x-openai-internal-codex-responses-lite": "true",
        "x-openai-account-routing-override": "other-workspace",
        cookie: "x=1",
      },
    );
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("response.completed");
    expect(seen[0].url).toBe("/backend-api/codex/responses");
    expect(seen[0].body).toEqual({
      model: "gpt-6.2-sol",
      reasoning: { effort: "high", context: "all_turns" },
      store: false,
      input: "hi",
      stream: true,
    });
    expect(seen[0].headers).toMatchObject({
      authorization: "Bearer owner-chatgpt-access",
      "chatgpt-account-id": "acct_owner",
      originator: "personal-agent",
      "session-id": "s1",
      "x-codex-turn-metadata": '{"turn_id":"t1"}',
      "x-openai-internal-codex-responses-lite": "true",
    });
    expect(seen[0].headers["x-openai-account-routing-override"]).toBeUndefined();
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(JSON.stringify(seen[0].headers)).not.toContain(token(a));
    // A scheduled run asks for Terra and keeps it; any other model runs as the assigned one.
    await (await post("user_alpha", token(a), { model: "gpt-6.1-terra", input: "hi", stream: true })).text();
    expect(seen.at(-1).body.model).toBe("gpt-6.1-terra");
    // The member's dispatcher may ask for less than high (low/medium); anything above stays high.
    await post("user_alpha", token(a), { reasoning: { effort: "low" }, input: "route" });
    expect(seen.at(-1).body.reasoning).toEqual({ effort: "low" });
    await post("user_alpha", token(a), { reasoning: { effort: "xhigh" }, input: "route" });
    expect(seen.at(-1).body.reasoning).toEqual({ effort: "high" });
    // Images tools returned in earlier turns are dropped (the whole history is resent every time);
    // the current turn's and the user's own images stay.
    const img = (n: number) => ({
      type: "input_image",
      image_url: `data:image/png;base64,${"A".repeat(n)}`,
      detail: "high",
    });
    const upload = { type: "message", role: "user", content: [{ type: "input_text", text: "like this" }, img(8)] };
    const earlier = {
      type: "custom_tool_call_output",
      call_id: "c1",
      output: [{ type: "input_text", text: "Script completed" }, img(40 * 1024 * 1024)],
    };
    const earlierFn = { type: "function_call_output", call_id: "c2", output: [img(8)] };
    const current = { type: "custom_tool_call_output", call_id: "c3", output: [img(8)] };
    expect(
      (
        await post("user_alpha", token(a), {
          input: [
            upload,
            earlier,
            earlierFn,
            { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
            current,
          ],
        })
      ).status,
    ).toBe(200);
    const sent = seen.at(-1).body.input;
    expect(sent[0]).toEqual(upload);
    expect(sent[1].output[0]).toEqual({ type: "input_text", text: "Script completed" });
    for (const item of [sent[1], sent[2]])
      expect(item.output.at(-1)).toMatchObject({
        type: "input_text",
        text: expect.stringContaining("earlier turn was removed"),
      });
    expect(sent[4]).toEqual(current);
    // A rejected token is dropped so the next request fetches a fresh one.
    expect((await post("user_alpha", token(a), { input: "expired" })).status).toBe(401);
    expect(invalidated).toBe(1);
    // A Claude member has no Responses route even with its own valid token.
    let count = seen.length;
    expect((await post(c.runtimeUserId!, token(c), { model: "gpt-6.2-sol", input: "hi" })).status).toBe(403);
    expect(seen).toHaveLength(count);
    // Without the control plane's ChatGPT login a GPT member fails closed; there is nothing to fall back to.
    loggedIn = false;
    count = seen.length;
    expect((await post("user_alpha", token(a), { input: "hi" })).status).toBe(502);
    expect(seen).toHaveLength(count);
  } finally {
    gateway.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await h.shutdown();
  }
});

it("waits out a brief ChatGPT rate limit before answering, but hands a usage cap or a long wait straight back with its Retry-After", async () => {
  const h = await startHarness();
  let calls = 0;
  let plan: Array<{ status: number; headers?: Record<string, string>; body?: string }> = [];
  const backend = http.createServer(async (req, res) => {
    for await (const _ of req) {
      /* drain */
    }
    calls++;
    const next = plan.shift() ?? { status: 200 };
    if (next.status === 200) {
      res.setHeader("content-type", "text/event-stream");
      res.end('data: {"type":"response.completed"}\n\n');
      return;
    }
    res
      .writeHead(next.status, { "content-type": "application/json", ...next.headers })
      .end(next.body ?? '{"error":{"message":"Too Many Requests"}}');
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const hostTokens = {
    getTokens: async () => ({
      accessToken: "owner-chatgpt-access",
      chatgptAccountId: "acct_owner",
      planType: "pro",
      expiresAt: Date.now() + 3600_000,
    }),
    invalidate: () => {},
  };
  const cfg = {
    ...h.ctx.cfg,
    memberModelPort: 0,
    hostCodex: {
      ...h.ctx.cfg.hostCodex,
      chatgptUrl: `http://127.0.0.1:${(backend.address() as any).port}/backend-api/codex/`,
    },
  };
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, undefined, hostTokens);
  await gateway.start();
  try {
    const a = memberConfig(cfg, "user_alpha", 19082, "gpt-6.2-sol");
    gateway.provision(a);
    const token = fs.readFileSync(path.join(a.dataDir, "model-token"), "utf8");
    const post = () =>
      fetch(`http://127.0.0.1:${gateway.port}/u/user_alpha/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ input: "旧的肉泥放到第二顿", stream: true }),
      });
    // Two 429s a moment apart, then an answer: the member's executor only ever sees the answer.
    plan = [
      { status: 429, headers: { "retry-after": "0" } },
      { status: 429, headers: { "retry-after-ms": "10" } },
    ];
    calls = 0;
    const ok = await post();
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("response.completed");
    expect(calls).toBe(3);
    // A usage cap is not waited out: it goes back at once, as it came.
    plan = [
      {
        status: 429,
        headers: { "retry-after": "7200" },
        body: '{"error":{"type":"usage_limit_reached","resets_in_seconds":7200}}',
      },
    ];
    calls = 0;
    const cap = await post();
    expect(cap.status).toBe(429);
    expect(cap.headers.get("retry-after")).toBe("7200");
    expect(await cap.text()).toContain("usage_limit_reached");
    expect(calls).toBe(1);
    // Nor is a pause longer than the gateway waits: the executor gets the Retry-After to go by.
    plan = [{ status: 429, headers: { "retry-after": "120" } }];
    calls = 0;
    const later = await post();
    expect(later.status).toBe(429);
    expect(later.headers.get("retry-after")).toBe("120");
    expect(calls).toBe(1);
    // Other errors pass through unchanged (and are logged with their reason).
    plan = [{ status: 500, body: '{"error":{"message":"backend broke"}}' }];
    calls = 0;
    const broke = await post();
    expect(broke.status).toBe(500);
    expect(await broke.text()).toContain("backend broke");
    expect(calls).toBe(1);
  } finally {
    gateway.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await h.shutdown();
  }
});

it("decides how long to wait after a 429 from its Retry-After, backing off without one, within a minute in all", () => {
  const H = (h: Record<string, string> = {}) => new Headers(h);
  const now = Date.parse("2026-10-26T07:07:05Z");
  expect(rateLimitWait(H({ "retry-after": "3" }), "", 0, 0, now)).toBe(3000);
  expect(rateLimitWait(H({ "retry-after-ms": "250", "retry-after": "3" }), "", 0, 0, now)).toBe(250);
  expect(rateLimitWait(H({ "retry-after": new Date(now + 5000).toUTCString() }), "", 0, 0, now)).toBe(5000);
  expect([0, 1, 2, 3, 4].map((n) => rateLimitWait(H(), "", n, 0, now))).toEqual([1000, 2000, 4000, 8000, 16000]);
  expect(rateLimitWait(H(), "", 5, 0, now)).toBe(30000);
  expect(rateLimitWait(H({ "retry-after": "45" }), "", 0, 0, now)).toBeNull();
  expect(rateLimitWait(H({ "retry-after": "20" }), "", 0, 45000, now)).toBeNull();
  expect(rateLimitWait(H(), '{"error":{"code":"insufficient_quota"}}', 0, 0, now)).toBeNull();
  expect(rateLimitWait(H({ "retry-after": "1" }), '{"error":{"type":"usage_limit_reached"}}', 0, 0, now)).toBeNull();
});
it("holds a request that comes before its account is loaded until it is, rather than refusing it", async () => {
  const h = await startHarness();
  const backend = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.setHeader("content-type", "text/event-stream");
    res.end('data: {"type":"response.completed"}\n\n');
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const hostTokens = {
    getTokens: async () => ({
      accessToken: "owner-chatgpt-access",
      chatgptAccountId: "acct_owner",
      planType: "pro",
      expiresAt: Date.now() + 3600_000,
    }),
    invalidate: () => {},
  };
  const cfg = {
    ...h.ctx.cfg,
    memberModelPort: 0,
    hostCodex: {
      ...h.ctx.cfg.hostCodex,
      chatgptUrl: `http://127.0.0.1:${(backend.address() as any).port}/backend-api/codex/`,
    },
  };
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, undefined, hostTokens);
  let loaded!: () => void;
  await gateway.start(
    new Promise<void>((resolve) => {
      loaded = resolve;
    }),
  );
  try {
    // The account's token is on disk from before the restart; its runtime is still loading.
    const a = memberConfig(cfg, "user_alpha", 19082, "gpt-6.2-sol");
    fs.mkdirSync(a.dataDir, { recursive: true });
    fs.writeFileSync(path.join(a.dataDir, "model-token"), "a".repeat(64));
    const arrived = new Promise((resolve) => (gateway as any).server.once("request", resolve));
    const answer = fetch(`http://127.0.0.1:${gateway.port}/u/user_alpha/v1/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${"a".repeat(64)}`, "content-type": "application/json" },
      body: JSON.stringify({ input: "hi", stream: true }),
    });
    await arrived;
    gateway.provision(a);
    loaded();
    const r = await answer;
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("response.completed");
  } finally {
    gateway.close();
    backend.close();
    await h.shutdown();
  }
});
it("turns a member away once the day's tokens are used up, in a way neither client asks again after", async () => {
  const h = await startHarness();
  let asked = 0;
  const backend = http.createServer(async (req, res) => {
    for await (const _ of req);
    asked++;
    res.setHeader("content-type", "text/event-stream");
    res.end('data: {"type":"response.completed"}\n\n');
  });
  await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const port = (backend.address() as any).port;
  const hostTokens = {
    getTokens: async () => ({
      accessToken: "owner-chatgpt-access",
      chatgptAccountId: "acct_owner",
      planType: "pro",
      expiresAt: Date.now() + 3600_000,
    }),
    invalidate: () => undefined,
  };
  const cfg = {
    ...h.ctx.cfg,
    memberModelPort: 0,
    hostCodex: { ...h.ctx.cfg.hostCodex, chatgptUrl: `http://127.0.0.1:${port}/backend-api/codex/` },
    claudeCode: { ...h.ctx.cfg.claudeCode, apiBaseUrl: `http://127.0.0.1:${port}` },
  };
  const gateway = new MemberModelGateway(cfg, h.ctx.log, undefined, undefined, undefined, undefined, hostTokens);
  const resetsAt = Date.now() + 5 * 3600_000;
  let used = 99_999_999;
  gateway.quota = async () => ({ limit: 100_000_000, used, resetsAt, exceeded: used >= 100_000_000 });
  await gateway.start();
  try {
    const a = memberConfig(cfg, "user_alpha", 19082, "gpt-6.2-sol");
    gateway.provision(a);
    const token = fs.readFileSync(path.join(a.dataDir, "model-token"), "utf8");
    const post = () =>
      fetch(`http://127.0.0.1:${gateway.port}/u/user_alpha/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ input: "hi", stream: true }),
      });
    expect((await post()).status).toBe(200);
    expect(asked).toBe(1);
    used = 100_000_000;
    const refused = await post();
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatchObject({
      type: "usage_limit_reached",
      resets_at: Math.floor(resetsAt / 1000),
    });
    expect(asked).toBe(1);
  } finally {
    gateway.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    await h.shutdown();
  }
});
