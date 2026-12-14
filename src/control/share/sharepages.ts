import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PageCollaborators } from "./data/collaborators.js";
import { RateLimits } from "./data/limits.js";
import type {
  Caller,
  Collaborator,
  PageIdentityOf,
  Permission,
  RecordSummary,
  TableSummary,
  Visitor,
} from "./data/model.js";
import { PageRecords } from "./data/records.js";
import { migrate } from "./data/schema.js";
import { PageTables } from "./data/tables.js";
import { PageTokens } from "./data/tokens.js";

/**
 * Sharepages' data: the tables a published page (a "sharepage", see share.ts) reads
 * and writes through the browser SDK, the sandbox CLI and the console.
 *
 * The model follows personalagent.example's data tables (permissions, record operations,
 * limits), scoped to one page instead of one account, so a page that misbehaves
 * or is abused never reaches another page's data. Everything lives in one SQLite
 * file beside the page snapshots in the central data directory: a visitor's read
 * or write never resolves, wakes or reaches an account's runtime or sandbox.
 *
 * Who may do what is decided by the caller: `owner` is the account itself (its
 * sandbox's share token, its console session, or an owner link's token);
 * a collaborator (someone else's agent holding a token the owner gave out for one
 * page) reads and writes every table like the owner but does not manage them;
 * everyone else is a visitor, held to the table's permission.
 *
 * A visitor may sign in to a page with their account on this deployment (share.ts):
 * after they allow it once (a grant), the page holds a visitor token that names them.
 * Signed-in visitors are who `signed-in` tables (everyone reads, each changes only
 * the records they wrote) and `per-user` tables (each has records of their own, under
 * their own keys) are for; every record keeps who wrote it first, which only the
 * owner sees.
 *
 * This class is the one object callers hold. The work is in `data/`: the schema and its
 * migrations (`schema.ts`), signed tokens and grants (`tokens.ts`), collaborators
 * (`collaborators.ts`), rate limits (`limits.ts`), tables (`tables.ts`) and records (`records.ts`).
 */

export {
  AI_LIMITS,
  COLLABORATORS_PER_PAGE,
  DATA_LIMITS,
  DataError,
  DECIDE_LIMITS,
  OWNER_LINK_MS,
  PERMISSIONS,
  RATE_LIMITS,
  RECORD_KEY,
  SANDBOX_SIGN_IN_MS,
  SANDBOX_TICKET_MS,
  TABLE_NAME,
  VISITOR_TOKEN_MS,
  type Caller,
  type Collaborator,
  type PageIdentityOf,
  type Permission,
  type RecordSummary,
  type TableSummary,
  type Visitor,
} from "./data/model.js";

export class SharepageData {
  readonly db: DatabaseSync;
  #tokens: PageTokens;
  #collaborators: PageCollaborators;
  #limits = new RateLimits();
  #tables: PageTables;
  #records: PageRecords;

