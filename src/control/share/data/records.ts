import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DATA_LIMITS,
  DataError,
  RECORD_COLUMNS,
  RECORD_KEY,
  SIGNED_IN,
  TABLE_NAME,
  deepMerge,
  depthOf,
  isObject,
  type Caller,
  type Permission,
  type RecordRow,
  type RecordSummary,
  type TableRow,
  type Visitor,
} from "./model.js";
import type { PageTables } from "./tables.js";

/** A page's records: who may read and write which table, and every write path with its quotas. */
export class PageRecords {
  constructor(
    private readonly db: DatabaseSync,
    private readonly tables: PageTables,
  ) {}

  /**
   * The table a caller may use, or the reason not. A private table is invisible to a
   * visitor (it reads as missing, as on personalagent.example); the owner writing to a table
   * that does not exist yet creates it, private. A `signed-in` or `per-user` table
   * asks an anonymous visitor to sign in first.
   */
  #access(userId: string, page: string, name: string, caller: Caller, write: boolean): TableRow {
    if (!TABLE_NAME.test(name)) throw new DataError(400, "INVALID_TABLE", "Invalid table name");
    let t = this.tables.row(userId, page, name);
    if (!t && caller.owner && write) {
      this.tables.create(userId, page, name, "private");
      t = this.tables.row(userId, page, name);
    }
    if (!t || (!caller.owner && t.permission === "private"))
      throw new DataError(404, "TABLE_NOT_FOUND", `Table ${name} does not exist`);
    if (!caller.owner && SIGNED_IN.has(t.permission) && !caller.visitor)
      throw new DataError(401, "SIGN_IN_REQUIRED", `Sign in to use table ${name}`);
    if (write && !caller.owner && t.permission === "read-public")
      throw new DataError(403, "PERMISSION_DENIED", `Table ${name} is read-only for visitors`);
    return t;
  }

  /** On a `per-user` table a signed-in visitor's keys are their own: stored under their id, which they never see. */
  #prefix(t: TableRow, caller: Caller): string {
    return !caller.owner && t.permission === "per-user" && caller.visitor ? `${caller.visitor.id}.` : "";
  }

  #stored(t: TableRow, caller: Caller, key: string): string {
    this.#checkKey(key);
    const stored = this.#prefix(t, caller) + key;
    if (!RECORD_KEY.test(stored)) throw new DataError(400, "INVALID_KEY", "The key is too long");
    return stored;
  }

  /** On a `signed-in` table a visitor changes only the records they wrote. */
  #mayChange(t: TableRow, caller: Caller, old: RecordRow | undefined): void {
    if (!caller.owner && t.permission === "signed-in" && old && old.author !== caller.visitor?.id) {
      throw new DataError(403, "NOT_YOURS", "Only the person who wrote this record can change or delete it");
    }
  }

  /** A record as the caller sees it: a visitor its own key and whether they wrote it, the owner who did. */
  #reader(t: TableRow, caller: Caller): (r: RecordRow) => RecordSummary {
    const prefix = this.#prefix(t, caller);
    const people = new Map<string, Visitor>();
    const by = (id: string): Visitor => {
      let who = people.get(id);
      if (!who) {
        const row = this.db
          .prepare("SELECT name FROM cp_grants WHERE user_id=? AND page=? AND visitor_id=?")
          .get(t.user_id, t.page, id) as { name: string } | undefined;
        who = { id, name: row?.name ?? id };
        people.set(id, who);
      }
      return who;
    };
    return (r) => ({
      key: prefix ? r.key.slice(prefix.length) : r.key,
      value: JSON.parse(r.value) as unknown,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      ...(caller.owner
        ? r.author
          ? { by: by(r.author) }
          : {}
        : caller.visitor
          ? { mine: r.author === caller.visitor.id }
          : {}),
    });
  }

  #encode(value: unknown): string {
    if (value === undefined) throw new DataError(400, "MISSING_VALUE", "value is required");
    if (depthOf(value) > DATA_LIMITS.depth)
      throw new DataError(400, "VALUE_TOO_DEEP", `Values nest at most ${DATA_LIMITS.depth} levels`);
    const text = JSON.stringify(value);
    if (Buffer.byteLength(text) > DATA_LIMITS.valueBytes)
      throw new DataError(413, "VALUE_TOO_LARGE", `A record holds at most ${DATA_LIMITS.valueBytes / 1024} KB`);
    return text;
  }

  #get(userId: string, page: string, table: string, key: string): RecordRow | undefined {
    return this.db
      .prepare(`SELECT ${RECORD_COLUMNS} FROM cp_records WHERE user_id=? AND page=? AND tbl=? AND key=?`)
      .get(userId, page, table, key) as RecordRow | undefined;
  }

  list(
    userId: string,
    page: string,
    table: string,
    caller: Caller,
    opts: { limit?: unknown; after?: unknown } = {},
  ): { records: RecordSummary[]; nextCursor: string | null } {
    const t = this.#access(userId, page, table, caller, false);
    const prefix = this.#prefix(t, caller);
    const limit = Math.min(
      Math.max(Math.trunc(Number(opts.limit) || DATA_LIMITS.pageSize), 1),
      DATA_LIMITS.maxPageSize,
    );
    let afterSeq = 0;
    if (typeof opts.after === "string" && opts.after) {
      const from = RECORD_KEY.test(prefix + opts.after)
        ? this.#get(userId, page, table, prefix + opts.after)
        : undefined;
      if (!from) throw new DataError(400, "INVALID_CURSOR", "The cursor record no longer exists");
      afterSeq = from.seq;
    }
    const rows = this.db
      .prepare(
        `SELECT ${RECORD_COLUMNS} FROM cp_records WHERE user_id=? AND page=? AND tbl=? AND seq>? AND substr(key,1,?)=? ORDER BY seq LIMIT ?`,
      )
      .all(userId, page, table, afterSeq, prefix.length, prefix, limit + 1) as RecordRow[];
    const records = rows.slice(0, limit).map(this.#reader(t, caller));
    return { records, nextCursor: rows.length > limit ? records.at(-1)!.key : null };
  }

  get(userId: string, page: string, table: string, key: string, caller: Caller): RecordSummary {
    const t = this.#access(userId, page, table, caller, false);
    const stored = this.#prefix(t, caller) + key;
    const row = RECORD_KEY.test(key) && RECORD_KEY.test(stored) ? this.#get(userId, page, table, stored) : undefined;
    if (!row) throw new DataError(404, "RECORD_NOT_FOUND", `No record ${key}`);
    return this.#reader(t, caller)(row);
  }

  /**
   * Write one record (whole): every write path ends here, inside a transaction, with the quotas checked.
   * A new record keeps who wrote it (a signed-in visitor); later writes do not change that.
   */
  #write(userId: string, page: string, t: TableRow, key: string, text: string, caller: Caller): RecordSummary {
    const table = t.name;
    const now = Date.now();
    const bytes = Buffer.byteLength(text) + Buffer.byteLength(key);
    const old = this.#get(userId, page, table, key);
    this.#mayChange(t, caller, old);
    const current = this.tables.row(userId, page, table)!;
    if (!old && current.records >= DATA_LIMITS.recordsPerTable)
      throw new DataError(409, "TABLE_FULL", `A table holds at most ${DATA_LIMITS.recordsPerTable} records`);
    const used = (
      this.db.prepare("SELECT COALESCE(SUM(bytes),0) AS n FROM cp_tables WHERE user_id=?").get(userId) as { n: number }
    ).n;
    if (used - (old?.bytes ?? 0) + bytes > DATA_LIMITS.accountBytes)
      throw new DataError(
        413,
        "QUOTA_EXCEEDED",
        `An account's sharepage data holds at most ${DATA_LIMITS.accountBytes / 1024 / 1024} MB`,
      );
    if (old) {
      this.db
        .prepare("UPDATE cp_records SET value=?, bytes=?, updated_at=? WHERE user_id=? AND page=? AND tbl=? AND key=?")
        .run(text, bytes, now, userId, page, table, key);
      this.db
        .prepare("UPDATE cp_tables SET bytes=bytes+?, updated_at=? WHERE user_id=? AND page=? AND name=?")
        .run(bytes - old.bytes, now, userId, page, table);
    } else {
      this.db
        .prepare(
          "INSERT INTO cp_records (user_id,page,tbl,key,value,bytes,seq,created_at,updated_at,author) VALUES (?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          userId,
          page,
          table,
          key,
          text,
          bytes,
          current.seq + 1,
          now,
          now,
          caller.owner ? null : (caller.visitor?.id ?? null),
        );
      this.db
        .prepare(
          "UPDATE cp_tables SET records=records+1, bytes=bytes+?, seq=seq+1, updated_at=? WHERE user_id=? AND page=? AND name=?",
        )
        .run(bytes, now, userId, page, table);
    }
    return this.#reader(t, caller)(this.#get(userId, page, table, key)!);
  }

  #tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  #checkKey(key: string): void {
    if (!RECORD_KEY.test(key))
      throw new DataError(
        400,
        "INVALID_KEY",
        "Keys are 1-128 letters, digits, . _ or -, starting and ending with a letter or digit",
      );
  }

  put(userId: string, page: string, table: string, key: string, value: unknown, caller: Caller): RecordSummary {
    this.#checkKey(key);
    const text = this.#encode(value);
    return this.#tx(() => {
      const t = this.#access(userId, page, table, caller, true);
      return this.#write(userId, page, t, this.#stored(t, caller, key), text, caller);
    });
  }

  post(userId: string, page: string, table: string, value: unknown, caller: Caller): RecordSummary {
    return this.put(
      userId,
      page,
      table,
      `rec_${randomBytes(6)
        .toString("base64url")
        .replace(/^[-_]|[-_]$/g, "x")}`,
      value,
      caller,
    );
  }

  patch(userId: string, page: string, table: string, key: string, value: unknown, caller: Caller): RecordSummary {
    this.#checkKey(key);
    if (!isObject(value)) throw new DataError(400, "PATCH_NOT_OBJECT", "A patch must be an object");
    return this.#tx(() => {
      const t = this.#access(userId, page, table, caller, true);
      const stored = this.#stored(t, caller, key);
      const old = this.#get(userId, page, table, stored);
      if (!old) throw new DataError(404, "RECORD_NOT_FOUND", `No record ${key}`);
      const base = JSON.parse(old.value) as unknown;
      if (!isObject(base)) throw new DataError(400, "PATCH_NOT_OBJECT", "The stored value is not an object");
      return this.#write(userId, page, t, stored, this.#encode(deepMerge(base, value)), caller);
    });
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
    this.#checkKey(key);
    const step = by === undefined ? 1 : Number(by);
    if (typeof field !== "string" || !field || field.length > 128 || !Number.isFinite(step))
      throw new DataError(400, "INVALID_INCR", "incr needs a field name and a finite number");
    return this.#tx(() => {
      const t = this.#access(userId, page, table, caller, true);
      const stored = this.#stored(t, caller, key);
      const old = this.#get(userId, page, table, stored);
      const base = old ? (JSON.parse(old.value) as unknown) : {};
      if (!isObject(base)) throw new DataError(400, "INCR_NOT_OBJECT", "The stored value is not an object");
      const current = base[field] ?? 0;
      if (typeof current !== "number")
        throw new DataError(400, "INCR_FIELD_NOT_NUMBER", `Field ${field} is not a number`);
      return this.#write(userId, page, t, stored, this.#encode({ ...base, [field]: current + step }), caller);
    });
  }

  remove(userId: string, page: string, table: string, key: string, caller: Caller): boolean {
    this.#checkKey(key);
    return this.#tx(() => {
      const t = this.#access(userId, page, table, caller, true);
      const stored = this.#stored(t, caller, key);
      const old = this.#get(userId, page, table, stored);
      if (!old) return false;
      this.#mayChange(t, caller, old);
      this.db
        .prepare("DELETE FROM cp_records WHERE user_id=? AND page=? AND tbl=? AND key=?")
        .run(userId, page, table, stored);
      this.db
        .prepare(
          "UPDATE cp_tables SET records=records-1, bytes=bytes-?, updated_at=? WHERE user_id=? AND page=? AND name=?",
        )
        .run(old.bytes, Date.now(), userId, page, table);
      return true;
    });
  }

  /** The whole table as `{key: value}`, in insertion order (owner only). */
  exportTable(
    userId: string,
    page: string,
    table: string,
  ): { table: string; permission: Permission; records: Record<string, unknown> } {
    const t = this.#access(userId, page, table, { owner: true }, false);
    const records: Record<string, unknown> = {};
    for (const r of this.db
      .prepare("SELECT key,value FROM cp_records WHERE user_id=? AND page=? AND tbl=? ORDER BY seq")
      .all(userId, page, table) as Array<{ key: string; value: string }>) {
      records[r.key] = JSON.parse(r.value);
    }
    return { table, permission: t.permission, records };
  }

  /** A deleted page's records; the caller holds the transaction. */
  drop(userId: string, page: string): void {
    this.db.prepare("DELETE FROM cp_records WHERE user_id=? AND page=?").run(userId, page);
  }

  /** Upsert many records at once, all or nothing (owner only). */
  importTable(userId: string, page: string, table: string, records: unknown): { imported: number } {
    if (!isObject(records)) throw new DataError(400, "INVALID_IMPORT", "records must be an object of key: value");
    const entries = Object.entries(records);
    for (const [key] of entries) this.#checkKey(key);
    const encoded = entries.map(([key, value]) => [key, this.#encode(value)] as const);
    return this.#tx(() => {
      this.#access(userId, page, table, { owner: true }, true);
      const t = this.tables.row(userId, page, table)!;
      for (const [key, text] of encoded) this.#write(userId, page, t, key, text, { owner: true });
      return { imported: encoded.length };
    });
  }
}
