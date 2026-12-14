import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Db } from "./db.js";
import type { AppContext } from "./context.js";
import type { LoginStep, TabRecord } from "./browser/tabs.js";
import { randomId } from "./auth/passwords.js";
import { t } from "./i18n/index.js";

/**
 * The password vault: accounts a person saved so the agent can sign in for them
 * without ever being told the password.
 *
 * Passwords are kept in the account's own control database, encrypted
 * (AES-256-GCM) with a key that lives in a 0600 file beside it and never enters
 * a sandbox. They leave this module in two ways only: to the signed-in person
 * who asks to see one, and to the tab server, which types one into the page of
 * the site it was saved for.
 *
 * A site can instead be marked "sign in with Google": nothing secret is kept,
 * the browser already holds the person's Google login, and the agent is told to
 * use the site's Google button (and which Google account, when one is named).
 */
export type VaultMethod = "password" | "google";
export interface VaultEntry {
  id: string;
  /** Site the account belongs to (see `siteCovers`): a bare host is https only; it covers that host and its subdomains. */
  site: string;
  method: VaultMethod;
  /** The account name; for Google, the Google account to pick (may be empty: the browser's own). */
  username: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
}

interface Row {
  id: string;
  site: string;
  username: string;
  secret: string;
  method: VaultMethod;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
}

/** Sign-in steps kept for a site: written by the agent (placeholders only), with how they fared. */
export interface VaultScript {
  site: string;
  steps: LoginStep[];
  startUrl: string;
  successes: number;
  failures: number;
  lastNote: string | null;
  updatedAt: number;
}

export const VAULT_MAX_ENTRIES = 200;
const MAX_USERNAME = 200;
const MAX_PASSWORD = 1000;

/**
 * A saved site is where an account may be typed: a scheme, a host (which covers
 * its subdomains) and a port. The plain form is a bare host, such as
 * "github.com", and means https on the default port. Every entry saved before
 * sites kept a scheme is in that form, so it is https only: such an account is
 * never typed into an http page or a page on another port. Anything else is
 * kept as the origin itself, such as "http://intranet.lan:8080".
 */
const SITE_HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

function siteOfParsed(u: URL): string | null {
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  return u.protocol === "https:" && !u.port ? host : `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}`;
}

function siteParts(site: string): { scheme: string; host: string; port: string } | null {
  if (!site) return null;
  if (!site.includes("://")) return { scheme: "https:", host: site, port: "" };
  try {
    const u = new URL(site);
    return { scheme: u.protocol, host: u.hostname, port: u.port };
  } catch {
    return null;
  }
}

/** A site from what a person typed (a host or a whole address), or null. A scheme or port typed is kept. */
export function normalizeSite(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const text = input.trim().toLowerCase();
  if (!text || text.length > 300) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(text) ? text : `https://${text}`);
    return SITE_HOST.test(u.hostname) ? siteOfParsed(u) : null;
  } catch {
    return null;
  }
}

/** The site of a web page, in the same form as a saved site, or null for anything that is not one. */
export function siteOfUrl(url: string): string | null {
  try {
    return siteOfParsed(new URL(url));
  } catch {
    return null;
  }
}

/**
 * A saved site covers a page's site when the scheme and port are the same and
 * the host is its own or a subdomain, never a look-alike.
 */
export function siteCovers(site: string, page: string): boolean {
  const s = siteParts(site);
  const p = siteParts(page);
  if (!s || !p || s.scheme !== p.scheme || s.port !== p.port) return false;
  return p.host === s.host || p.host.endsWith(`.${s.host}`);
}

function vaultMethod(input: unknown): VaultMethod {
  if (input === undefined || input === "password") return "password";
  if (input === "google") return "google";
  throw new VaultError("bad_method", t().http.vault.badMethod);
}

export class VaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class Vault {
  readonly #db: Db;
  readonly #ownerId: string;
  readonly #keyFile: string;
  #key: Buffer | null = null;

