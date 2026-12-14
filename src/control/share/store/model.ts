/** What a share page is: its names and limits, the shapes the store hands out, and path checks every module shares. */

import type { TableSummary } from "../sharepages.js";

export const SHARE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SHARE_LIMITS = { files: 200, bytes: 20 * 1024 * 1024, pages: 100 };
export const META = ".meta.json";
/** The page's guide for agents working on it: published and pulled with its files, never served to visitors. */
export const GUIDE = "AGENTS.md";
export const GUIDE_MAX = 64 * 1024;
/** A page's cover: a picture of the page as published, rendered in the sandbox (never served on the page's own path). */
export const COVER = ".cover";
export const COVER_MAX_BYTES = 1536 * 1024;
export const TOKEN = /^[a-f0-9]{64}$/;
/** Where the versions a publish replaced are kept, per account: `.versions/<name>/<updatedAt>/` (never a page name, never served). */
export const VERSIONS = ".versions";
/** A kept version's directory name: the 13-digit millisecond `updatedAt` it had. */
export const VERSION_AT = /^\d{13}$/;
/** How many replaced versions are kept: the most recent per page, and up to a total per account (the oldest go first). */
export const HISTORY_LIMITS = { perPage: 5, accountBytes: 200 * 1024 * 1024 };

/** Only these types are labelled; anything else is served as opaque bytes. */
export const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

/** A page's prompt for its AI answers: `prompts/<name>.md`, published with the page. */
export const PROMPT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const PROMPT_MAX = 32 * 1024;

export class ShareError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** `updatedBy` names the collaborator who published the current version (null when the owner did). */
export interface SharePage {
  name: string;
  title: string;
  url: string;
  files: number;
  bytes: number;
  updatedAt: number;
  updatedBy: string | null;
  collaborators: number;
  tables: TableSummary[];
  cover: number | null;
  restoredFrom: number | null;
  offlineAt: number | null;
}
/** `restoredFrom`: the version this one was restored from (its `updatedAt`), null when it was published. */
/** retiredAt: when a kept version was replaced; the account's history drops the longest replaced first. */
/** `offlineAt`: when the owner took the page offline (nobody else reaches it until they put it back); null while it is online. */
export interface PageMeta {
  title: string;
  files: number;
  bytes: number;
  updatedAt: number;
  updatedBy?: string | null;
  restoredFrom?: number | null;
  retiredAt?: number;
  offlineAt?: number | null;
}
/** A version a publish replaced, as the owner sees it in the page's history. */
export interface PageVersion {
  at: number;
  title: string;
  files: number;
  bytes: number;
  updatedBy: string | null;
  restoredFrom: number | null;
}
/** A publish: the page's files, and the version they were made from (a collaborator must name it). */
export interface PublishInput {
  title?: unknown;
  files?: unknown;
  baseUpdatedAt?: unknown;
  force?: unknown;
}
export interface ShareFile {
  path: string;
  data: string;
}

/** What a cover's bytes are, by their signature; anything else is not a cover. */
export function coverType(data: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length > 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (data.length > 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

/** A relative path of plain segments: no traversal, no hidden files, no backslashes or control characters. */
export function safeSegments(rel: string): string[] | null {
  if (!rel || rel.length > 512) return null;
  const segments = rel.split("/");
  if (segments.length > 8) return null;
  for (const s of segments) {
    if (!s || s.length > 128 || s.startsWith(".") || s.includes("\\") || /[\u0000-\u001f\u007f]/.test(s)) return null;
  }
  return segments;
}
