import fs from "node:fs";
import path from "node:path";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  OWNER_LINK_MS,
  SANDBOX_PREFIX,
  SANDBOX_SIGN_IN_MS,
  SANDBOX_TICKET_MS,
  VISITOR_PREFIX,
  VISITOR_TOKEN_MS,
  type Visitor,
} from "./model.js";

/**
 * The tokens this deployment signs for its pages (owner links, signed-in visitors, the account's own
 * sandbox browser) and the grants a visitor token stands on. All three kinds are signed with one key
 * kept beside the database; each is signed apart, so none passes for another.
 */
export class PageTokens {
  #key: Buffer;

  constructor(
    private readonly db: DatabaseSync,
    dataDir: string,
  ) {
    // Owner links are signed with a key of this deployment's own; it never leaves the host.
    const keyFile = path.join(dataDir, "sharepages-key");
    try {
      this.#key = Buffer.from(fs.readFileSync(keyFile, "utf8").trim(), "hex");
    } catch {
      const key = randomBytes(32).toString("hex");
      fs.writeFileSync(keyFile, key, { mode: 0o600, flag: "wx" });
      this.#key = Buffer.from(key, "hex");
    }
  }

  // ------------------------------------------------------------------ owner links

  /** A token that makes its holder the owner of one page, for a while. */
  ownerToken(userId: string, page: string, now = Date.now()): string {
    const body = Buffer.from(JSON.stringify({ u: userId, p: page, e: now + OWNER_LINK_MS })).toString("base64url");
    return `${body}.${createHmac("sha256", this.#key).update(body).digest("base64url")}`;
  }

