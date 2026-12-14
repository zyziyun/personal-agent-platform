import { it, expect } from "vitest";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { startHarness, login, type TestHarness } from "../helpers/harness.js";
import { ShareStore, pageReturn, parseJsonAnswer } from "../../src/control/share/share.js";
import { SharepageData, type Visitor } from "../../src/control/share/sharepages.js";
import { createMember } from "../../src/control/auth/owner.js";
import type { AiRequest } from "../../src/control/share/sharepageAi.js";
import { DecisionGateway } from "../../src/control/decision.js";
import type { Jev, JevQuestion } from "../../src/control/jev.js";
import { SHAREPAGE_SDK_JS } from "../../src/control/sandbox/sharepageSdk.js";
import vm from "node:vm";

const b64 = (text: string) => Buffer.from(text).toString("base64");

async function setup() {
  const h = await startHarness();
  const db = h.ctx.db;
  const lookup = (sql: string, v: string) => (db.prepare(sql).get(v) as { v: string } | undefined)?.v ?? null;
  const asked: Array<AiRequest & { userId: string }> = [];
  const store = new ShareStore({
    cfg: h.ctx.cfg,
    port: 0,
    usernameOf: (id) => lookup("SELECT username AS v FROM owners WHERE id=?", id),
    userIdOf: (name) => lookup("SELECT id AS v FROM owners WHERE username=?", name),
    data: new SharepageData(path.join(h.dataDir, "sharepages")),
    ai: {
      answer: async (userId, req) => {
        asked.push({ userId, ...req });
        return { text: '```json\n{"score": 4, "feedback": "ok"}\n```', model: "test-model" };
      },
    },
  });
  h.ctx.share = store;
  store.publish("owner_1", "toefl", {
    title: "每日托福",
    files: [
      { path: "index.html", data: b64("<p>hi</p>") },
      { path: "prompts/grade.md", data: b64("Grade the answer from 0 to 5.") },
    ],
  });
  return { h, store, data: store.data!, asked };
}

