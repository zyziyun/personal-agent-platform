import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "./db.js";
import { userNamespace } from "./auth/workspaceHost.js";
import type { Config } from "./config.js";
import type { QuotaStatus, TokenCounts, UsageReport, UsageDay } from "../common/usage.js";
import { quotaStatus } from "./quota.js";
import { readAgentSettings } from "./settings.js";
import { MEMBER_MODEL, MEMBER_MODELS } from "./auth/policy.js";
import { OWNER_USER_ID } from "./auth/owner.js";

/** A provider's token counters as reported: Codex's camelCase or Claude's snake_case, each field checked before use. */
interface RawCounts {
  inputTokens?: unknown;
  input_tokens?: unknown;
  outputTokens?: unknown;
  output_tokens?: unknown;
  cachedInputTokens?: unknown;
  cacheReadInputTokens?: unknown;
  cache_read_input_tokens?: unknown;
  cacheWriteInputTokens?: unknown;
  cacheCreationInputTokens?: unknown;
  cache_creation_input_tokens?: unknown;
}
/** Codex's `thread/tokenUsage/updated` parameters. */
interface CodexUsage {
  threadId?: unknown;
  tokenUsage?: { total?: unknown; last?: unknown } | null;
}
/** The usage fields of a Claude Code result. */
interface ClaudeResult {
  modelUsage?: unknown;
  model_usage?: unknown;
  usage?: unknown;
  uuid?: unknown;
}
/**
 * List API prices, USD per million tokens, for the owner's cost estimate (docs/FEATURES.md 运营看板). An estimate only:
 * the control plane pays through subscription logins, not per token. Input is charged without its cached part.
 */
export const PRICES: Record<string, { input: number; cached: number; cacheWrite: number; output: number }> = {
  "gpt-6.2-sol": { input: 2, cached: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6.1-terra": { input: 1, cached: 0.05, cacheWrite: 1, output: 5 },
  "claude-sonnet-5-5": { input: 2, cached: 0.2, cacheWrite: 2.5, output: 10 },
};
/** What these tokens would cost on `model` at list prices; null for a model with no price here. */
export function estimateUsd(c: TokenCounts, model: string | null): number | null {
  const price = model ? PRICES[model] : undefined;
  if (!price) return null;
  return (
    ((c.input - c.cached - c.cacheWrite) * price.input +
      c.cached * price.cached +
      c.cacheWrite * price.cacheWrite +
      c.output * price.output) /
    1e6
  );
}
const empty = (): TokenCounts => ({ input: 0, output: 0, cached: 0, cacheWrite: 0 });
const number = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
function counts(value: unknown, claude: boolean): TokenCounts | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as RawCounts;
  const input = number(raw.inputTokens ?? raw.input_tokens),
    output = number(raw.outputTokens ?? raw.output_tokens);
  const cached = number(raw.cachedInputTokens ?? raw.cacheReadInputTokens ?? raw.cache_read_input_tokens ?? 0);
  const cacheWrite = number(
    raw.cacheWriteInputTokens ?? raw.cacheCreationInputTokens ?? raw.cache_creation_input_tokens ?? 0,
  );
  if (input === null || output === null || cached === null || cacheWrite === null) return null;
  // Claude separates cache reads/writes from input; Codex includes them in input.
  const totalInput = input + (claude ? cached + cacheWrite : 0);
  if (!Number.isSafeInteger(totalInput + output) || cached + cacheWrite > totalInput) return null;
  return { input: totalInput, output, cached, cacheWrite };
}

