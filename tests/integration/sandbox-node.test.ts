import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import WebSocket, { WebSocketServer } from "ws";
import { Logger } from "../../src/common/logger.js";
import type { ExecResult } from "../../src/common/protocol.js";
import { createSandboxd } from "../../src/sandbox/server.js";
import { SandboxDriver } from "../../src/sandbox/driver.js";
import type { DockerCli } from "../../src/sandbox/docker.js";
import { SandboxNode } from "../../src/control/sandbox/node.js";
import { runInLocale } from "../../src/control/i18n/index.js";

const TOKEN = "t".repeat(48);
const NAME = "pa-user-node-test";

/** `docker exec <flags> <name> argv...` -> the argv, run on this machine instead of in a container. */
function parseExec(args: string[]): string[] {
  let i = 1;
  while (i < args.length && args[i]!.startsWith("-")) i += ["-u", "-w", "-e"].includes(args[i]!) ? 2 : 1;
  return args.slice(i + 1);
}

/** A docker CLI whose one managed container is this machine, publishing `webPort`. */
class LocalDocker {
  constructor(private webPort: number) {}
  async run(args: string[], opts: { stdin?: string; env?: Record<string, string> } = {}): Promise<ExecResult> {
    if (args[0] === "inspect" && args[2]!.startsWith("{{json .State}}")) {
      return {
        code: args.at(-1) === NAME ? 0 : 1,
        stdout: args.at(-1) === NAME ? `{"Status":"running"}|img|1|[]` : "",
        stderr: "",
      };
    }
    if (args[0] === "inspect") return { code: 0, stdout: String(this.webPort), stderr: "" };
    if (args[0] === "exec") {
      const argv = parseExec(args);
      return await new Promise((resolve) => {
        const child = execFile(
          argv[0]!,
          argv.slice(1),
          { env: { ...process.env, ...opts.env } },
          (err, stdout, stderr) =>
            resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
        );
        child.stdin?.end(opts.stdin ?? "");
      });
    }
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  }
  spawn(args: string[], env: Record<string, string> = {}): ChildProcess {
    const argv = parseExec(args);
    return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  }
}

let web: http.Server;
let sandboxd: http.Server;
let node: SandboxNode;
let base: string;
const seenHeaders: http.IncomingHttpHeaders[] = [];

