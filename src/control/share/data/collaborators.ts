import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { COLLABORATOR_TOKEN, COLLABORATORS_PER_PAGE, DataError, hashToken, type Collaborator } from "./model.js";

/** The tokens a page's owner gives out to other people's agents, kept as their hash. */
export class PageCollaborators {
  constructor(private readonly db: DatabaseSync) {}

  /**
   * A token for someone else's agent to maintain one page: its files and its data, never deleting
   * the page or managing its tables. Shown once; only its hash is kept. It lasts until removed.
   */
  add(userId: string, page: string, label: unknown): Collaborator & { token: string } {
    const name =
      typeof label === "string"
        ? label
            .trim()
            .replace(/[\u0000-\u001f\u007f]/g, " ")
            .slice(0, 80)
        : "";
    if (!name) throw new DataError(400, "INVALID_LABEL", "Name the collaborator (whose agent gets the token)");
    const count = (
      this.db.prepare("SELECT COUNT(*) AS n FROM cp_collaborators WHERE user_id=? AND page=?").get(userId, page) as {
        n: number;
      }
    ).n;
    if (count >= COLLABORATORS_PER_PAGE)
      throw new DataError(
        409,
        "TOO_MANY_COLLABORATORS",
        `A page can have at most ${COLLABORATORS_PER_PAGE} collaborators`,
      );
    const id = randomBytes(6).toString("hex");
    const token = `cpc_${randomBytes(32).toString("base64url")}`;
    const now = Date.now();
    this.db
      .prepare("INSERT INTO cp_collaborators (id,user_id,page,label,token_hash,created_at) VALUES (?,?,?,?,?,?)")
      .run(id, userId, page, name, hashToken(token), now);
    return { id, label: name, createdAt: now, lastUsedAt: null, token };
  }

  list(userId: string, page: string): Collaborator[] {
    return (
      this.db
        .prepare(
          "SELECT id,label,created_at,last_used_at FROM cp_collaborators WHERE user_id=? AND page=? ORDER BY created_at",
        )
        .all(userId, page) as Array<{ id: string; label: string; created_at: number; last_used_at: number | null }>
    ).map((c) => ({ id: c.id, label: c.label, createdAt: c.created_at, lastUsedAt: c.last_used_at }));
  }

  /** How many collaborators each of the account's pages has. */
  counts(userId: string): Map<string, number> {
    return new Map(
      (
        this.db
          .prepare("SELECT page, COUNT(*) AS n FROM cp_collaborators WHERE user_id=? GROUP BY page")
          .all(userId) as Array<{ page: string; n: number }>
      ).map((r) => [r.page, r.n]),
    );
  }

  remove(userId: string, page: string, id: string): boolean {
    return (
      this.db.prepare("DELETE FROM cp_collaborators WHERE user_id=? AND page=? AND id=?").run(userId, page, id)
        .changes > 0
    );
  }

  /** A deleted page's collaborators; the caller holds the transaction. */
  drop(userId: string, page: string): void {
    this.db.prepare("DELETE FROM cp_collaborators WHERE user_id=? AND page=?").run(userId, page);
  }

  /** The collaborator a token belongs to, if it is a live token for exactly this account's page; marks it used. */
  of(token: string, userId: string, page: string, now = Date.now()): Collaborator | null {
    if (!COLLABORATOR_TOKEN.test(token)) return null;
    const row = this.db
      .prepare(
        "SELECT id,label,created_at,last_used_at FROM cp_collaborators WHERE token_hash=? AND user_id=? AND page=?",
      )
      .get(hashToken(token), userId, page) as
      { id: string; label: string; created_at: number; last_used_at: number | null } | undefined;
    if (!row) return null;
    // At most once a minute, so a busy agent does not write on every read.
    if (!row.last_used_at || now - row.last_used_at > 60_000)
      this.db.prepare("UPDATE cp_collaborators SET last_used_at=? WHERE id=?").run(now, row.id);
    return { id: row.id, label: row.label, createdAt: row.created_at, lastUsedAt: now };
  }
}
