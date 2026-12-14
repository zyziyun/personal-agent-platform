/** HTTP plumbing shared by the share handlers: response headers, body limits and body readers. */

import type http from "node:http";
import { DataError } from "../sharepages.js";
import { SHARE_LIMITS, ShareError, safeSegments, type PublishInput } from "./model.js";

/** A decision's body: the question, up to 20 options, context and rules, at their limits in any script, with room to spare. */
export const DECIDE_BODY = 256 * 1024;
/** A data request's body: a record (64 KB) with room for the JSON around it; an import from the sandbox may be larger. */
export const DATA_BODY = { visitor: 128 * 1024, owner: 16 * 1024 * 1024 };

/** The page's data API answers any origin (the page's own is opaque) and never involves cookies. */
export const DATA_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "600",
};

/** The collaborators' API: for agents, not pages, so no CORS. */
export const API_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex",
};

/**
 * No script on the page shares the workspace origin; it still runs, opens links and submits forms.
 * Every load asks whether a file changed (no-cache, answered by its ETag with a 304 when it did not),
 * so a page republished under the same link shows its new version at once, never a copy kept for a while.
 */
export const PAGE_HEADERS = {
  "content-security-policy":
    "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
  // `private` too: the CDN in front replaces a bare no-cache on scripts and styles with a browser TTL of hours
  // (its "Browser Cache TTL"), so a republished page ran with its old scripts; it leaves a private response alone.
  "cache-control": "private, no-cache",
};

/** The `error` code of a ShareError on the collaborators' API, by its status. */
export const SHARE_CODES: Record<number, string> = {
  400: "BAD_REQUEST",
  404: "PAGE_NOT_FOUND",
  409: "PAGE_CHANGED",
  413: "TOO_LARGE",
};

/** A publish's body: the page's files in base64, which inflates them by a third; room is left for the JSON around them. */
export async function readPublish(req: http.IncomingMessage): Promise<PublishInput> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > SHARE_LIMITS.bytes * 1.5)
      throw new ShareError(413, `The total page size exceeds the limit of ${SHARE_LIMITS.bytes / 1024 / 1024} MB`);
    chunks.push(chunk as Buffer);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
    return body as PublishInput;
  } catch {
    throw new ShareError(400, "The request is not valid JSON");
  }
}

/**
 * A JSON object body, at most `limit` bytes. A larger one is read to its end (up to four times the
 * limit) before the 413, so the caller gets the answer instead of a connection cut mid-upload.
 */
export async function readJson(req: http.IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit * 4) throw new DataError(413, "BODY_TOO_LARGE", "The request body is too large");
    if (size <= limit) chunks.push(chunk as Buffer);
  }
  if (size > limit) throw new DataError(413, "BODY_TOO_LARGE", "The request body is too large");
  if (!size) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new DataError(400, "INVALID_JSON", "The request body must be a JSON object");
  }
}

/**
 * A path inside a page to come back to after signing in: relative to the page's folder, with its
 * query; anything that could lead elsewhere (an absolute path, `..`, a scheme, a fragment) is dropped.
 */
export function pageReturn(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 512 || /[\u0000-\u001f\u007f\\#]/.test(raw)) return "";
  const [rel, query] = [raw.split("?")[0]!, raw.includes("?") ? raw.slice(raw.indexOf("?")) : ""];
  if (rel && !safeSegments(rel.endsWith("/") ? `${rel}index.html` : rel)) return "";
  // The browser decodes %2e%2e as "..": check each segment as it will be resolved.
  try {
    const decoded = rel.split("/").map(decodeURIComponent);
    if (decoded.some((s) => /[/\\]/.test(s))) return "";
    const plain = decoded.join("/");
    if (plain && !safeSegments(plain.endsWith("/") ? `${plain}index.html` : plain)) return "";
  } catch {
    return "";
  }
  return rel + query;
}