  constructor(dataDir: string, identityOf?: PageIdentityOf) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dataDir, "sharepages.sqlite"));
    migrate(this.db, identityOf);
    this.#tokens = new PageTokens(this.db, dataDir);
    this.#collaborators = new PageCollaborators(this.db);
    this.#tables = new PageTables(this.db);
    this.#records = new PageRecords(this.db, this.#tables);
  }

  close(): void {
    this.db.close();
  }

  /** A deleted page takes its data, its collaborators and who signed in to it with it. */
  dropPage(userId: string, page: string): void {
    this.db.prepare("DELETE FROM cp_tables WHERE user_id=? AND page=?").run(userId, page);
    this.db.prepare("DELETE FROM cp_records WHERE user_id=? AND page=?").run(userId, page);
    this.db.prepare("DELETE FROM cp_collaborators WHERE user_id=? AND page=?").run(userId, page);
    this.db.prepare("DELETE FROM cp_grants WHERE user_id=? AND page=?").run(userId, page);
  }

  // ------------------------------------------------------------------ owner links, visitors, grants (data/tokens.ts)

  ownerToken(userId: string, page: string, now = Date.now()): string {
    return this.#tokens.ownerToken(userId, page, now);
  }
  isOwnerToken(token: string, userId: string, page: string, now = Date.now()): boolean {
    return this.#tokens.isOwnerToken(token, userId, page, now);
  }
  grant(userId: string, page: string, visitor: Visitor, accountId: string, now = Date.now()): void {
    this.#tokens.grant(userId, page, visitor, accountId, now);
  }
  accountOf(userId: string, page: string, visitorId: string): string | null {
    return this.#tokens.accountOf(userId, page, visitorId);
  }
  granted(userId: string, page: string, visitorId: string): boolean {
    return this.#tokens.granted(userId, page, visitorId);
  }
  revokeGrant(userId: string, page: string, visitorId: string): boolean {
    return this.#tokens.revokeGrant(userId, page, visitorId);
  }
  visitorToken(userId: string, page: string, visitor: Visitor, now = Date.now()): string {
    return this.#tokens.visitorToken(userId, page, visitor, now);
  }
  sandboxToken(userId: string, kind: "ticket" | "cookie", now = Date.now()): string {
    return this.#tokens.sandboxToken(userId, kind, now);
  }
  sandboxAccount(token: string, kind: "ticket" | "cookie", now = Date.now()): string | null {
    return this.#tokens.sandboxAccount(token, kind, now);
  }
  isVisitorToken(token: string): boolean {
    return this.#tokens.isVisitorToken(token);
  }
  visitorOf(token: string, userId: string, page: string, now = Date.now()): Visitor | null {
    return this.#tokens.visitorOf(token, userId, page, now);
  }
  visitors(userId: string, page: string): Array<Visitor & { grantedAt: number; lastSeenAt: number | null }> {
    return this.#tokens.visitors(userId, page);
  }

  // ------------------------------------------------------------------ collaborators (data/collaborators.ts)

  addCollaborator(userId: string, page: string, label: unknown): Collaborator & { token: string } {
    return this.#collaborators.add(userId, page, label);
  }
  collaborators(userId: string, page: string): Collaborator[] {
    return this.#collaborators.list(userId, page);
  }
  collaboratorCounts(userId: string): Map<string, number> {
    return this.#collaborators.counts(userId);
  }
  removeCollaborator(userId: string, page: string, id: string): boolean {
    return this.#collaborators.remove(userId, page, id);
  }
  collaboratorOf(token: string, userId: string, page: string, now = Date.now()): Collaborator | null {
    return this.#collaborators.of(token, userId, page, now);
  }

  // ------------------------------------------------------------------ rate limits (data/limits.ts)

  allow(ip: string, userId: string, page: string, kind: "reads" | "writes", now = Date.now()): boolean {
    return this.#limits.allow(ip, userId, page, kind, now);
  }
  allowAi(visitorId: string, userId: string, page: string, now = Date.now()): boolean {
    return this.#limits.allowAi(visitorId, userId, page, now);
  }
  allowDecide(visitorId: string, userId: string, page: string, now = Date.now()): boolean {
    return this.#limits.allowDecide(visitorId, userId, page, now);
  }

  // ------------------------------------------------------------------ tables (data/tables.ts)

  tables(userId: string, page: string): TableSummary[] {
    return this.#tables.list(userId, page);
  }
  overview(userId: string): Map<string, TableSummary[]> {
    return this.#tables.overview(userId);
  }
  createTable(userId: string, page: string, name: string, permission: unknown = "private"): TableSummary {
    return this.#tables.create(userId, page, name, permission);
  }
  setPermission(userId: string, page: string, name: string, permission: unknown): TableSummary {
    return this.#tables.setPermission(userId, page, name, permission);
  }
  dropTable(userId: string, page: string, name: string): boolean {
    return this.#tables.drop(userId, page, name);
  }

  // ------------------------------------------------------------------ records (data/records.ts)

  list(
    userId: string,
    page: string,
    table: string,
    caller: Caller,
    opts: { limit?: unknown; after?: unknown } = {},
  ): { records: RecordSummary[]; nextCursor: string | null } {
    return this.#records.list(userId, page, table, caller, opts);
  }
  get(userId: string, page: string, table: string, key: string, caller: Caller): RecordSummary {
    return this.#records.get(userId, page, table, key, caller);
  }
  put(userId: string, page: string, table: string, key: string, value: unknown, caller: Caller): RecordSummary {
    return this.#records.put(userId, page, table, key, value, caller);
  }
  post(userId: string, page: string, table: string, value: unknown, caller: Caller): RecordSummary {
    return this.#records.post(userId, page, table, value, caller);
  }
  patch(userId: string, page: string, table: string, key: string, value: unknown, caller: Caller): RecordSummary {
    return this.#records.patch(userId, page, table, key, value, caller);
  }
  incr(
    userId: string,
    page: string,
    table: string,
    key: string,
    field: unknown,
    by: unknown,
    caller: Caller,
  ): RecordSummary {
    return this.#records.incr(userId, page, table, key, field, by, caller);
  }
  remove(userId: string, page: string, table: string, key: string, caller: Caller): boolean {
    return this.#records.remove(userId, page, table, key, caller);
  }
  exportTable(
    userId: string,
    page: string,
    table: string,
  ): { table: string; permission: Permission; records: Record<string, unknown> } {
    return this.#records.exportTable(userId, page, table);
  }
  importTable(userId: string, page: string, table: string, records: unknown): { imported: number } {
    return this.#records.importTable(userId, page, table, records);
  }
}