  constructor(db: Db, dataDir: string, ownerId: string) {
    this.#db = db;
    this.#ownerId = ownerId;
    this.#keyFile = path.join(dataDir, "vault-key");
  }

  /** Created on first use; a vault nobody uses leaves no key behind. */
  #loadKey(): Buffer {
    if (this.#key) return this.#key;
    let hex: string;
    try {
      hex = fs.readFileSync(this.#keyFile, "utf8").trim();
    } catch {
      hex = randomBytes(32).toString("hex");
      fs.mkdirSync(path.dirname(this.#keyFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.#keyFile, `${hex}\n`, { mode: 0o600, flag: "wx" });
    }
    const key = Buffer.from(hex, "hex");
    if (key.length !== 32) throw new VaultError("bad_key", t().http.vault.badKey, 500);
    this.#key = key;
    return key;
  }

  /** The entry id is bound into the ciphertext, so a secret cannot be moved to another row. */
  #seal(id: string, password: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#loadKey(), iv);
    cipher.setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
  }

  #open(id: string, sealed: string): string | null {
    const [version, iv, tag, body] = sealed.split(":");
    if (version !== "v1" || !iv || !tag || body === undefined) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#loadKey(), Buffer.from(iv, "base64"));
      decipher.setAAD(Buffer.from(id));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  #view(row: Row): VaultEntry {
    return {
      id: row.id,
      site: row.site,
      method: row.method,
      username: row.username,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastUsedAt: row.last_used_at,
    };
  }

  #row(id: string): Row | null {
    return (
      (this.#db
        .prepare("SELECT * FROM vault_entries WHERE id = ? AND owner_id = ?")
        .get(id, this.#ownerId) as unknown as Row | undefined) ?? null
    );
  }

  /** Every saved account, without its password. */
  list(): VaultEntry[] {
    return (
      this.#db
        .prepare("SELECT * FROM vault_entries WHERE owner_id = ? ORDER BY site, username")
        .all(this.#ownerId) as unknown as Row[]
    ).map((r) => this.#view(r));
  }

  /** The accounts saved for the site a page is on. */
  matching(page: string): VaultEntry[] {
    return this.list().filter((e) => siteCovers(e.site, page));
  }

  get(id: string): VaultEntry | null {
    const row = this.#row(id);
    return row ? this.#view(row) : null;
  }

  /** The password itself: for the person who saved it, or for the page it was saved for. Google sign-ins have none. */
  secret(id: string): string | null {
    const row = this.#row(id);
    return row && row.method === "password" ? this.#open(row.id, row.secret) : null;
  }

  #checked(
    input: { site?: unknown; username?: unknown; password?: unknown },
    required: boolean,
    method: VaultMethod = "password",
  ): { site?: string; username?: string; password?: string } {
    const out: { site?: string; username?: string; password?: string } = {};
    if (input.site !== undefined || required) {
      const site = normalizeSite(input.site);
      if (!site) throw new VaultError("bad_site", t().http.vault.badSite);
      out.site = site;
    }
    if (input.username !== undefined || required) {
      if (typeof input.username !== "string" || input.username.length > MAX_USERNAME)
        throw new VaultError("bad_username", t().http.vault.usernameTooLong(MAX_USERNAME));
      out.username = input.username.trim();
    }
    if (method === "google") return out;
    if (input.password !== undefined || required) {
      if (typeof input.password !== "string" || !input.password || input.password.length > MAX_PASSWORD)
        throw new VaultError("bad_password", t().http.vault.badPassword(MAX_PASSWORD));
      out.password = input.password;
    }
    return out;
  }

  create(input: { site: unknown; username: unknown; password?: unknown; method?: unknown }): VaultEntry {
    const method = vaultMethod(input.method);
    const v = this.#checked({ ...input, username: input.username ?? "" }, true, method);
    const count = (
      this.#db.prepare("SELECT COUNT(*) AS n FROM vault_entries WHERE owner_id = ?").get(this.#ownerId) as { n: number }
    ).n;
    if (count >= VAULT_MAX_ENTRIES) throw new VaultError("full", t().http.vault.full(VAULT_MAX_ENTRIES), 409);
    const id = randomId("vault");
    const now = Date.now();
    this.#db
      .prepare(
        "INSERT INTO vault_entries (id, owner_id, site, method, username, secret, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
      )
      .run(
        id,
        this.#ownerId,
        v.site!,
        method,
        v.username!,
        method === "google" ? "" : this.#seal(id, v.password!),
        now,
        now,
      );
    return this.get(id)!;
  }

  update(
    id: string,
    input: { site?: unknown; username?: unknown; password?: unknown; method?: unknown },
  ): VaultEntry | null {
    const row = this.#row(id);
    if (!row) return null;
    const method = input.method === undefined ? row.method : vaultMethod(input.method);
    // Turning a Google sign-in into a password one needs the password.
    const v = this.#checked(input, false, method);
    if (method === "password" && row.method !== "password" && v.password === undefined)
      throw new VaultError("bad_password", t().http.vault.passwordNeeded);
    const secret = method === "google" ? "" : v.password === undefined ? row.secret : this.#seal(id, v.password);
    this.#db
      .prepare(
        "UPDATE vault_entries SET site = ?, method = ?, username = ?, secret = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
      )
      .run(v.site ?? row.site, method, v.username ?? row.username, secret, Date.now(), id, this.#ownerId);
    return this.get(id);
  }

  remove(id: string): boolean {
    return (
      Number(
        this.#db.prepare("DELETE FROM vault_entries WHERE id = ? AND owner_id = ?").run(id, this.#ownerId).changes,
      ) > 0
    );
  }

  /** The steps kept for the site a page is on (its own host first, then a parent domain). */
  script(page: string): VaultScript | null {
    const rows = this.#db
      .prepare("SELECT * FROM vault_scripts WHERE owner_id = ?")
      .all(this.#ownerId) as unknown as Array<{
      site: string;
      steps_json: string;
      start_url: string;
      successes: number;
      failures: number;
      last_note: string | null;
      updated_at: number;
    }>;
    const row = rows.filter((r) => siteCovers(r.site, page)).sort((a, b) => b.site.length - a.site.length)[0];
    return row
      ? {
          site: row.site,
          steps: JSON.parse(row.steps_json) as LoginStep[],
          startUrl: row.start_url,
          successes: row.successes,
          failures: row.failures,
          lastNote: row.last_note,
          updatedAt: row.updated_at,
        }
      : null;
  }

  scripts(): VaultScript[] {
    const rows = this.#db
      .prepare("SELECT site FROM vault_scripts WHERE owner_id = ? ORDER BY site")
      .all(this.#ownerId) as Array<{ site: string }>;
    return rows.map((r) => this.script(r.site)!);
  }

  /** The agent said a sign-in worked or not. Steps that worked become the site's; a failure is noted on what it used. */
  noteLogin(report: { site: string; steps: LoginStep[] | null; startUrl: string; ok: boolean; note: string }): void {
    const now = Date.now();
    const kept = this.#db
      .prepare("SELECT steps_json FROM vault_scripts WHERE owner_id = ? AND site = ?")
      .get(this.#ownerId, report.site) as { steps_json: string } | undefined;
    const same = kept && report.steps && kept.steps_json === JSON.stringify(report.steps);
    if (report.ok && report.steps) {
      if (same)
        this.#db
          .prepare(
            "UPDATE vault_scripts SET successes = successes + 1, start_url = ?, last_note = NULL, updated_at = ? WHERE owner_id = ? AND site = ?",
          )
          .run(report.startUrl, now, this.#ownerId, report.site);
      else
        this.#db
          .prepare(
            "INSERT INTO vault_scripts (owner_id, site, steps_json, start_url, successes, failures, updated_at) VALUES (?,?,?,?,1,0,?) ON CONFLICT(owner_id, site) DO UPDATE SET steps_json = excluded.steps_json, start_url = excluded.start_url, successes = 1, failures = 0, last_note = NULL, updated_at = excluded.updated_at",
          )
          .run(this.#ownerId, report.site, JSON.stringify(report.steps), report.startUrl, now);
    } else if (!report.ok && (same || !report.steps)) {
      this.#db
        .prepare(
          "UPDATE vault_scripts SET failures = failures + 1, last_note = ?, updated_at = ? WHERE owner_id = ? AND site = ?",
        )
        .run(report.note.slice(0, 300) || null, now, this.#ownerId, report.site);
    }
  }

  forgetScript(site: string): boolean {
    return (
      Number(
        this.#db.prepare("DELETE FROM vault_scripts WHERE owner_id = ? AND site = ?").run(this.#ownerId, site).changes,
      ) > 0
    );
  }

  used(id: string): void {
    this.#db
      .prepare("UPDATE vault_entries SET last_used_at = ? WHERE id = ? AND owner_id = ?")
      .run(Date.now(), id, this.#ownerId);
  }
}

/** What a sign-in attempt came to; never the account or the password. */
export type VaultLoginResult =
  { ok: true; result: string; error?: string } | { ok: false; status: number; error: string; message: string };

/** Sign in on a tab whose agent asked, with a saved account or with one the person just typed. */
export async function vaultLogin(
  ctx: Pick<AppContext, "tabs" | "vault">,
  tab: TabRecord,
  input: { entryId?: unknown; username?: unknown; password?: unknown; save?: unknown; method?: unknown },
): Promise<VaultLoginResult> {
  const fail = (status: number, error: string, message: string): VaultLoginResult => ({
    ok: false,
    status,
    error,
    message,
  });
  if (!ctx.tabs || !ctx.vault) return fail(404, "not_found", t().http.vault.unavailable);
  const host = siteOfUrl(tab.url);
  if (tab.request?.kind !== "login" || tab.holder !== "ai" || !host)
    return fail(409, "no_request", t().http.vault.noRequest);
  let username: string;
  let password = "";
  let method: VaultMethod = "password";
  let entryId: string | null = null;
  if (typeof input.entryId === "string") {
    const entry = ctx.vault.get(input.entryId);
    // An account is only ever typed into the site it was saved for.
    if (!entry || !siteCovers(entry.site, host)) return fail(404, "no_entry", t().http.vault.noSiteEntry);
    username = entry.username;
    method = entry.method;
    entryId = entry.id;
    if (method === "password") {
      const secret = ctx.vault.secret(entry.id);
      if (secret === null) return fail(500, "unreadable", t().http.vault.unreadable);
      password = secret;
    }
  } else if (input.method === "google") {
    // "Sign in with Google" for this site; the Google account is optional (the browser's own otherwise).
    method = "google";
    username = typeof input.username === "string" ? input.username.trim().slice(0, 200) : "";
    if (input.save !== false) {
      const same = ctx.vault.matching(host).find((e) => e.method === "google" && e.site === host);
      entryId = same
        ? ctx.vault.update(same.id, { username })!.id
        : ctx.vault.create({ site: host, method, username }).id;
    }
  } else {
    if (typeof input.username !== "string" || typeof input.password !== "string" || !input.password)
      return fail(400, "bad_request", t().http.vault.credentialsRequired);
    username = input.username.trim();
    password = input.password;
    if (input.save !== false) {
      const same = ctx.vault.matching(host).find((e) => e.method === "password" && e.username === username);
      entryId = same
        ? ctx.vault.update(same.id, { password })!.id
        : ctx.vault.create({ site: host, username, password }).id;
    }
  }
  // The agent's own steps travel with its request; otherwise the steps that worked on this site last time.
  const kept = method === "password" && !tab.request?.steps ? ctx.vault.script(host) : null;
  const out = await ctx.tabs.login(
    tab.key,
    tab.id,
    method === "google"
      ? { site: host, method, username }
      : { site: host, username, password, ...(kept ? { steps: kept.steps, startUrl: kept.startUrl } : {}) },
  );
  if (out.status !== 200)
    return fail(out.status, String(out.body.error ?? "failed"), String(out.body.message ?? t().http.vault.fillFailed));
  if (entryId && (out.body.result === "submitted" || out.body.result === "google")) ctx.vault.used(entryId);
  return {
    ok: true,
    result: String(out.body.result ?? ""),
    ...(typeof out.body.error === "string" ? { error: out.body.error } : {}),
  };
}

/**
 * Signs in by itself when exactly one saved account fits the page an agent is
 * waiting on. Anything less certain (no account, several, or a second request
 * right after a sign-in that did not take) is left for the person to decide.
 * Until then the request is the vault's, not the person's: `ctx.vaultSigningIn`
 * says so, and the console and notifications do not ask the person for it.
 */
export function startVaultAutofill(
  ctx: AppContext,
  intervalMs = 2500,
  maxTries = 3,
): { stop(): void; tick(): Promise<void> } {
  const seen = new Set<string>();
  const reported = new Set<string>();
  /** tab:site -> automatic tries; the agent revises its steps between them, the person decides after. */
  const tries = new Map<string, number>();
  /** Requests the vault tried and could not sign in for: the person's now. */
  const handed = new Set<string>();
  let busy = false;
  const signingIn = (tab: TabRecord): boolean => {
    if (tab.request?.kind !== "login" || tab.holder !== "ai" || !ctx.vault) return false;
    const request = `${tab.id}:${tab.request.at}`;
    if (handed.has(request)) return false;
    const host = siteOfUrl(tab.url);
    if (!host || ctx.vault.matching(host).length !== 1) return false;
    // A request already taken counts its own try; a new one needs a try left.
    return seen.has(request) || (tries.get(`${tab.id}:${host}`) ?? 0) < maxTries;
  };
  ctx.vaultSigningIn = signingIn;
  const tick = async (): Promise<void> => {
    if (busy || !ctx.tabs || !ctx.vault || !ctx.tasks.hasRunning()) return;
    busy = true;
    try {
      for (const tab of await ctx.tabs.list()) {
        const report = tab.loginReport;
        if (report && !reported.has(`${tab.id}:${report.at}`)) {
          reported.add(`${tab.id}:${report.at}`);
          if (report.source !== "guess" || !report.ok) ctx.vault.noteLogin(report);
          if (report.ok) tries.delete(`${tab.id}:${report.site}`);
          ctx.log.info("vault sign-in reported", { site: report.site, ok: report.ok, source: report.source });
        }
        if (tab.request?.kind !== "login" || tab.holder !== "ai") continue;
        const request = `${tab.id}:${tab.request.at}`;
        if (seen.has(request)) continue;
        seen.add(request);
        const host = siteOfUrl(tab.url);
        const entries = host ? ctx.vault.matching(host) : [];
        const again = `${tab.id}:${host}`;
        if (entries.length !== 1 || (tries.get(again) ?? 0) >= maxTries) continue;
        tries.set(again, (tries.get(again) ?? 0) + 1);
        const out = await vaultLogin(ctx, tab, { entryId: entries[0]!.id });
        if (!out.ok) handed.add(request);
        ctx.log.info("vault sign-in", { site: host, result: out.ok ? out.result : out.error });
      }
    } catch (err) {
      ctx.log.debug("vault autofill pass failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return {
    tick,
    stop: () => {
      clearInterval(timer);
      if (ctx.vaultSigningIn === signingIn) ctx.vaultSigningIn = undefined;
    },
  };
}
