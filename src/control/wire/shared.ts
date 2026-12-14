import type { AppContext } from "../context.js";

/** Account lookups by id or username, read from the owner database. */
export function accounts(ctx: AppContext) {
  const account = (sql: string, value: string) =>
    (ctx.db.prepare(sql).get(value) as { v: string } | undefined)?.v ?? null;
  return {
    usernameOf: (id: string) => account("SELECT username AS v FROM owners WHERE id=?", id),
    userIdOf: (name: string) => account("SELECT id AS v FROM owners WHERE username=?", name),
  };
}

/** The runtime of an account: the owner's is this one, a member's is resolved. */
export async function runtimeOf(ctx: AppContext, id: string): Promise<AppContext> {
  return id === ctx.cfg.runtimeUserId ? ctx : await ctx.runtimeForUser!(id);
}

/** Port of the member gateway, where every tool server is reached. */
export const gatewayPort = (ctx: AppContext): number => ctx.cfg.memberModelPort ?? 4996;
