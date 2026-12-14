import { createHash } from "node:crypto";

/** Names, limits, errors and row shapes shared by the sharepage data modules beside this file. */

export const TABLE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}[a-z0-9]$/;
export const RECORD_KEY = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
export const PERMISSIONS = ["private", "read-public", "public", "signed-in", "per-user"] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const DATA_LIMITS = {
  tablesPerPage: 20,
  recordsPerTable: 10_000,
  valueBytes: 64 * 1024,
  depth: 16,
  accountBytes: 50 * 1024 * 1024,
  pageSize: 100,
  maxPageSize: 500,
};
/** Anonymous traffic on public tables, per client address and page, per minute. */
export const RATE_LIMITS = { writes: 60, reads: 600 };
/** An owner link stays usable this long. */
export const OWNER_LINK_MS = 12 * 3600_000;
/** Collaborator tokens a page can have at once. */
export const COLLABORATORS_PER_PAGE = 20;
export const COLLABORATOR_TOKEN = /^cpc_[A-Za-z0-9_-]{43}$/;
/** A signed-in visitor's token stays usable this long (the page holds it only while open; it signs in again on the next visit). */
export const VISITOR_TOKEN_MS = 24 * 3600_000;
export const VISITOR_PREFIX = "cpv1.";
/** The account's own sandbox browser, signed in to its own pages: a short ticket the sandbox opens, then a cookie on the console. */
export const SANDBOX_TICKET_MS = 2 * 60_000;
export const SANDBOX_SIGN_IN_MS = 30 * 24 * 3600_000;
export const SANDBOX_PREFIX = "cpb1.";
/** AI answers a signed-in visitor may ask of one page, on their own account. */
export const AI_LIMITS = { perMinute: 10, perDay: 300 };
/** Decisions (Jev, on the deployment's key, recorded against the visitor) one signed-in visitor may ask of one page. */
export const DECIDE_LIMITS = { perMinute: 30, perDay: 1000 };

export class DataError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface TableSummary {
  name: string;
  permission: Permission;
  records: number;
  bytes: number;
  createdAt: number;
  updatedAt: number;
}
/** `by`: who wrote the record first, for the owner; `mine`: whether the signed-in visitor asking wrote it. */
export interface RecordSummary {
  key: string;
  value: unknown;
  createdAt: number;
  updatedAt: number;
  by?: Visitor;
  mine?: boolean;
}
/**
 * A person signed in to a page, as the page and its owner know them: their account's public id (a UUID,
 * the same on every page) and nickname. Which account that is stays on the host (`cp_grants.account_id`).
 */
export interface Visitor {
  id: string;
  name: string;
}
/** Who an account id is to the pages (src/control/profile.ts), for moving grants made before public ids. */
export type PageIdentityOf = (accountId: string) => Visitor | null;
/**
 * `owner` may use every table. Managing tables (permissions, dropping) also takes `manage`: the account
 * itself has it, while an owner link (which runs whatever script the page holds) and a collaborator
 * (`collaborator`, its label) use the tables on the owner's behalf without it.
 */
export interface Caller {
  owner: boolean;
  manage?: boolean;
  collaborator?: string;
  ip?: string;
  visitor?: Visitor | null;
}
export interface Collaborator {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export type TableRow = {
  user_id: string;
  page: string;
  name: string;
  permission: Permission;
  records: number;
  bytes: number;
  seq: number;
  created_at: number;
  updated_at: number;
};
export type RecordRow = {
  key: string;
  value: string;
  bytes: number;
  seq: number;
  created_at: number;
  updated_at: number;
  author: string | null;
};
export const RECORD_COLUMNS = "key,value,bytes,seq,created_at,updated_at,author";

/** The permissions that are for signed-in visitors only. */
export const SIGNED_IN = new Set<Permission>(["signed-in", "per-user"]);

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function depthOf(v: unknown, level = 1): number {
  if (typeof v !== "object" || v === null) return level - 1;
  let max = level;
  for (const child of Object.values(v)) max = Math.max(max, depthOf(child, level + 1));
  return max;
}

/** Nested plain objects merge; arrays and other values replace. */
export function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch))
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  return out;
}

/** Collaborator tokens are kept as their hash: the database never holds one that works. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
