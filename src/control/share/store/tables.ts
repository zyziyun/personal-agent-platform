/**
 * A page's tables over HTTP: one request shape (`dataRequest`) that the public `.data` path, the
 * collaborators' `.api/data` and the sandbox's `pages/<name>/data` all go through, each with the
 * caller it established, plus the public `.data` handler itself.
 */

import type { Request, Response } from "express";
import { DataError, type Caller, type SharepageData } from "../sharepages.js";
import { DATA_BODY, DATA_HEADERS, readJson } from "./http.js";
import type { ShareStore } from "./store.js";

/**
 * One request to a page's data, after the caller is known. `rest` is the path below
 * `.data` (public) or `data` (sandbox): nothing (the tables), a table, a record, or a
 * record's `incr`. Managing tables is the owner's.
 */
export function dataRequest(
  data: SharepageData | undefined,
  userId: string,
  page: string,
  rest: string[],
  method: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
  caller: Caller,
): { status: number; body?: unknown } {
  if (!data) throw new DataError(404, "NOT_FOUND", "This deployment has no page data");
  const ownerOnly = () => {
    if (!caller.owner) throw new DataError(403, "PERMISSION_DENIED", "Only the page's owner can do this");
  };
  // Who may see a table and whether it exists stay the owner's decisions.
  const manageOnly = () => {
    if (!caller.owner || caller.manage === false)
      throw new DataError(
        403,
        "PERMISSION_DENIED",
        "Only the page's owner (the CLI or the console) can change a table's permission or drop it",
      );
  };
  const [table, key, action] = rest;
  if (rest.length > 3 || (action !== undefined && action !== "incr"))
    throw new DataError(404, "NOT_FOUND", "No such data path");
  if (table === undefined) {
    if (method === "GET")
      return {
        status: 200,
        body: { tables: data.tables(userId, page).filter((t) => caller.owner || t.permission !== "private") },
      };
    if (method === "POST") {
      ownerOnly();
      return {
        status: 201,
        body: data.createTable(userId, page, String(body.name ?? ""), body.permission ?? "private"),
      };
    }
  } else if (key === undefined) {
    if (method === "GET" && query.get("export")) {
      ownerOnly();
      return { status: 200, body: data.exportTable(userId, page, table) };
    }
    if (method === "GET")
      return {
        status: 200,
        body: data.list(userId, page, table, caller, { limit: query.get("limit"), after: query.get("after") }),
      };
    if (method === "POST") return { status: 201, body: data.post(userId, page, table, body.value, caller) };
    if (method === "PUT") {
      ownerOnly();
      return { status: 200, body: data.importTable(userId, page, table, body.records) };
    }
    if (method === "PATCH") {
      manageOnly();
      return { status: 200, body: data.setPermission(userId, page, table, body.permission) };
    }
    if (method === "DELETE") {
      manageOnly();
      return data.dropTable(userId, page, table)
        ? { status: 204 }
        : { status: 404, body: { error: "TABLE_NOT_FOUND", message: `Table ${table} does not exist` } };
    }
  } else if (action === "incr") {
    if (method === "POST")
      return { status: 200, body: data.incr(userId, page, table, key, body.field, body.by, caller) };
  } else {
    if (method === "GET") return { status: 200, body: data.get(userId, page, table, key, caller) };
    if (method === "PUT") return { status: 200, body: data.put(userId, page, table, key, body.value, caller) };
    if (method === "PATCH") return { status: 200, body: data.patch(userId, page, table, key, body.value, caller) };
    if (method === "DELETE")
      return data.remove(userId, page, table, key, caller)
        ? { status: 204 }
        : { status: 404, body: { error: "RECORD_NOT_FOUND", message: `No record ${key}` } };
  }
  throw new DataError(405, "METHOD_NOT_ALLOWED", `${method} is not allowed here`);
}

/** `/u/<username>/share/<name>/.data/...`: a page's data for its visitors and its owner's link. */
export async function serveData(
  store: ShareStore,
  req: Request,
  res: Response,
  userId: string,
  page: string,
  rest: string,
  query: string,
): Promise<void> {
  const reply = (status: number, body?: unknown) => {
    res.status(status).set(DATA_HEADERS);
    if (body === undefined) res.end();
    else res.send(JSON.stringify(body));
  };
  if (req.method === "OPTIONS") return reply(204);
  const data = store.data;
  if (!data || !store.disk.live(userId, page))
    return reply(404, { error: "PAGE_NOT_FOUND", message: "The page does not exist" });
  const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  const owner = !!token && data.isOwnerToken(token, userId, page);
  const visitor = !owner && data.isVisitorToken(token) ? data.visitorOf(token, userId, page) : null;
  // A page holding a stale sign-in is told so, never quietly treated as anonymous (its writes would lose their author).
  if (!owner && data.isVisitorToken(token) && !visitor)
    return reply(401, {
      error: "SIGN_IN_EXPIRED",
      message: "The sign-in has expired or was signed out; sign in again",
    });
  const write = req.method !== "GET" && req.method !== "HEAD";
  if (!owner && !data.allow(req.paCtx?.ip ?? "unknown", userId, page, write ? "writes" : "reads")) {
    return reply(429, { error: "RATE_LIMITED", message: "Too many requests; try again in a minute" });
  }
  try {
    const segments = rest
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s));
    const body =
      write && req.method !== "DELETE" ? await readJson(req, owner ? DATA_BODY.owner : DATA_BODY.visitor) : {};
    // The page's script holds an owner link's token: it uses the tables, never manages them (a collaborator may have written it).
    const out = store.dataRequest(
      userId,
      page,
      segments,
      req.method === "HEAD" ? "GET" : req.method,
      new URLSearchParams(query),
      body,
      { owner, manage: false, ip: req.paCtx?.ip, visitor },
    );
    reply(out.status, out.body);
  } catch (err) {
    if (err instanceof DataError) reply(err.status, { error: err.code, message: err.message });
    else if (err instanceof URIError) reply(400, { error: "INVALID_PATH", message: "Invalid path" });
    else reply(500, { error: "INTERNAL", message: "The request failed" });
  }
}