beforeAll(async () => {
  // The sandbox's own web port: an echo of what reached it, plus a WebSocket echo.
  web = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () =>
      res
        .writeHead(200, { "content-type": "application/json", "set-cookie": ["a=1", "b=2"] })
        .end(JSON.stringify({ url: req.url, method: req.method, body })),
    );
  });
  const wss = new WebSocketServer({ server: web });
  wss.on("connection", (ws, req) => {
    seenHeaders.push(req.headers);
    ws.on("message", (m) => ws.send(`echo:${String(m)}`));
  });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  const webPort = (web.address() as AddressInfo).port;
  const log = new Logger("error", undefined, false);
  const driver = new SandboxDriver(
    {
      port: 0,
      bind: "127.0.0.1",
      tokenFile: "",
      images: ["img"],
      containerHost: "127.0.0.1",
      addHostGateway: false,
      memory: "2g",
      logDir: null,
      gateway: null,
    },
    log,
    new LocalDocker(webPort) as unknown as DockerCli,
  );
  sandboxd = createSandboxd({ driver, log, token: TOKEN, version: "9.9.9" });
  await new Promise<void>((resolve) => sandboxd.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(sandboxd.address() as AddressInfo).port}`;
  node = new SandboxNode("local", base, TOKEN);
});

afterAll(() => {
  sandboxd.closeAllConnections();
  sandboxd.close();
  web.closeAllConnections();
  web.close();
});

describe("control plane <-> sandbox node", () => {
  it("answers liveness openly, everything else only with the node token and a compatible protocol", async () => {
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/v1/version`)).status).toBe(401);
    expect((await fetch(`${base}/v1/node`, { headers: { "x-pa-node-token": TOKEN } })).status).toBe(409);
    expect(
      (await fetch(`${base}/v1/node`, { headers: { "x-pa-node-token": TOKEN, "x-pa-protocol": "2-3" } })).status,
    ).toBe(409);
    expect(await node.check(0)).toEqual({ ok: true, version: "9.9.9", protocol: 1, error: null });
    const info = await node.info();
    expect(info).toMatchObject({ component: "sandbox", protocol: 1 });
    expect(await new SandboxNode("local", base, "x".repeat(48)).check(0)).toMatchObject({ ok: false, version: null });
  });

  it("refuses a node that speaks a protocol this control plane cannot drive", async () => {
    const odd = http.createServer((_req, res) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ component: "sandbox", version: "0.0.1", protocol: 99 })),
    );
    await new Promise<void>((resolve) => odd.listen(0, "127.0.0.1", resolve));
    try {
      const result = await new SandboxNode(
        "old",
        `http://127.0.0.1:${(odd.address() as AddressInfo).port}`,
        TOKEN,
      ).check(0);
      expect(result).toMatchObject({ ok: false, protocol: 99 });
      expect(result.error).toContain("outside the range");
    } finally {
      odd.close();
    }
  });

  it("runs one-shot commands with stdin and secret env, and refuses unmanaged names and bad specs", async () => {
    const res = await node.exec(NAME, {
      argv: ["sh", "-c", 'printf "%s|" "$KEY"; cat'],
      user: "gem",
      env: { KEY: "s3cret" },
      stdin: "from-stdin",
    });
    expect(res).toEqual({ code: 0, stdout: "s3cret|from-stdin", stderr: "" });
    await expect(node.exec("someone-else", { argv: ["id"], user: "gem" })).rejects.toThrow("doesn't exist");
    await expect(node.exec(NAME, { argv: ["id"], user: "gem --privileged" })).rejects.toThrow("user");
    await expect(
      node.ensure(NAME, {
        spec: {
          name: NAME,
          image: "alpine:latest",
          hostPort: 18099,
          workspaceVolume: "w",
          codexVolume: "c",
          browserVolume: "b",
          containerWorkspaceDir: "/w",
          containerCodexHome: "/c",
          containerUser: "gem",
          extraEnv: [],
        },
        readyTimeoutMs: 1000,
      }),
    ).rejects.toThrow("not in this node's allowed list");
  });

  it("answers an invalid spec with 400 invalid_spec, not a server failure", async () => {
    const res = await fetch(`${base}/v1/sandboxes/${NAME}/ensure`, {
      method: "POST",
      headers: { "x-pa-node-token": TOKEN, "x-pa-protocol": "1-1", "content-type": "application/json" },
      body: JSON.stringify({
        spec: {
          name: NAME,
          image: "alpine:latest",
          hostPort: 18099,
          workspaceVolume: "w",
          codexVolume: "c",
          browserVolume: "b",
          containerWorkspaceDir: "/w",
          containerCodexHome: "/c",
          containerUser: "gem",
          extraEnv: [],
        },
        readyTimeoutMs: 1000,
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_spec" });
  });

  it("answers a refusal to touch a container with 409 and its code, not a server failure", async () => {
    const res = await fetch(`${base}/v1/sandboxes/someone-else/exec`, {
      method: "POST",
      headers: { "x-pa-node-token": TOKEN, "x-pa-protocol": "1-1", "content-type": "application/json" },
      body: JSON.stringify({ argv: ["id"], user: "gem" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "sandbox_missing", details: { name: "someone-else" } });
  });

  it("words a refusal the node sends by code in the language of whoever asked", async () => {
    await expect(runInLocale("zh-CN", () => node.exec("someone-else", { argv: ["id"], user: "gem" }))).rejects.toThrow(
      "沙箱 someone-else 不存在",
    );
    // A refusal with no code known here keeps the node's own English.
    await expect(
      runInLocale("zh-CN", () => node.exec(NAME, { argv: ["id"], user: "gem --privileged" })),
    ).rejects.toThrow("invalid sandbox user");
  });

  it("streams a long-lived command both ways and reports its exit like a child process", async () => {
    const child = node.spawn(NAME, {
      argv: ["sh", "-c", 'cat; echo "done:$KEY" >&2; exit 3'],
      user: "gem",
      env: { KEY: "k1" },
    });
    let out = "";
    let err = "";
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => (out += c));
    child.stderr!.on("data", (c: string) => (err += c));
    // Written before the socket is even open: nothing may be lost.
    child.stdin!.write("line one\n");
    child.stdin!.end("line two\n");
    const [code] = await new Promise<[number | null, string | null]>((resolve) =>
      child.on("close", (c, s) => resolve([c, s])),
    );
    expect(code).toBe(3);
    expect(child.exitCode).toBe(3);
    expect(out).toBe("line one\nline two\n");
    expect(err).toBe("done:k1\n");
  });

  it("ends the command when the control plane goes away", async () => {
    const child = node.spawn(NAME, { argv: ["sleep", "30"], user: "gem" });
    await new Promise((resolve) => child.once("spawn", resolve));
    const started = Date.now();
    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("close", resolve));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("proxies HTTP to the sandbox's web port without leaking the node's own headers", async () => {
    const res = await node.fetch(NAME, "/v1/file/read?x=1", {
      method: "POST",
      body: "payload",
      headers: { "content-type": "text/plain" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "/v1/file/read?x=1", method: "POST", body: "payload" });
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    const seen = seenHeaders.at(-1)!;
    expect(seen["x-pa-node-token"]).toBeUndefined();
    expect(seen["x-pa-sandbox"]).toBeUndefined();
    expect(seen["x-pa-protocol"]).toBeUndefined();
    // Without the token the proxy is closed like everything else.
    expect((await fetch(`${base}/v1/file/read`, { headers: { "x-pa-sandbox": NAME } })).status).toBe(401);
  });

  it("proxies WebSocket upgrades the same way", async () => {
    const backend = node.backend(NAME);
    const url = new URL("v1/shell/ws?session_id=abc", backend.url);
    url.protocol = "ws:";
    const ws = new WebSocket(url, { headers: backend.headers });
    const reply = await new Promise<string>((resolve, reject) => {
      ws.on("open", () => ws.send("hi"));
      ws.on("message", (m) => resolve(String(m)));
      ws.on("error", reject);
    });
    ws.close();
    expect(reply).toBe("echo:hi");
    expect(seenHeaders.at(-1)!["x-pa-node-token"]).toBeUndefined();
    const denied = new WebSocket(url, { headers: { "x-pa-sandbox": NAME } });
    const status = await new Promise<number>((resolve) =>
      denied.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)),
    );
    expect(status).toBe(401);
  });
});

describe("gateway relay on a remote sandbox node", () => {
  it("forwards sandbox gateway calls to the control plane unchanged, streaming the answer", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    const seen: Array<{ url?: string; method?: string; auth?: string; body: string }> = [];
    const gateway = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
        res.writeHead(403, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => res.end("data: two\n\n"), 50);
      });
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const relay = createGatewayRelay(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
      new Logger("error", undefined, false),
    );
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/u/user_x/v1/responses?q=1`, {
        method: "POST",
        body: "{}",
        headers: { authorization: "Bearer member-token" },
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toBe("data: one\n\ndata: two\n\n");
      expect(seen).toEqual([
        { url: "/u/user_x/v1/responses?q=1", method: "POST", auth: "Bearer member-token", body: "{}" },
      ]);
    } finally {
      relay.close();
      gateway.close();
    }
  });

  it("passes on a request body larger than the old 64 MB cap, up to what the gateway reads", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    let received = 0;
    const gateway = http.createServer((req, res) => {
      req.on("data", (c: Buffer) => (received += c.length));
      req.on("end", () => res.end("ok"));
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const relay = createGatewayRelay(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
      new Logger("error", undefined, false),
    );
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const size = 65 * 1024 * 1024;
    try {
      const res = await fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/u/user_x/v1/responses`, {
        method: "POST",
        body: Buffer.alloc(size, 97),
      });
      expect(res.status).toBe(200);
      expect(received).toBe(size);
    } finally {
      relay.close();
      gateway.close();
    }
  });

  it("holds a call while the control plane restarts, and sends it once the gateway is back", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    // A port with nothing on it yet: the gateway comes up there a moment after the call.
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const relay = createGatewayRelay(`http://127.0.0.1:${port}`, new Logger("error", undefined, false));
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    let body = "";
    const gateway = http.createServer((req, res) => {
      req.on("data", (c) => (body += c));
      req.on("end", () => res.end("ok"));
    });
    const back = setTimeout(() => gateway.listen(port, "127.0.0.1"), 1_200);
    try {
      const res = await fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/schedule/t/mcp`, {
        method: "POST",
        body: '{"call":1}',
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("ok");
      expect(body).toBe('{"call":1}');
    } finally {
      clearTimeout(back);
      relay.close();
      gateway.close();
    }
  });

  it("cuts a stream off at once when the gateway goes away mid-answer, so the caller retries instead of waiting out its idle timeout", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    const gateway = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      // The control plane restarts: its socket goes away without ending the stream.
      setTimeout(() => res.socket?.destroy(), 50);
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const relay = createGatewayRelay(
      `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`,
      new Logger("error", undefined, false),
    );
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/u/user_x/v1/responses`, {
        method: "POST",
        body: "{}",
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const outcome = (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return "ended";
        }
      })().catch(() => "cut off");
      const hung = new Promise((resolve) => setTimeout(() => resolve("still open"), 3_000));
      // Ending cleanly would read as a finished answer; the caller must see the stream broke.
      expect(await Promise.race([outcome, hung])).toBe("cut off");
    } finally {
      relay.close();
      gateway.close();
    }
  });

  it("holds a model call a proxy answers 502 for while the control plane is down, but passes the gateway's own 502 and a tool call's", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    const { GATEWAY_MARK_HEADER: GATEWAY_MARK } = await import("../../src/common/protocol.js");
    let down = true;
    const calls: string[] = [];
    const proxy = http.createServer((req, res) => {
      req.resume();
      calls.push(req.url!);
      if (down) {
        res.writeHead(502).end();
        return;
      }
      if (req.url === "/u/user_x/v1/broken") {
        res.writeHead(502, { [GATEWAY_MARK]: "1" }).end("backend");
        return;
      }
      res.writeHead(200, { [GATEWAY_MARK]: "1" }).end("answer");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const relay = createGatewayRelay(
      `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      new Logger("error", undefined, false),
      5_000,
    );
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    const at = (p: string) =>
      fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}${p}`, { method: "POST", body: "{}" });
    try {
      // A tool call is not sent again: the proxy's 502 may mean the gateway had it.
      expect((await at("/schedule/t/mcp")).status).toBe(502);
      const back = setTimeout(() => {
        down = false;
      }, 1_200);
      const res = await at("/u/user_x/v1/responses");
      clearTimeout(back);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("answer");
      expect(calls.filter((c) => c === "/u/user_x/v1/responses").length).toBeGreaterThan(1);
      const own = await at("/u/user_x/v1/broken");
      expect(own.status).toBe(502);
      expect(await own.text()).toBe("backend");
    } finally {
      relay.close();
      proxy.close();
    }
  });

  it("gives up with 502 when the gateway stays away", async () => {
    const { createGatewayRelay } = await import("../../src/sandbox/relay.js");
    const relay = createGatewayRelay("http://127.0.0.1:1", new Logger("error", undefined, false), 1_000);
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    try {
      expect(
        (await fetch(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/x`, { method: "POST", body: "{}" }))
          .status,
      ).toBe(502);
    } finally {
      relay.close();
    }
  });
});
