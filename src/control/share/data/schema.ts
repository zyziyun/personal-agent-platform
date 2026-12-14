import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { t } from "../../i18n/index.js";
import type { PageIdentityOf, Visitor } from "./model.js";

/** The sharepage tables in one SQLite file, and the two migrations made after pages had data. */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cp_tables (
  user_id TEXT NOT NULL, page TEXT NOT NULL, name TEXT NOT NULL,
  permission TEXT NOT NULL, records INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, page, name)
);
CREATE TABLE IF NOT EXISTS cp_records (
  user_id TEXT NOT NULL, page TEXT NOT NULL, tbl TEXT NOT NULL, key TEXT NOT NULL,
  value TEXT NOT NULL, bytes INTEGER NOT NULL, seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, page, tbl, key)
);
CREATE INDEX IF NOT EXISTS cp_records_order ON cp_records (user_id, page, tbl, seq);
CREATE TABLE IF NOT EXISTS cp_collaborators (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, page TEXT NOT NULL, label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS cp_collaborators_page ON cp_collaborators (user_id, page);
CREATE TABLE IF NOT EXISTS cp_grants (
  user_id TEXT NOT NULL, page TEXT NOT NULL, visitor_id TEXT NOT NULL, name TEXT NOT NULL, email TEXT,
  granted_at INTEGER NOT NULL, last_seen_at INTEGER, active INTEGER NOT NULL DEFAULT 1, account_id TEXT,
  PRIMARY KEY (user_id, page, visitor_id)
);
`;

/** Creates the tables and brings an older file up to date. */
export function migrate(db: DatabaseSync, identityOf?: PageIdentityOf): void {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
  db.exec(SCHEMA);
  // Who wrote a record first (a signed-in visitor), added after pages had data.
  if (
    !(db.prepare("PRAGMA table_info(cp_records)").all() as Array<{ name: string }>).some((c) => c.name === "author")
  ) {
    db.exec("ALTER TABLE cp_records ADD COLUMN author TEXT");
  }
  if (
    !(db.prepare("PRAGMA table_info(cp_grants)").all() as Array<{ name: string }>).some((c) => c.name === "account_id")
  )
    publicVisitors(db, identityOf);
}

/**
 * Grants, record authors and per-user keys once named the visitor by their account id (and kept
 * their email). From now on a page knows a visitor only by their public id: every place the old id
 * was stored for a page (grants, authors, per-user key prefixes, keys and string values equal to it,
 * which a page kept from `cp.user.id`) takes the public id instead, emails are dropped and names
 * become nicknames. The account id stays only in `cp_grants.account_id`. Runs once, in one transaction.
 */
function publicVisitors(db: DatabaseSync, identityOf?: PageIdentityOf): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec("ALTER TABLE cp_grants ADD COLUMN account_id TEXT");
    const ids = new Map<string, Visitor>();
    const grants = db.prepare("SELECT DISTINCT user_id, page, visitor_id FROM cp_grants").all() as Array<{
      user_id: string;
      page: string;
      visitor_id: string;
    }>;
    for (const g of grants) {
      let who = ids.get(g.visitor_id);
      // An account deleted since still gets an id of its own, so its records stay apart from everyone else's.
      if (!who) {
        const id = randomUUID();
        who = identityOf?.(g.visitor_id) ?? { id, name: t().http.profile.anonymous(id.slice(0, 4).toUpperCase()) };
        ids.set(g.visitor_id, who);
      }
      const old = g.visitor_id,
        scope = [g.user_id, g.page];
      db.prepare(
        "UPDATE cp_grants SET account_id=?, visitor_id=?, name=?, email=NULL WHERE user_id=? AND page=? AND visitor_id=?",
      ).run(old, who.id, who.name, ...scope, old);
      db.prepare("UPDATE cp_records SET author=? WHERE user_id=? AND page=? AND author=?").run(who.id, ...scope, old);
      db.prepare(
        "UPDATE cp_records SET key=?||substr(key,?) WHERE user_id=? AND page=? AND (key=? OR substr(key,1,?)=?)",
      ).run(who.id, old.length + 1, ...scope, old, old.length + 1, `${old}.`);
      db.prepare("UPDATE cp_records SET value=replace(value,?,?) WHERE user_id=? AND page=? AND instr(value,?)>0").run(
        JSON.stringify(old),
        JSON.stringify(who.id),
        ...scope,
        JSON.stringify(old),
      );
    }
    db.exec("UPDATE cp_grants SET email=NULL");
    db.exec("UPDATE cp_records SET bytes=length(CAST(value AS BLOB))");
    db.exec(
      "UPDATE cp_tables SET bytes=(SELECT COALESCE(SUM(r.bytes),0) FROM cp_records r WHERE r.user_id=cp_tables.user_id AND r.page=cp_tables.page AND r.tbl=cp_tables.name)",
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