/** Account-local control database; only numeric provider counters and opaque dedup keys. */
export class UsageLedger {
  constructor(
    private db: Db,
    private userId = OWNER_USER_ID,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cached INTEGER NOT NULL, cache_write INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_token_usage_date ON token_usage(created_at);
    CREATE TABLE IF NOT EXISTS token_usage_counters (key TEXT PRIMARY KEY, counts TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS token_usage_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);`);
    db.prepare("INSERT OR IGNORE INTO token_usage_meta VALUES ('collection_started',?)").run(Date.now());
    // The daily limit (src/control/quota.ts) counts only what was used after it came in.
    db.prepare("INSERT OR IGNORE INTO token_usage_meta VALUES ('quota_started',?)").run(Date.now());
  }
  private add(key: string, value: TokenCounts, at: number): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO token_usage(source_key,created_at,input,output,cached,cache_write) VALUES(?,?,?,?,?,?)",
      )
      .run(key, at, value.input, value.output, value.cached, value.cacheWrite);
  }
  private snapshot(key: string, value: TokenCounts, first: TokenCounts | null, at: number): void {
    const row = this.db.prepare("SELECT counts FROM token_usage_counters WHERE key=?").get(key) as
      { counts: string } | undefined;
    const prev: TokenCounts | null = row ? JSON.parse(row.counts) : null;
    // Duplicates, delayed snapshots and regressing provider counters cannot inflate usage.
    if (prev && Object.keys(value).some((k) => value[k as keyof TokenCounts] < prev[k as keyof TokenCounts])) return;
    const delta = prev
      ? (Object.fromEntries(
          Object.keys(value).map((k) => [k, value[k as keyof TokenCounts] - prev[k as keyof TokenCounts]]),
        ) as TokenCounts)
      : first;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (delta && delta.input + delta.output > 0) this.add(`${key}:${JSON.stringify(value)}`, delta, at);
      this.db
        .prepare("INSERT INTO token_usage_counters VALUES(?,?) ON CONFLICT(key) DO UPDATE SET counts=excluded.counts")
        .run(key, JSON.stringify(value));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
  codex(params: unknown, at = Date.now()): void {
    const p = params as CodexUsage | null;
    if (!p || typeof p.threadId !== "string") return;
    const total = counts(p.tokenUsage?.total, false),
      last = counts(p.tokenUsage?.last, false);
    if (
      total &&
      (!last || Object.keys(total).every((k) => last[k as keyof TokenCounts] <= total[k as keyof TokenCounts]))
    )
      this.snapshot(`codex:${p.threadId}`, total, last, at);
  }
  /** One stateless call's counts (a sharepage's AI answer), under a key of its own. */
  once(key: string, raw: unknown, claude: boolean, at = Date.now()): void {
    const value = counts(raw, claude);
    if (value) this.add(key, value, at);
  }
  claude(result: ClaudeResult, session: string, resumed: boolean, at = Date.now()): void {
    const models = result.modelUsage ?? result.model_usage;
    if (models && typeof models === "object" && Object.keys(models).length) {
      const valid = Object.entries(models).map(([model, raw]) => [model, counts(raw, true)] as const);
      if (valid.some(([, value]) => !value)) return;
      const known = valid.some(([model]) =>
        this.db.prepare("SELECT key FROM token_usage_counters WHERE key=?").get(`claude:${session}:${model}`),
      );
      // On the first observed resume, old cumulative spend has no reliable date.
      // Count this turn's main-loop usage, then establish a baseline for whole-tree totals.
      if (resumed && !known) this.claudeTurn(result, session, at);
      for (const [model, value] of valid)
        this.snapshot(`claude:${session}:${model}`, value!, resumed && !known ? null : value!, at);
    } else this.claudeTurn(result, session, at);
  }
  private claudeTurn(result: ClaudeResult, session: string, at: number): void {
    const value = counts(result.usage, true);
    // Result UUID is stable across replay; never invent a key for unidentified results.
    if (value && typeof result.uuid === "string") this.add(`claude-result:${session}:${result.uuid}`, value, at);
  }
  backfill(source = this.db): void {
    if (this.db.prepare("SELECT value FROM token_usage_meta WHERE key='backfilled'").get()) return;
    const exists = source.prepare("SELECT name FROM sqlite_master WHERE name='events'").get();
    if (exists)
      for (const row of source
        .prepare(
          "SELECT e.payload,e.created_at FROM events e JOIN conversations c ON c.id=e.conversation_id WHERE e.type='thread/tokenUsage/updated' AND c.owner_id=? ORDER BY e.id",
        )
        .iterate(this.userId) as Iterable<{ payload: string; created_at: number }>) {
        try {
          this.codex(JSON.parse(row.payload), row.created_at);
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
        }
      }
    this.db.prepare("INSERT INTO token_usage_meta VALUES ('backfilled',1)").run();
  }
}

/** Reads control-plane stores only. Does not initialize agents or wake sandboxes. */
export function usageReport(root: Db, cfg: Config, days: number, now = Date.now()): UsageReport {
  const timezone = cfg.browser.timezone;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Intl.DateTimeFormat#format is a bound getter
  const dateAt = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format;
  const today = dateAt(now),
    anchor = Date.parse(`${today}T12:00:00Z`);
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(anchor - (days - 1 - i) * 86400000).toISOString().slice(0, 10),
  );
  const users = root.prepare("SELECT id,username,role FROM owners ORDER BY created_at,id").all() as {
    id: string;
    username: string;
    role: string;
  }[];
  const meta = (key: string) =>
    (root.prepare("SELECT value FROM meta WHERE key=?").get(key) as { value: string } | undefined)?.value;
  const accounts = users.map((user) => {
    const buckets = new Map(dates.map((date) => [date, { date, ...empty(), total: 0, usd: null } as UsageDay]));
    // Costed at the account's model now: a member's assigned one, the owner's setting. Scheduled runs on Terra count at it too.
    const assigned = meta(`member_model:${user.id}`);
    const model =
      user.role === "owner"
        ? (readAgentSettings(root).model ?? cfg.agent.defaultModel)
        : assigned && MEMBER_MODELS.includes(assigned)
          ? assigned
          : MEMBER_MODEL;
    let quota: QuotaStatus | null = null;
    let db: Db | null = null,
      temporary: Db | null = null;
    let available = true,
      collectionStartedAt: number | null = null,
      firstRecordAt: number | null = null;
    try {
      const file = path.join(cfg.dataDir, "users", userNamespace(user.id), "agent.sqlite");
      db = user.role === "owner" ? root : fs.existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : null;
      if (!db && root.prepare("SELECT value FROM meta WHERE key=?").get(`sandbox_port:${user.id}`)) available = false;
      if (db) {
        let source = db;
        if (!db.prepare("SELECT name FROM sqlite_master WHERE name='token_usage'").get()) {
          temporary = new DatabaseSync(":memory:");
          new UsageLedger(temporary, user.id).backfill(db);
          source = temporary;
        } else
          collectionStartedAt =
            (
              db.prepare("SELECT value FROM token_usage_meta WHERE key='collection_started'").get() as
                { value: number } | undefined
            )?.value ?? null;
        firstRecordAt = (source.prepare("SELECT MIN(created_at) at FROM token_usage").get() as { at: number | null })
          .at;
        // Three-day padding covers all IANA offsets and DST; partition by local calendar date below.
        const since = Date.parse(`${dates[0]}T00:00:00Z`) - 3 * 86400000;
        for (const row of source
          .prepare(
            "SELECT created_at,input,output,cached,cache_write FROM token_usage WHERE created_at>=? AND created_at<=?",
          )
          .iterate(since, now) as Iterable<{
          created_at: number;
          input: number;
          output: number;
          cached: number;
          cache_write: number;
        }>) {
          const bucket = buckets.get(dateAt(row.created_at));
          if (bucket) {
            bucket.input += row.input;
            bucket.output += row.output;
            bucket.cached += row.cached;
            bucket.cacheWrite += row.cache_write;
            bucket.total += row.input + row.output;
          }
        }
        if (user.role === "member" && source === db) quota = quotaStatus(db, now);
      }
    } catch {
      available = false;
    } finally {
      temporary?.close();
      if (db && db !== root) db.close();
    }
    if (!available) {
      for (const bucket of buckets.values()) Object.assign(bucket, empty(), { total: 0 });
      quota = null;
    }
    const values = [...buckets.values()];
    for (const day of values) day.usd = estimateUsd(day, model);
    const counted = values.reduce(
      (a, b) => ({
        input: a.input + b.input,
        output: a.output + b.output,
        cached: a.cached + b.cached,
        cacheWrite: a.cacheWrite + b.cacheWrite,
        total: a.total + b.total,
      }),
      { ...empty(), total: 0 },
    );
    return {
      ...user,
      available,
      collectionStartedAt,
      firstRecordAt,
      days: values,
      totals: { ...counted, usd: estimateUsd(counted, model) },
      model,
      quota,
    };
  });
  return { timezone, days, dates, accounts, generatedAt: now };
}