const ws = (h: TestHarness, p: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
  h.request(`/u/owner/share/toefl/${p}`, {
    host: "workspace",
    method: init.method,
    headers: {
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

it("signs a visitor in through the console, once per page, and back with a token only that page receives", async () => {
  const { h, store, data } = await setup();
  try {
    const host = h.ctx.cfg.workspaceHost;
    // The page starts it on its own origin, which hands over to the console's.
    const start = await ws(h, ".auth/sign-in?silent=1&return=lesson.html%3Fd%3D1");
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toBe(
      `https://${h.ctx.cfg.primaryHost}/api/sharepage-sso/authorize?owner=owner&page=toefl&return=lesson.html%3Fd%3D1&silent=1`,
    );

    // Not signed in to the console: a silent check only answers; otherwise the sign-in page.
    const silent = await h.request(
      "/api/sharepage-sso/authorize?owner=owner&page=toefl&return=lesson.html%3Fd%3D1&silent=1",
    );
    expect(silent.status).toBe(303);
    expect(silent.headers.get("location")).toBe(`https://${host}/u/owner/share/toefl/lesson.html?d=1#cpv=none`);
    const asking = await h.request("/api/sharepage-sso/authorize?owner=owner&page=toefl&return=");
    expect(asking.headers.get("location")).toBe("/sharepage-sso?owner=owner&page=toefl&return=");
    expect((await h.request("/api/sharepage-sso/authorize?owner=owner&page=nope")).status).toBe(404);
    const anonymous = await h.request("/api/sharepage-sso/page?owner=owner&page=toefl&return=");
    expect(await anonymous.json()).toMatchObject({
      title: "每日托福",
      owner: "owner",
      account: null,
      cancelUrl: `https://${host}/u/owner/share/toefl/#cpv=denied`,
    });

    // Signed in to the console, allowed once.
    const { cookie, csrf } = await login(h);
    const info = (await (
      await h.request("/api/sharepage-sso/page?owner=owner&page=toefl", { headers: { cookie } })
    ).json()) as { account: Visitor };
    // The page will know the account by its public id and a name made from it (no nickname yet): no username, email or account id.
    const publicId = (
      h.ctx.db.prepare("SELECT public_id FROM owners WHERE id='owner_1'").get() as { public_id: string }
    ).public_id;
    expect(publicId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(info.account).toEqual({ id: publicId, name: `Sharepage user ${publicId.slice(0, 4).toUpperCase()}` });
    expect(
      (
        await h.request("/api/sharepage-sso/authorize?owner=owner&page=toefl&silent=1", { headers: { cookie } })
      ).headers.get("location"),
    ).toMatch(/#cpv=none$/);
    const grant = {
      method: "POST",
      headers: { cookie, "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ owner: "owner", page: "toefl", return: "../../x" }),
    };
    expect(
      (
        await h.request("/api/sharepage-sso/grant", {
          ...grant,
          headers: { ...grant.headers, "x-csrf-token": "wrong" },
        })
      ).status,
    ).toBe(403);
    const granted = (await (await h.request("/api/sharepage-sso/grant", grant)).json()) as { url: string };
    // Anything but a path inside the page goes back to the page itself.
    expect(granted.url).toMatch(new RegExp(`^https://${host.replace(/\./g, "\\.")}/u/owner/share/toefl/#cpv=cpv1\\.`));
    const token = decodeURIComponent(granted.url.split("#cpv=")[1]!);
    // From now on a silent check signs the person in.
    const again = await h.request("/api/sharepage-sso/authorize?owner=owner&page=toefl&silent=1&return=a.html", {
      headers: { cookie },
    });
    expect(again.headers.get("location")).toMatch(/\/u\/owner\/share\/toefl\/a\.html#cpv=cpv1\./);

    expect(await (await ws(h, ".auth", { token })).json()).toEqual({ user: info.account });
    // Nor does the token, whose middle the page can read.
    const claim = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    expect(claim).toMatchObject({ v: publicId, n: info.account.name });
    expect(JSON.stringify(claim)).not.toMatch(/owner_1"|"owner"|@/);
    // A nickname is what pages see from the next sign-in on.
    h.ctx.db.prepare("INSERT INTO profiles (owner_id, nickname, updated_at) VALUES ('owner_1', '小站', 0)").run();
    const renamed = (await (
      await h.request("/api/sharepage-sso/authorize?owner=owner&page=toefl&silent=1", { headers: { cookie } })
    ).headers.get("location"))!;
    expect(await (await ws(h, ".auth", { token: decodeURIComponent(renamed.split("#cpv=")[1]!) })).json()).toEqual({
      user: { id: publicId, name: "小站" },
    });
    // A visitor token is no owner link, for this page or any other.
    expect(data.isOwnerToken(token, "owner_1", "toefl")).toBe(false);
    expect(data.visitorOf(token, "owner_1", "other")).toBeNull();
    expect(data.visitorOf(data.ownerToken("owner_1", "toefl"), "owner_1", "toefl")).toBeNull();
    expect(
      (await ws(h, ".data", { method: "POST", token, body: { name: "secrets", permission: "private" } })).status,
    ).toBe(403);

    // Signing out of the page ends it: the token stops working and the next silent check answers "none".
    expect((await ws(h, ".auth", { method: "DELETE", token })).status).toBe(204);
    expect((await ws(h, ".auth", { token })).status).toBe(401);
    data.createTable("owner_1", "toefl", "notes", "public");
    expect(await (await ws(h, ".data/notes", { token })).json()).toMatchObject({ error: "SIGN_IN_EXPIRED" });
    expect(
      (
        await h.request("/api/sharepage-sso/authorize?owner=owner&page=toefl&silent=1", { headers: { cookie } })
      ).headers.get("location"),
    ).toMatch(/#cpv=none$/);
    // Deleting the page forgets who signed in to it.
    store.remove("owner_1", "toefl");
    expect(data.visitors("owner_1", "toefl")).toEqual([]);
  } finally {
    await h.shutdown();
  }
});

it("signs the account's own sandbox browser in to its own pages without asking anyone to sign in", async () => {
  const { h, store, data } = await setup();
  const cfg = { ...h.ctx.cfg, runtimeUserId: "owner_1", dataDir: path.join(h.dataDir, "runtime-owner") };
  store.provision(cfg);
  const gateway = http.createServer((req, res) => void store.handleApi(req, res));
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const port = (gateway.address() as { port: number }).port;
  try {
    store.publish("owner_1", "diary", { title: "轻记", files: [{ path: "index.html", data: b64("<p>diary</p>") }] });
    const signIn = (page: string, token = cfg.share!.token) =>
      fetch(`http://127.0.0.1:${port}/share/owner_1/pages/${page}/sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ return: "food.html?x=1" }),
      });
    expect((await signIn("toefl", "0".repeat(64))).status).toBe(403);
    expect((await signIn("nope")).status).toBe(404);
    const { url } = (await (await signIn("toefl")).json()) as { url: string };
    const link = new URL(url);
    expect(link.origin).toBe(`https://${h.ctx.cfg.primaryHost}`);
    expect(link.pathname).toBe("/api/sharepage-sso/sandbox");

    // Opening the link lands on the page signed in and keeps a cookie that only the sign-in routes see.
    const opened = await h.request(`${link.pathname}${link.search}`);
    expect(opened.status).toBe(303);
    expect(opened.headers.get("location")).toMatch(/\/u\/owner\/share\/toefl\/food\.html\?x=1#cpv=cpv1\./);
    const setCookie = opened.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^pa_sandbox_sso=cpb1\./);
    expect(setCookie).toContain("Path=/api/sharepage-sso");
    expect(setCookie).toContain("HttpOnly");
    const cookie = setCookie.split(";")[0]!;
    const token = decodeURIComponent(opened.headers.get("location")!.split("#cpv=")[1]!);
    const publicId = (
      h.ctx.db.prepare("SELECT public_id FROM owners WHERE id='owner_1'").get() as { public_id: string }
    ).public_id;
    expect(await (await ws(h, ".auth", { token })).json()).toMatchObject({ user: { id: publicId } });

    // After that, the account's other pages sign in silently too, and after a reload.
    const silent = await h.request("/api/sharepage-sso/authorize?owner=owner&page=diary&silent=1", {
      headers: { cookie },
    });
    expect(silent.headers.get("location")).toMatch(/\/u\/owner\/share\/diary\/#cpv=cpv1\./);
    // The cookie is no console session, and a ticket is no cookie (nor the other way round).
    expect((await h.request("/api/tasks", { headers: { cookie } })).status).toBe(401);
    expect(data.sandboxAccount(link.searchParams.get("ticket")!, "cookie")).toBeNull();
    expect(data.sandboxAccount(decodeURIComponent(cookie.split("=")[1]!), "ticket")).toBeNull();
    expect(data.sandboxAccount(link.searchParams.get("ticket")!, "ticket", Date.now() + 3 * 60_000)).toBeNull();
    expect((await h.request("/api/sharepage-sso/sandbox?ticket=cpb1.x.y&page=toefl")).status).toBe(403);

    // Someone else's page the account never allowed still asks a real sign-in.
    const other = await createMember(h.ctx.db, "rui", "member-password-123");
    store.publish(other.id, "theirs", { title: "theirs", files: [{ path: "index.html", data: b64("<p>x</p>") }] });
    expect(
      (
        await h.request("/api/sharepage-sso/authorize?owner=rui&page=theirs&silent=1", { headers: { cookie } })
      ).headers.get("location"),
    ).toMatch(/#cpv=none$/);
    expect(
      (await h.request("/api/sharepage-sso/authorize?owner=rui&page=theirs", { headers: { cookie } })).headers.get(
        "location",
      ),
    ).toMatch(/^\/sharepage-sso\?/);
  } finally {
    gateway.close();
    await h.shutdown();
  }
});

it("keeps per-user records apart and lets signed-in visitors change only what they wrote", async () => {
  const { h, data } = await setup();
  try {
    const a: Visitor = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "a" };
    const b: Visitor = { id: "bbbbbbbb-0000-4000-8000-000000000002", name: "b" };
    data.grant("owner_1", "toefl", a, "user_a1");
    data.grant("owner_1", "toefl", b, "user_b2");
    const ta = data.visitorToken("owner_1", "toefl", a),
      tb = data.visitorToken("owner_1", "toefl", b);
    data.createTable("owner_1", "toefl", "answers", "per-user");
    data.createTable("owner_1", "toefl", "board", "signed-in");
    data.createTable("owner_1", "toefl", "lessons", "read-public");

    // Each has their own "state"; nobody sees anyone else's, and anonymous visitors are asked to sign in.
    expect((await ws(h, ".data/answers/state", { method: "PUT", token: ta, body: { value: { day: 1 } } })).status).toBe(
      200,
    );
    expect((await ws(h, ".data/answers/state", { method: "PUT", token: tb, body: { value: { day: 7 } } })).status).toBe(
      200,
    );
    expect(await (await ws(h, ".data/answers/state", { token: ta })).json()).toMatchObject({
      key: "state",
      value: { day: 1 },
      mine: true,
    });
    const listed = (await (await ws(h, ".data/answers", { token: tb })).json()) as {
      records: Array<{ key: string; value: unknown }>;
    };
    expect(listed.records.map((r) => [r.key, r.value])).toEqual([["state", { day: 7 }]]);
    expect(await (await ws(h, ".data/answers")).json()).toMatchObject({ error: "SIGN_IN_REQUIRED" });
    expect((await ws(h, ".data/answers/state")).status).toBe(401);
    // A visitor cannot reach another's record through its stored key either.
    expect((await ws(h, `.data/answers/${a.id}.state`, { token: tb })).status).toBe(404);
    // The owner sees everyone's, under each person's public id, and their nickname (never their account).
    const owned = data.list("owner_1", "toefl", "answers", { owner: true });
    expect(owned.records.map((r) => [r.key, r.by])).toEqual([
      [`${a.id}.state`, a],
      [`${b.id}.state`, b],
    ]);
    expect(JSON.stringify(owned)).not.toContain("user_a1");
    data.patch("owner_1", "toefl", "answers", `${a.id}.state`, { feedback: "good" }, { owner: true });
    expect(data.get("owner_1", "toefl", "answers", "state", { owner: false, visitor: a }).value).toEqual({
      day: 1,
      feedback: "good",
    });

    // A shared table for signed-in visitors: everyone reads, each changes only their own.
    const posted = (await (
      await ws(h, ".data/board", { method: "POST", token: ta, body: { value: { text: "hi" } } })
    ).json()) as { key: string };
    const seen = (await (await ws(h, ".data/board", { token: tb })).json()) as {
      records: Array<{ key: string; mine: boolean; by?: unknown }>;
    };
    expect(seen.records).toEqual([expect.objectContaining({ key: posted.key, mine: false })]);
    expect(seen.records[0]!.by).toBeUndefined();
    expect(
      await (
        await ws(h, `.data/board/${posted.key}`, { method: "PATCH", token: tb, body: { value: { text: "mine now" } } })
      ).json(),
    ).toMatchObject({ error: "NOT_YOURS" });
    expect((await ws(h, `.data/board/${posted.key}`, { method: "DELETE", token: tb })).status).toBe(403);
    expect(
      (await ws(h, `.data/board/${posted.key}`, { method: "PATCH", token: ta, body: { value: { text: "edited" } } }))
        .status,
    ).toBe(200);
    expect((await ws(h, ".data/board")).status).toBe(401);
    expect((await ws(h, `.data/board/${posted.key}`, { method: "DELETE", token: ta })).status).toBe(204);

    // Signing in changes nothing for the other kinds of table.
    expect((await ws(h, ".data/lessons/x", { method: "PUT", token: ta, body: { value: 1 } })).status).toBe(403);
    expect((await ws(h, ".data/lessons")).status).toBe(200);
  } finally {
    await h.shutdown();
  }
});

it("answers with the signed-in visitor's own AI, framed by the page's prompt", async () => {
  const { h, data, asked } = await setup();
  try {
    const a: Visitor = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "a" };
    data.grant("owner_1", "toefl", a, "user_a1");
    const token = data.visitorToken("owner_1", "toefl", a);
    expect(await (await ws(h, ".ai", { method: "POST", body: { input: "hi" } })).json()).toMatchObject({
      error: "SIGN_IN_REQUIRED",
    });
    expect((await ws(h, ".ai", { method: "OPTIONS" })).status).toBe(204);

    const res = await ws(h, ".ai", {
      method: "POST",
      token,
      body: { input: "Q: ... A: ...", prompt: "grade", json: true },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: expect.any(String), json: { score: 4, feedback: "ok" } });
    expect(asked[0]).toMatchObject({
      userId: "user_a1",
      effort: "low",
      messages: [{ role: "user", content: "Q: ... A: ..." }],
    });
    expect(asked[0]!.system).toContain("每日托福");
    expect(asked[0]!.system).toContain("Grade the answer from 0 to 5.");
    expect(asked[0]!.system).toContain("exactly one JSON object");

    expect(
      await (await ws(h, ".ai", { method: "POST", token, body: { input: "x", prompt: "missing" } })).json(),
    ).toMatchObject({ error: "PROMPT_NOT_FOUND" });
    expect(
      await (await ws(h, ".ai", { method: "POST", token, body: { input: "x", prompt: "../grade" } })).json(),
    ).toMatchObject({ error: "INVALID_PROMPT" });
    expect(
      await (
        await ws(h, ".ai", {
          method: "POST",
          token,
          body: {
            messages: [
              { role: "user", content: "a" },
              { role: "assistant", content: "b" },
            ],
          },
        })
      ).json(),
    ).toMatchObject({ error: "INVALID_MESSAGES" });
    expect(
      await (await ws(h, ".ai", { method: "POST", token, body: { input: "x", effort: "max" } })).json(),
    ).toMatchObject({ error: "INVALID_EFFORT" });
    expect((await ws(h, ".ai", { method: "POST", token, body: { input: "x".repeat(60_001) } })).status).toBe(413);

    // A photo goes inline with the text, as a page sends it from a canvas; nothing is fetched from a URL.
    const photo = `data:image/jpeg;base64,${"A".repeat(900_000)}`;
    const pic = await ws(h, ".ai", {
      method: "POST",
      token,
      body: {
        prompt: "grade",
        json: true,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "热量？" },
              { type: "image_url", image_url: { url: photo } },
            ],
          },
        ],
      },
    });
    expect(pic.status).toBe(200);
    expect(asked.at(-1)!.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "热量？" },
          { type: "image", mediaType: "image/jpeg", data: "A".repeat(900_000) },
        ],
      },
    ]);
    const bad = (content: unknown, role = "user") =>
      ws(h, ".ai", { method: "POST", token, body: { messages: [{ role, content }] } }).then(async (r) => [
        r.status,
        ((await r.json()) as { error: string }).error,
      ]);
    expect(await bad([{ type: "image_url", image_url: { url: "https://example.com/a.jpg" } }])).toEqual([
      400,
      "INVALID_IMAGE",
    ]);
    expect(await bad([{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,PHN2Zz4=" } }])).toEqual([
      400,
      "INVALID_IMAGE",
    ]);
    expect(
      await bad([{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(2_000_000)}` } }]),
    ).toEqual([413, "IMAGE_TOO_LARGE"]);
    expect(
      await bad(
        Array.from({ length: 5 }, () => ({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } })),
      ),
    ).toEqual([413, "TOO_MANY_IMAGES"]);
    expect(await bad([{ type: "text", text: "  " }])).toEqual([400, "INVALID_MESSAGES"]);
    expect(await bad([{ type: "audio", data: "x" }])).toEqual([400, "INVALID_MESSAGES"]);

    // Ten a minute per person and page (the photo above was the second).
    const statuses: number[] = [];
    for (let i = 0; i < 9; i++)
      statuses.push((await ws(h, ".ai", { method: "POST", token, body: { input: "again" } })).status);
    expect(statuses.filter((s) => s === 429).length).toBe(1);
  } finally {
    await h.shutdown();
  }
});

it("lets a signed-in visitor's page ask Jev to decide, on the deployment's key, recorded against the visitor", async () => {
  const { h, store, data } = await setup();
  const asked: Array<{ state: Record<string, unknown>; questions: Record<string, JevQuestion> }> = [];
  let fail: Error | null = null;
  const jev = {
    enabled: true,
    decide: async (state: Record<string, unknown>, questions: Record<string, JevQuestion>) => {
      asked.push({ state, questions });
      if (fail) throw fail;
      const ids = Object.keys(questions.decision!.criteria);
      return {
        answers: {
          decision: {
            choice: ids[1]!,
            confidence: 0.9,
            probabilities: Object.fromEntries(ids.map((id, i) => [id, i === 1 ? 0.9 : 0.1 / (ids.length - 1)])),
          },
        },
        usage: { tokens: 7 },
        latencyMs: 1,
      };
    },
  } as unknown as Jev;
  try {
    const a: Visitor = { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "a" };
    data.grant("owner_1", "toefl", a, "user_a1");
    const token = data.visitorToken("owner_1", "toefl", a);
    const move = {
      question: "Best move for black",
      options: { e5: "pawn e7-e5", c5: "pawn c7-c5" },
      context: "1. e4",
      rules: ["keep the king safe"],
    };
    const decide = (body: unknown, t: string | null = token) =>
      ws(h, ".decide", { method: "POST", token: t ?? undefined, body });

    // Before the deployment has Jev: signed-in visitors are told it is unavailable; anonymous ones still to sign in.
    expect((await ws(h, ".decide", { method: "OPTIONS" })).status).toBe(204);
    expect(await (await decide(move, null)).json()).toMatchObject({ error: "SIGN_IN_REQUIRED" });
    const unavailable = await decide(move);
    expect([unavailable.status, ((await unavailable.json()) as { error: string }).error]).toEqual([
      503,
      "AI_UNAVAILABLE",
    ]);
    store.decision = new DecisionGateway({ db: h.ctx.db, jev, log: h.ctx.log, port: 0 });
    expect((await ws(h, ".decide", { method: "GET", token })).status).toBe(405);
    expect((await ws(h, ".decide/x", { method: "POST", token, body: move })).status).toBe(404);
    expect(await (await decide(move, "cpv1.bad.token")).json()).toMatchObject({ error: "SIGN_IN_EXPIRED" });

    const res = await decide(move);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({
      choice: "c5",
      confident: true,
      confidence: 0.9,
      probabilities: { e5: 0.1, c5: 0.9 },
    });
    expect(asked[0]).toMatchObject({
      state: { context: "1. e4" },
      questions: {
        decision: {
          criteria: move.options,
          instructions: { goal: "Best move for black", rules: ["keep the king safe"] },
        },
      },
    });

    // The tool's checks; nothing invalid reaches Jev.
    const invalid = async (body: unknown) => {
      const r = await decide(body);
      return [r.status, ((await r.json()) as { error: string }).error];
    };
    expect(await invalid({ question: "x", options: { only: "one" } })).toEqual([400, "INVALID_INPUT"]);
    expect(await invalid({ question: " ", options: { a: "A", b: "B" } })).toEqual([400, "INVALID_INPUT"]);
    expect(await invalid({ question: "x", options: { "bad id": "a", b: "b" } })).toEqual([400, "INVALID_INPUT"]);
    expect(
      await invalid({
        question: "x",
        options: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`o${i}`, "x"])),
      }),
    ).toEqual([400, "INVALID_INPUT"]);
    expect((await decide({ question: "x", options: { a: "A", b: "B" }, context: "x".repeat(300_000) })).status).toBe(
      413,
    );
    expect(asked).toHaveLength(1);

    // Jev failing or running out of time.
    fail = new Error("backend 500");
    expect(await invalid(move)).toEqual([502, "DECIDE_FAILED"]);
    fail = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    expect(await invalid(move)).toEqual([504, "DECIDE_TIMEOUT"]);
    fail = null;

    const rows = h.ctx.db.prepare("SELECT owner_id,ok,choice,options FROM decision_events ORDER BY id").all();
    expect(rows).toEqual([
      { owner_id: "user_a1", ok: 1, choice: "c5", options: 2 },
      { owner_id: "user_a1", ok: 0, choice: null, options: 2 },
      { owner_id: "user_a1", ok: 0, choice: null, options: 2 },
    ]);

    // The SDK: signed in by the fragment, preview and anonymous refused up front.
    const sdk = (href: string) => {
      const url = new URL(href);
      const window: Record<string, unknown> = {
        location: {
          protocol: url.protocol,
          host: url.host,
          pathname: url.pathname,
          search: url.search,
          hash: url.hash,
        },
        history: { state: null, replaceState: () => undefined },
        console: { info: () => undefined },
        fetch: async (target: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
          const res = await h.request(new URL(target).pathname, {
            host: "workspace",
            method: init.method,
            headers: init.headers,
            body: init.body,
          });
          return { status: res.status, ok: res.status >= 200 && res.status < 300, text: () => res.text() };
        },
      };
      window.window = window;
      vm.runInNewContext(SHAREPAGE_SDK_JS, window);
      return new (
        window as unknown as { Sharepage: new () => { user: unknown; ai: { decide(d: unknown): Promise<unknown> } } }
      ).Sharepage();
    };
    const page = `https://${h.ctx.cfg.workspaceHost}/u/owner/share/toefl/`;
    const cp = sdk(`${page}#cpv=${encodeURIComponent(token)}`);
    expect(await cp.ai.decide(move)).toMatchObject({ choice: "c5", confident: true });
    await expect(cp.ai.decide({ question: "x", options: {} })).rejects.toMatchObject({
      name: "SharepageError",
      status: 400,
      code: "INVALID_INPUT",
    });
    await expect(sdk(page).ai.decide(move)).rejects.toMatchObject({ code: "SIGN_IN_REQUIRED" });
    await expect(sdk("file:///home/gem/workspace/share/toefl/index.html").ai.decide(move)).rejects.toMatchObject({
      code: "PREVIEW",
    });
    data.revokeGrant("owner_1", "toefl", a.id);
    await expect(cp.ai.decide(move)).rejects.toMatchObject({ code: "SIGN_IN_EXPIRED" });
    expect(cp.user).toBeNull();
  } finally {
    await h.shutdown();
  }
});

it("limits a visitor's decisions per page, apart from their AI answers", () => {
  const data = new SharepageData(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cp-decide-")), "sharepages"));
  const now = Date.UTC(2026, 10, 4, 12, 0, 30);
  const allowed = (n: number, f: () => boolean) => Array.from({ length: n }, f).filter(Boolean).length;
  expect(allowed(31, () => data.allowDecide("v", "owner_1", "go", now))).toBe(30);
  expect(data.allowDecide("v", "owner_1", "chess", now)).toBe(true);
  expect(data.allowAi("v", "owner_1", "go", now)).toBe(true);
  // A new minute, up to the day's 1000.
  let total = 30;
  for (let minute = 1; total < 1000; minute++)
    total += allowed(30, () => data.allowDecide("v", "owner_1", "go", now + minute * 60_000));
  expect(total).toBe(1000);
  expect(data.allowDecide("v", "owner_1", "go", now + 40 * 60_000)).toBe(false);
});

it("returns only to paths inside the page, and reads JSON out of an answer", () => {
  expect(pageReturn("")).toBe("");
  expect(pageReturn("lesson.html?d=1")).toBe("lesson.html?d=1");
  expect(pageReturn("?view=review")).toBe("?view=review");
  expect(pageReturn("sub/")).toBe("sub/");
  expect(pageReturn("%E8%AF%BE.html")).toBe("%E8%AF%BE.html");
  for (const bad of [
    "/u/other/share/x/",
    "../x",
    "//evil.example",
    "https://evil.example",
    "a#b",
    ".hidden",
    "a\\b",
    "%2e%2e/x",
    "%2E%2e/x",
    ".%2e/x",
    "a%2fb",
    "%2e%2e%2fx",
    "%zz",
    7,
  ])
    expect(pageReturn(bad)).toBe("");
  expect(parseJsonAnswer('{"a":1}')).toEqual({ a: 1 });
  expect(parseJsonAnswer('Here:\n```json\n{"a": {"b": 2}}\n```')).toEqual({ a: { b: 2 } });
  expect(parseJsonAnswer("no json")).toBeNull();
});