  /** Whether a token is a live owner token for exactly this account's page. */
  isOwnerToken(token: string, userId: string, page: string, now = Date.now()): boolean {
    const [body, sig] = token.split(".");
    if (!body || !sig || token.length > 600 || token.startsWith(VISITOR_PREFIX)) return false;
    const expected = createHmac("sha256", this.#key).update(body).digest();
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    try {
      const claim = JSON.parse(Buffer.from(body, "base64url").toString()) as { u?: unknown; p?: unknown; e?: unknown };
      return claim.u === userId && claim.p === page && typeof claim.e === "number" && claim.e > now;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ grants

  /**
   * A visitor allowed a page to know who they are (and to use their AI): in force until they sign
   * out of it. Who they are stays on record after that, so the owner still knows whose records are whose.
   */
  grant(userId: string, page: string, visitor: Visitor, accountId: string, now = Date.now()): void {
    this.db
      .prepare(
        "INSERT INTO cp_grants (user_id,page,visitor_id,name,email,granted_at,last_seen_at,active,account_id) VALUES (?,?,?,?,NULL,?,?,1,?) ON CONFLICT(user_id,page,visitor_id) DO UPDATE SET name=excluded.name, email=NULL, granted_at=excluded.granted_at, last_seen_at=excluded.last_seen_at, active=1, account_id=excluded.account_id",
      )
      .run(userId, page, visitor.id, visitor.name, now, now, accountId);
  }

  /** The account a page's visitor signed in with (for their own AI and usage); never told to the page. */
  accountOf(userId: string, page: string, visitorId: string): string | null {
    return (
      (
        this.db
          .prepare("SELECT account_id FROM cp_grants WHERE user_id=? AND page=? AND visitor_id=? AND active=1")
          .get(userId, page, visitorId) as { account_id: string | null } | undefined
      )?.account_id ?? null
    );
  }

  granted(userId: string, page: string, visitorId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM cp_grants WHERE user_id=? AND page=? AND visitor_id=? AND active=1")
      .get(userId, page, visitorId);
  }

  /** Signing out of a page: its tokens stop working and the next sign-in asks again. */
  revokeGrant(userId: string, page: string, visitorId: string): boolean {
    return (
      this.db
        .prepare("UPDATE cp_grants SET active=0 WHERE user_id=? AND page=? AND visitor_id=? AND active=1")
        .run(userId, page, visitorId).changes > 0
    );
  }

  /** The people signed in to a page, most recent first: who the owner's per-user records belong to. */
  visitors(userId: string, page: string): Array<Visitor & { grantedAt: number; lastSeenAt: number | null }> {
    return (
      this.db
        .prepare(
          "SELECT visitor_id,name,granted_at,last_seen_at FROM cp_grants WHERE user_id=? AND page=? ORDER BY COALESCE(last_seen_at,granted_at) DESC",
        )
        .all(userId, page) as Array<{
        visitor_id: string;
        name: string;
        granted_at: number;
        last_seen_at: number | null;
      }>
    ).map((r) => ({ id: r.visitor_id, name: r.name, grantedAt: r.granted_at, lastSeenAt: r.last_seen_at }));
  }

  /** A deleted page's grants; the caller holds the transaction. */
  drop(userId: string, page: string): void {
    this.db.prepare("DELETE FROM cp_grants WHERE user_id=? AND page=?").run(userId, page);
  }

  // ------------------------------------------------------------------ visitor tokens

  /** A token naming a signed-in visitor on one page, signed apart from owner links (they never pass for one another). */
  visitorToken(userId: string, page: string, visitor: Visitor, now = Date.now()): string {
    // The page can read this body (the SDK does): it names the visitor only as the page may know them, and
    // the page's account only through the signature, so no account id is in it.
    const body = Buffer.from(
      JSON.stringify({ v: visitor.id, n: visitor.name, p: page, e: now + VISITOR_TOKEN_MS }),
    ).toString("base64url");
    return `${VISITOR_PREFIX}${body}.${this.#visitorSignature(body, userId).toString("base64url")}`;
  }

  #visitorSignature(body: string, userId: string): Buffer {
    return createHmac("sha256", this.#key).update(`${VISITOR_PREFIX}${body}\u0000${userId}`).digest();
  }

  isVisitorToken(token: string): boolean {
    return token.startsWith(VISITOR_PREFIX);
  }

  /** The visitor a token names, if it is a live visitor token for exactly this page and they have not signed out since. */
  visitorOf(token: string, userId: string, page: string, now = Date.now()): Visitor | null {
    if (!token.startsWith(VISITOR_PREFIX) || token.length > 1200) return null;
    const [body, sig] = token.slice(VISITOR_PREFIX.length).split(".");
    if (!body || !sig) return null;
    const expected = this.#visitorSignature(body, userId);
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    let claim: { v?: unknown; n?: unknown; p?: unknown; e?: unknown };
    try {
      claim = JSON.parse(Buffer.from(body, "base64url").toString()) as typeof claim;
    } catch {
      return null;
    }
    if (claim.p !== page || typeof claim.e !== "number" || claim.e <= now || typeof claim.v !== "string") return null;
    const row = this.db
      .prepare("SELECT name,last_seen_at FROM cp_grants WHERE user_id=? AND page=? AND visitor_id=? AND active=1")
      .get(userId, page, claim.v) as { name: string; last_seen_at: number | null } | undefined;
    if (!row) return null;
    if (!row.last_seen_at || now - row.last_seen_at > 60_000)
      this.db
        .prepare("UPDATE cp_grants SET last_seen_at=? WHERE user_id=? AND page=? AND visitor_id=?")
        .run(now, userId, page, claim.v);
    return { id: claim.v, name: row.name };
  }

  // ------------------------------------------------------------------ sandbox browser

  /**
   * The sandbox browser's sign-in as its own account: `ticket` for the link the sandbox opens (minutes),
   * `cookie` for what the console keeps in that browser (weeks). Neither passes for the other or for a visitor token.
   */
  sandboxToken(userId: string, kind: "ticket" | "cookie", now = Date.now()): string {
    const body = Buffer.from(
      JSON.stringify({ k: kind, u: userId, e: now + (kind === "ticket" ? SANDBOX_TICKET_MS : SANDBOX_SIGN_IN_MS) }),
    ).toString("base64url");
    return `${SANDBOX_PREFIX}${body}.${createHmac("sha256", this.#key)
      .update(SANDBOX_PREFIX + body)
      .digest("base64url")}`;
  }

  /** The account a live sandbox token of this kind names, or null. */
  sandboxAccount(token: string, kind: "ticket" | "cookie", now = Date.now()): string | null {
    if (!token.startsWith(SANDBOX_PREFIX) || token.length > 600) return null;
    const [body, sig] = token.slice(SANDBOX_PREFIX.length).split(".");
    if (!body || !sig) return null;
    const expected = createHmac("sha256", this.#key)
      .update(SANDBOX_PREFIX + body)
      .digest();
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const claim = JSON.parse(Buffer.from(body, "base64url").toString()) as { k?: unknown; u?: unknown; e?: unknown };
      return claim.k === kind && typeof claim.u === "string" && typeof claim.e === "number" && claim.e > now
        ? claim.u
        : null;
    } catch {
      return null;
    }
  }
}
