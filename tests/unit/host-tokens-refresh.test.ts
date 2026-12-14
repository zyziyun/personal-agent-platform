import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { HostTokenSource } from "../../src/control/codex/hostTokens.js";
import { Logger } from "../../src/common/logger.js";
import { testConfig } from "../helpers/harness.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

/** A host Codex stand-in that answers with a token carrying `claims`, counting each token it hands out. */
function fakeHostCodex(claims: Record<string, unknown>): { bin: string; fetched: () => number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-host-tokens-"));
  dirs.push(dir);
  const count = path.join(dir, "count");
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const token = `${b64({ alg: "none" })}.${b64(claims)}.sig`;
  const bin = path.join(dir, "codex");
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require("node:fs");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.id === undefined) continue;
    let result = {};
    if (msg.method === "getAuthStatus") {
      fs.appendFileSync(${JSON.stringify(count)}, "x");
      result = { authMethod: "chatgpt", authToken: ${JSON.stringify(token)} };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );
  return { bin, fetched: () => (fs.existsSync(count) ? fs.readFileSync(count, "utf8").length : 0) };
}

const auth = { "https://api.openai.com/auth": { chatgpt_account_id: "acct_1", chatgpt_plan_type: "pro" } };

it("reuses a token without exp for a while instead of refetching on every call", async () => {
  const fake = fakeHostCodex(auth);
  const cfg = testConfig("/tmp/pa-host-tokens-noexp", 1, { PA_HOST_CODEX_BIN: fake.bin });
  const source = new HostTokenSource(cfg, new Logger("error", undefined, false));
  try {
    const first = await source.getTokens();
    expect(first.chatgptAccountId).toBe("acct_1");
    expect(first.expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    await source.getTokens();
    await source.getTokens();
    expect(fake.fetched()).toBe(1);
    await source.getTokens({ force: true });
    expect(fake.fetched()).toBe(2);
  } finally {
    source.close();
  }
});

it("refreshes a long-lived token once it is inside the configured margin, a short-lived one at half its life", async () => {
  const now = Math.floor(Date.now() / 1000);
  // 2 hours left, under the 6-hour margin, but the whole lifetime as seen by us: reused until 1 hour is left.
  const short = fakeHostCodex({ ...auth, exp: now + 2 * 3600 });
  const cfg = testConfig("/tmp/pa-host-tokens-short", 1, { PA_HOST_CODEX_BIN: short.bin });
  const source = new HostTokenSource(cfg, new Logger("error", undefined, false));
  try {
    await source.getTokens();
    await source.getTokens();
    expect(short.fetched()).toBe(1);
  } finally {
    source.close();
  }
  // 10 days left: cached, as before.
  const long = fakeHostCodex({ ...auth, exp: now + 10 * 86400 });
  const cfg2 = testConfig("/tmp/pa-host-tokens-long", 1, { PA_HOST_CODEX_BIN: long.bin });
  const source2 = new HostTokenSource(cfg2, new Logger("error", undefined, false));
  try {
    await source2.getTokens();
    await source2.getTokens();
    expect(long.fetched()).toBe(1);
  } finally {
    source2.close();
  }
});
