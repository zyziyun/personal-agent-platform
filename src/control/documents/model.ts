import { t } from "../i18n/index.js";
import type { DocumentKind } from "./paths.js";

/** What a widget's web request may say: http(s) to a public address, GET/POST/PUT/PATCH/DELETE/HEAD, plain headers, a text body. */
export interface WebFetchRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}
export interface WebFetchResult {
  status: number;
  url: string;
  contentType: string;
  truncated: boolean;
  text?: string;
  base64?: string;
}

/**
 * Identify an image by its leading bytes. The extension already said "image";
 * this is what stops a file that merely *ends* in `.png` from being served with
 * an image content type.
 */
function sniffImage(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 6 &&
    bytes
      .subarray(0, 6)
      .toString("ascii")
      .match(/^GIF8[79]a$/)
  )
    return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand.startsWith("avif") || brand.startsWith("avis") || brand.startsWith("mif1")) return "image/avif";
  }
  if (bytes.length >= 2 && bytes.subarray(0, 2).toString("ascii") === "BM") return "image/bmp";
  return null;
}

export interface DocumentReadiness {
  enabled: boolean;
  ready: boolean;
  previewReady: boolean;
  authoringReady: boolean;
  version: string | null;
  tools: Record<string, boolean>;
  python: Record<string, boolean>;
  missing: string[];
  /** Populated when provisioning failed; shown to the user, never a secret. */
  error: string | null;
  checkedAt: number;
}

export interface RenderPage {
  index: number;
  bytes: Buffer;
}

export interface RenderResult {
  kind: DocumentKind;
  pageCount: number;
  totalPages: number;
  truncated: boolean;
  size: number;
  pages: RenderPage[];
  /** Identity of the source revision the cache entry was built from. */
  signature: string;
}

export type DocumentErrorCode =
  | "disabled"
  | "outside_workspace"
  | "not_found"
  | "not_a_file"
  | "too_large"
  | "empty_file"
  | "unsupported"
  | "tools_not_ready"
  | "convert_failed"
  | "render_failed"
  | "missing_tool"
  | "timeout"
  | "busy"
  | "sandbox_unreachable"
  | "bad_request"
  | "page_unavailable"
  | "fetch_failed";

export class DocumentError extends Error {
  readonly code: DocumentErrorCode;
  readonly status: number;
  constructor(code: DocumentErrorCode, message: string, status = 400) {
    super(message);
    this.name = "DocumentError";
    this.code = code;
    this.status = status;
  }
}

/**
 * A bounded counting semaphore so conversions cannot pile up.
 *
 * The waiter queue is capped: an unbounded queue would let a burst of preview
 * requests hold one pending promise (and one container exec slot) each until the
 * process ran out of memory. Beyond the cap the caller is told to retry instead.
 */
class Semaphore {
  #limit: number;
  #maxWaiters: number;
  #active = 0;
  #waiters: Array<() => void> = [];

  constructor(limit: number, maxWaiters = limit * 4) {
    this.#limit = Math.max(1, limit);
    this.#maxWaiters = Math.max(1, maxWaiters);
  }

  /** Throws when the queue is saturated; the caller maps that to HTTP 429. */
  async acquire(): Promise<() => void> {
    if (this.#active < this.#limit) {
      this.#active += 1;
      return () => this.#release();
    }
    if (this.#waiters.length >= this.#maxWaiters) {
      throw new DocumentError("busy", t().documents.busy, 429);
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
    this.#active += 1;
    return () => this.#release();
  }

  #release(): void {
    this.#active = Math.max(0, this.#active - 1);
    const next = this.#waiters.shift();
    if (next) next();
  }
}

interface CacheEntry {
  result: RenderResult;
  bytes: number;
}

// `lo-run.sh` is invoked by render.sh from the same directory, so it must be
// written too; `install-root.sh` is deliberately NOT written into the sandbox -
// its content is supplied to root as fixed argv by the control plane, so the
// sandbox user can never edit what root executes.
const SCRIPT_FILES = ["render.sh", "lo-run.sh", "provision.sh", "pa-doc"] as const;
type ScriptName = (typeof SCRIPT_FILES)[number];

/**
 * `stat` inside the container, with fixed argv: no shell, no expansion.
 *
 * `realPath` is the container's own `realpath` result, already confirmed to be
 * inside the workspace. Every later step uses *that* path, so a symlink whose
 * lexical form looked valid but points outside the workspace is rejected here -
 * not only in the render script. `mtimeToken` keeps LibreOffice's nanosecond
 * precision (`stat %y`), because a second-precision timestamp cannot tell two
 * fast edits of a same-sized file apart and would serve a stale preview.
 */
interface SandboxStat {
  exists: boolean;
  isFile: boolean;
  size: number;
  mtimeToken: string;
  realPath: string;
}

export { sniffImage, Semaphore, SCRIPT_FILES };
export type { CacheEntry, ScriptName, SandboxStat };
