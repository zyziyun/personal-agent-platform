import type { DatabaseSync } from "node:sqlite";
import {
  DATA_LIMITS,
  DataError,
  PERMISSIONS,
  TABLE_NAME,
  type Permission,
  type TableRow,
  type TableSummary,
} from "./model.js";

/** A page's tables: their names, permissions and counters (the records are in `records.ts`). */
export class PageTables {
  constructor(private readonly db: DatabaseSync) {}

  row(userId: string, page: string, name: string): TableRow | undefined {
    return this.db.prepare("SELECT * FROM cp_tables WHERE user_id=? AND page=? AND name=?").get(userId, page, name) as
      TableRow | undefined;
  }

  #summary(t: TableRow): TableSummary {
    return {
      name: t.name,
      permission: t.permission,
      records: t.records,
      bytes: t.bytes,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    };
  }

  list(userId: string, page: string): TableSummary[] {
    return (
      this.db
        .prepare("SELECT * FROM cp_tables WHERE user_id=? AND page=? ORDER BY name")
        .all(userId, page) as TableRow[]
    ).map((t) => this.#summary(t));
  }

  /** Every page of the account that has tables, with them: what the console and the executor are told about. */
  overview(userId: string): Map<string, TableSummary[]> {
    const out = new Map<string, TableSummary[]>();
    for (const t of this.db
      .prepare("SELECT page, * FROM cp_tables WHERE user_id=? ORDER BY page, name")
      .all(userId) as Array<TableRow & { page: string }>) {
      out.set(t.page, [...(out.get(t.page) ?? []), this.#summary(t)]);
    }
    return out;
  }

  create(userId: string, page: string, name: string, permission: unknown = "private"): TableSummary {
    if (!TABLE_NAME.test(name))
      throw new DataError(
        400,
        "INVALID_TABLE",
        "Table names are 2-64 lowercase letters, digits, - or _, starting and ending with a letter or digit",
      );
    if (!PERMISSIONS.includes(permission as Permission))
      throw new DataError(400, "INVALID_PERMISSION", `permission must be one of ${PERMISSIONS.join(", ")}`);
    if (this.row(userId, page, name)) throw new DataError(409, "TABLE_EXISTS", `Table ${name} already exists`);
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM cp_tables WHERE user_id=? AND page=?").get(userId, page) as {
        n: number;
      }
    ).n;
    if (count >= DATA_LIMITS.tablesPerPage)
      throw new DataError(409, "TOO_MANY_TABLES", `A page can have at most ${DATA_LIMITS.tablesPerPage} tables`);
    const now = Date.now();
    this.db
      .prepare("INSERT INTO cp_tables (user_id,page,name,permission,created_at,updated_at) VALUES (?,?,?,?,?,?)")
      .run(userId, page, name, permission as string, now, now);
    return this.#summary(this.row(userId, page, name)!);
  }

  setPermission(userId: string, page: string, name: string, permission: unknown): TableSummary {
    if (!PERMISSIONS.includes(permission as Permission))
      throw new DataError(400, "INVALID_PERMISSION", `permission must be one of ${PERMISSIONS.join(", ")}`);
    if (!this.row(userId, page, name)) throw new DataError(404, "TABLE_NOT_FOUND", `Table ${name} does not exist`);
    this.db
      .prepare("UPDATE cp_tables SET permission=? WHERE user_id=? AND page=? AND name=?")
      .run(permission as string, userId, page, name);
    return this.#summary(this.row(userId, page, name)!);
  }

  dropTable(userId: string, page: string, name: string): boolean {
    this.db.exec("BEGIN");
    try {
      const gone =
        this.db.prepare("DELETE FROM cp_tables WHERE user_id=? AND page=? AND name=?").run(userId, page, name).changes >
        0;
      this.db.prepare("DELETE FROM cp_records WHERE user_id=? AND page=? AND tbl=?").run(userId, page, name);
      this.db.exec("COMMIT");
      return gone;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** A deleted page's tables; the caller holds the transaction. */
  drop(userId: string, page: string): void {
    this.db.prepare("DELETE FROM cp_tables WHERE user_id=? AND page=?").run(userId, page);
  }
}
