import { createHash } from "node:crypto";
import path from "node:path";
import type { Config } from "../config.js";
import type { Logger } from "../../common/logger.js";
import type { SandboxContainer } from "../sandbox/container.js";
import { looksLikeSvg } from "../../common/svg.js";
import { HTML_PREVIEW_MAX_BYTES } from "./html.js";
import { t } from "../i18n/index.js";
import {
  documentKind,
  mediaSignatureMatches,
  extensionOf,
  isInsideWorkspace,
  isRenderableKind,
  splitPath,
  withExtension,
  type DocumentKind,
} from "./paths.js";
import {
  CONVERT_TARGETS,
  MAX_IMAGE_BYTES,
  MAX_RENDER_PAGES,
  MAX_SOURCE_BYTES,
  PNG_MAGIC,
  PREVIEW_SCRIPT,
  WEB_FETCH_LIMITS,
  WEB_FETCH_SCRIPT,
} from "./constants.js";
import {
  DocumentError,
  Semaphore,
  sniffImage,
  type CacheEntry,
  type DocumentErrorCode,
  type DocumentReadiness,
  type RenderPage,
  type RenderResult,
  type SandboxStat,
  type ScriptName,
  type WebFetchRequest,
  type WebFetchResult,
} from "./model.js";
import { formatBytes, mapRenderFailure, parseJsonLine } from "./messages.js";
import { DocumentToolchain } from "./toolchain.js";
import { DocumentWeb } from "./web.js";

export { WEB_FETCH_LIMITS, WEB_FETCH_SCRIPT, DocumentError, formatBytes };
export type { WebFetchRequest, WebFetchResult, DocumentReadiness, RenderPage, RenderResult, DocumentErrorCode };

/**
 * Sandbox document service: readiness probing, bounded conversion, and a
 * memory cache of rendered page rasters.
 *
 * Division of labour: the sandbox parses the document (LibreOffice/poppler); the
 * control plane only runs fixed argv, fetches the produced PNGs, and serves them
 * as authenticated images. The control plane never parses Office/PDF bytes and
 * never returns a host file.
 */
export class DocumentService {
  readonly #cfg: Config;
  readonly #log: Logger;
  readonly #container: SandboxContainer;
  readonly #semaphore: Semaphore;
  #cache = new Map<string, CacheEntry>();
  #cacheBytes = 0;
  #inflight = new Map<string, Promise<RenderResult>>();
  readonly #tools: DocumentToolchain;
  readonly #web: DocumentWeb;

  constructor(cfg: Config, log: Logger, container: SandboxContainer) {
    this.#cfg = cfg;
    this.#log = log;
    this.#container = container;
    this.#semaphore = new Semaphore(cfg.documents.maxConcurrent);
    this.#tools = new DocumentToolchain(cfg, log, container);
    this.#web = new DocumentWeb(container);
  }

  get enabled(): boolean {
    return this.#cfg.documents.enabled;
  }

  get cacheRoot(): string {
    return this.#tools.cacheRoot;
  }

  /** The last readiness probe result; the render path reuses a ready one. */
  get #readiness(): DocumentReadiness | null {
    return this.#tools.current;
  }

  /** Make sure the container holds the current managed scripts. */
  async ensureScripts(): Promise<void> {
    return this.#tools.ensureScripts();
  }

  #scriptPath(name: ScriptName): string {
    return this.#tools.scriptPath(name);
  }

  /** Probe tool readiness, reusing a recent result so a page load is not a fork storm. */
  async readiness(force = false): Promise<DocumentReadiness> {
    return this.#tools.readiness(force);
  }

  /** Install the toolchain into the sandbox; concurrent callers share one run. */
  async provision(): Promise<{ ok: boolean; message: string; readiness: DocumentReadiness }> {
    return this.#tools.provision();
  }

  /** After a sandbox start, install whatever document tools are missing. */
  async ensureProvisioned(): Promise<void> {
    return this.#tools.ensureProvisioned();
  }

  /**
   * `stat` one container path with fixed argv (never a shell), resolving the real
   * path first so a symlink cannot escape the workspace.
   *
   * The real path is what every caller must use afterwards. `%y` carries
   * nanosecond precision, so two quick same-size edits get different signatures
   * and a stale preview is not served from cache.
   */
  async stat(target: string): Promise<SandboxStat> {
    const missing: SandboxStat = { exists: false, isFile: false, size: 0, mtimeToken: "", realPath: "" };
    const resolved = await this.#container.execInSandbox(["realpath", "-e", target], { timeoutMs: 20_000 });
    if (resolved.code !== 0) return missing;
    const realPath = resolved.stdout.trim().split("\n")[0] ?? "";
    if (!realPath) return missing;
    if (!isInsideWorkspace(realPath, this.#cfg.sandbox.containerWorkspaceDir)) return missing;
    if (realPath === this.#cfg.sandbox.containerWorkspaceDir) return missing;

    const result = await this.#container.execInSandbox(["stat", "-c", "%F\t%s\t%y", realPath], { timeoutMs: 20_000 });
    if (result.code !== 0) return missing;
    const line = result.stdout.trim().split("\n")[0] ?? "";
    const [type = "", size = "", mtime = ""] = line.split("\t");
    const parsedSize = Number.parseInt(size, 10);
    return {
      exists: true,
      isFile: type.includes("regular file"),
      size: Number.isFinite(parsedSize) ? parsedSize : 0,
      mtimeToken: mtime.trim(),
      realPath,
    };
  }

  /** Render (or serve from cache) the page rasters of one workspace document. */
  async render(validatedPath: string): Promise<RenderResult> {
    if (!this.#cfg.documents.enabled) {
      throw new DocumentError("disabled", t().documents.disabled, 409);
    }
    const kind = documentKind(validatedPath);
    if (!isRenderableKind(kind)) {
      throw new DocumentError("unsupported", t().documents.previewUnsupported, 415);
    }
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (stat.size === 0) throw new DocumentError("empty_file", t().documents.emptyFile, 422);
    if (stat.size > MAX_SOURCE_BYTES) throw new DocumentError("too_large", t().documents.tooLargePreview, 413);

    // The cache key is built from the *resolved* path and the real revision, so
    // a symlink that now points somewhere else, or a same-size fast edit, can
    // never be served a stale entry.
    const signature = `${stat.size}:${stat.mtimeToken}:${this.#cfg.documents.maxPages}`;
    const key = `${stat.realPath}\u0000${signature}`;
    const cached = this.#cache.get(key);
    if (cached) {
      // Refresh LRU position so a hot entry is not evicted by a cold one.
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return cached.result;
    }

    const existing = this.#inflight.get(key);
    if (existing) return await existing;

    const task = this.#runRender(stat.realPath, kind, signature, key).finally(() => {
      this.#inflight.delete(key);
    });
    this.#inflight.set(key, task);
    return await task;
  }

  async #runRender(realPath: string, kind: DocumentKind, signature: string, key: string): Promise<RenderResult> {
    const release = await this.#semaphore.acquire();
    // Every exit path - success, failure, timeout - clears this run's own cache
    // directory. Only this directory is ever removed: never a sibling run's, and
    // never anything the user created.
    const digest = createHash("sha256").update(key).digest("hex").slice(0, 24);
    const cacheDir = path.posix.join(this.cacheRoot, digest);
    const started = Date.now();
    let kept = false;
    let cacheDirCleared = false;
    const clearCacheDir = async (): Promise<void> => {
      if (cacheDirCleared) return;
      cacheDirCleared = true;
      await this.#container.execInSandbox(["rm", "-rf", cacheDir], { timeoutMs: 20_000 }).catch(() => undefined);
    };
    try {
      // Re-check the cache: a queued request may have been satisfied while waiting.
      const cached = this.#cache.get(key);
      if (cached) return cached.result;

      // Rendered before (this control plane restarted since, or the entry was evicted):
      // the pages are still in the sandbox, so this costs no LibreOffice run.
      const saved = await this.#savedRender(cacheDir, kind, signature);
      if (saved) {
        kept = true;
        this.#store(key, saved);
        this.#log.info("document preview from the sandbox cache", {
          kind,
          pages: saved.pageCount,
          ms: Date.now() - started,
        });
        return saved;
      }

      // Tools once ready stay ready: a stale answer is checked again in the background, not before
      // this render (the probe takes about a second; a tool gone missing still fails the render with its own code).
      const known = this.#readiness?.previewReady ? this.#readiness : null;
      if (known) void this.readiness().catch(() => undefined);
      const readiness = known ?? (await this.readiness());
      if (!readiness.previewReady) {
        throw new DocumentError("tools_not_ready", readiness.error ?? t().documents.toolsNotReadyPreview, 503);
      }
      await this.ensureScripts();

      // The container-side script bounds itself with its own `timeout`, so the
      // configured limit is enforced inside the sandbox as well; the exec
      // timeout below is only the outer guard, and it kills our own child only.
      const timeoutSeconds = Math.max(5, Math.floor(this.#cfg.documents.timeoutMs / 1000));
      const result = await this.#container.execInSandbox(
        [
          "bash",
          this.#scriptPath("render.sh"),
          realPath,
          cacheDir,
          String(this.#cfg.documents.maxPages),
          String(timeoutSeconds),
        ],
        { timeoutMs: this.#cfg.documents.timeoutMs + 30_000 },
      );
      const parsed = parseJsonLine(result.stdout);
      if (!parsed) {
        if (result.code !== 0 && /timed out|SIGTERM/i.test(result.stderr)) {
          throw new DocumentError("timeout", t().documents.previewTimeout, 504);
        }
        throw new DocumentError("render_failed", t().documents.previewUnparsable, 502);
      }
      if (parsed.ok !== true) {
        throw mapRenderFailure(parsed, "preview");
      }
      const renderResult = await this.#collectPages(parsed, cacheDir, kind, signature);
      // The pages stay in the sandbox (render.sh wrote their manifest and prunes old runs).
      kept = true;
      this.#store(key, renderResult);
      this.#log.info("document preview rendered", { kind, pages: renderResult.pageCount, ms: Date.now() - started });
      return renderResult;
    } finally {
      if (!kept) await clearCacheDir();
      release();
    }
  }

  /** The pages a render reported (its stdout, or the manifest it left), fetched from the sandbox. */
  async #collectPages(
    parsed: Record<string, unknown>,
    cacheDir: string,
    kind: DocumentKind,
    signature: string,
  ): Promise<RenderResult> {
    // Page paths are only accepted when they are a direct child of THIS run's
    // cache directory: a script that returned some other path (however it got
    // there) cannot make the control plane fetch an arbitrary container file.
    const pagePaths = this.#confinePagePaths(parsed.pages, cacheDir);
    if (pagePaths.length === 0) throw new DocumentError("render_failed", t().documents.noPreviewPages, 502);

    let pages: RenderPage[];
    try {
      const bytes = await Promise.all(pagePaths.map((pagePath) => this.#fetchSandboxFile(pagePath)));
      pages = bytes.map((b, i) => ({ index: i + 1, bytes: b }));
    } catch (err) {
      throw err instanceof DocumentError
        ? err
        : new DocumentError("render_failed", t().documents.previewImageReadFailed, 502);
    }

    const totalPages = typeof parsed.totalPages === "number" ? parsed.totalPages : pages.length;
    return {
      kind,
      pageCount: pages.length,
      totalPages,
      truncated: parsed.truncated === true || totalPages > pages.length,
      size: typeof parsed.size === "number" ? parsed.size : 0,
      pages,
      signature,
    };
  }

  /** A finished render of this revision still in the sandbox, or null (then it is rendered again). */
  async #savedRender(cacheDir: string, kind: DocumentKind, signature: string): Promise<RenderResult | null> {
    const manifest = await this.#container.execInSandbox(["cat", path.posix.join(cacheDir, "manifest.json")], {
      timeoutMs: 15_000,
    });
    if (manifest.code !== 0) return null;
    const parsed = parseJsonLine(manifest.stdout);
    if (!parsed || parsed.ok !== true) return null;
    try {
      const result = await this.#collectPages(parsed, cacheDir, kind, signature);
      // Only real PNGs: the directory is writable by the sandbox user.
      return result.pages.every((p) => p.bytes.subarray(0, 4).equals(PNG_MAGIC)) ? result : null;
    } catch {
      return null;
    }
  }

  /**
   * Keep only page paths that are a direct child of this run's cache directory,
   * are named like a page raster, and do not exceed the page-count cap. The
   * control plane fetches these paths, so this is the boundary that stops a
   * crafted response from turning the preview into an arbitrary file read.
   */
  #confinePagePaths(raw: unknown, cacheDir: string): string[] {
    if (!Array.isArray(raw)) return [];
    const prefix = `${cacheDir}/`;
    const maxPages = Math.min(this.#cfg.documents.maxPages, MAX_RENDER_PAGES);
    const out: string[] = [];
    for (const entry of raw) {
      if (out.length >= maxPages) break;
      const value = String((entry as { path?: unknown })?.path ?? "");
      if (!value || !value.startsWith(prefix)) continue;
      const rest = value.slice(prefix.length);
      // Exactly one path segment, no traversal, page-NNN.png shape.
      if (rest.includes("/") || rest.includes("..")) continue;
      if (!/^page-\d+\.png$/.test(rest)) continue;
      out.push(value);
    }
    return out;
  }

  async #fetchSandboxFile(target: string): Promise<Buffer> {
    const res = await this.#container.fetch(`/v1/file/download?path=${encodeURIComponent(target)}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new DocumentError("page_unavailable", t().documents.previewImageUnavailable, 502);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.byteLength === 0) throw new DocumentError("page_unavailable", t().documents.previewImageEmpty, 502);
    return buffer;
  }

  /** Stream audio or video from the sandbox, preserving range requests for seeking/Safari. */
  async media(validatedPath: string, range: string | undefined, head: boolean, signal: AbortSignal): Promise<Response> {
    if (!this.enabled) throw new DocumentError("disabled", t().documents.disabled, 409);
    const kind = documentKind(validatedPath);
    if (kind !== "video" && kind !== "audio") throw new DocumentError("unsupported", t().documents.mediaOnly, 415);
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (!stat.size) throw new DocumentError("empty_file", t().documents.emptyFile, 422);
    // Only one byte range is needed by media elements. Avoid multipart responses
    // and validate numbers before handing them to the sandbox HTTP server.
    if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${stat.size}` } });
    }
    const url = `/v1/file/download?path=${encodeURIComponent(stat.realPath)}`;
    const probe = await this.#container.fetch(url, { headers: { Range: "bytes=0-31" }, signal });
    // Never buffer a full file when a backend stops honoring Range.
    if (probe.status !== 206 || Number(probe.headers.get("content-length")) > 32) {
      await probe.body?.cancel();
      throw new DocumentError("sandbox_unreachable", t().documents.mediaRangeFailed(kind), 502);
    }
    const reader = probe.body?.getReader();
    const prefix = Buffer.alloc(32);
    let count = 0;
    try {
      while (reader && count < prefix.length) {
        const { value, done } = await reader.read();
        if (done) break;
        const length = Math.min(value.length, prefix.length - count);
        prefix.set(value.subarray(0, length), count);
        count += length;
      }
    } finally {
      await reader?.cancel();
    }
    if (!mediaSignatureMatches(validatedPath, prefix.subarray(0, count))) {
      throw new DocumentError("unsupported", t().documents.mediaMismatch(kind), 415);
    }
    // the sandbox's download route does not implement HEAD. Fetch only its headers,
    // then cancel the body for HEAD rather than exposing that backend 405.
    const backend = await this.#container.fetch(url, { headers: range ? { Range: range } : {}, signal });
    if (![200, 206, 416].includes(backend.status)) {
      await backend.body?.cancel();
      throw new DocumentError("sandbox_unreachable", t().documents.mediaReadFailed(kind), 502);
    }
    if (backend.status === 416) {
      await backend.body?.cancel();
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${stat.size}` } });
    }
    if (head) {
      await backend.body?.cancel();
      return new Response(null, { status: backend.status, headers: backend.headers });
    }
    return backend;
  }

  #store(key: string, result: RenderResult): void {
    const bytes = result.pages.reduce((total, page) => total + page.bytes.byteLength, 0);
    const budget = this.#cfg.documents.cacheMaxBytes;
    if (budget <= 0 || bytes > budget) {
      // Too large to cache under the configured budget: serve it, do not store it.
      return;
    }
    this.#cache.set(key, { result, bytes });
    this.#cacheBytes += bytes;
    // Oldest-first eviction; Map preserves insertion order and a hit re-inserts.
    while (this.#cacheBytes > budget) {
      const oldest = this.#cache.keys().next();
      if (oldest.done) break;
      const entry = this.#cache.get(oldest.value);
      this.#cache.delete(oldest.value);
      this.#cacheBytes -= entry?.bytes ?? 0;
    }
  }

  /** Serve one cached page, or re-render when the entry was evicted. */
  async page(validatedPath: string, index: number): Promise<{ bytes: Buffer; kind: DocumentKind }> {
    if (!Number.isInteger(index) || index < 1) throw new DocumentError("bad_request", t().documents.badPage);
    const result = await this.render(validatedPath);
    const page = result.pages.find((p) => p.index === index);
    if (!page) {
      throw new DocumentError("page_unavailable", t().documents.pageCount(result.pageCount), 404);
    }
    return { bytes: page.bytes, kind: result.kind };
  }

  /**
   * Convert one workspace document to a new file with LibreOffice, inside the
   * sandbox. The output is a NEW file next to the source; the original is never
   * overwritten. Both the input and the target format are validated here, and the
   * command shape is fixed — no caller-supplied argv reaches the container.
   */
  async convert(validatedPath: string, targetFormat: string): Promise<{ path: string; bytes: number }> {
    if (!this.#cfg.documents.enabled) throw new DocumentError("disabled", t().documents.disabled, 409);
    const format = targetFormat.trim().toLowerCase();
    if (!CONVERT_TARGETS.has(format)) {
      throw new DocumentError("bad_request", t().documents.badTarget(targetFormat), 400);
    }
    const kind = documentKind(validatedPath);
    if (!isRenderableKind(kind) && kind !== "text") {
      throw new DocumentError("unsupported", t().documents.convertUnsupported, 415);
    }
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (stat.size === 0) throw new DocumentError("empty_file", t().documents.emptyFile, 422);
    if (stat.size > MAX_SOURCE_BYTES) throw new DocumentError("too_large", t().documents.tooLargeConvert, 413);

    const readiness = await this.readiness();
    if (!readiness.previewReady) {
      throw new DocumentError("tools_not_ready", readiness.error ?? t().documents.toolsNotReady, 503);
    }
    await this.ensureScripts();

    // The real path is used from here on, so a symlink cannot redirect the
    // conversion to a file outside the workspace after the lexical check passed.
    const realPath = stat.realPath;
    const { dir, base } = splitPath(realPath);
    const outputName = withExtension(base, format);
    const outputPath = path.posix.join(dir, outputName);
    if (outputPath === realPath) {
      throw new DocumentError("bad_request", t().documents.wouldOverwrite, 400);
    }

    const release = await this.#semaphore.acquire();
    try {
      const timeoutSeconds = Math.max(5, Math.floor(this.#cfg.documents.timeoutMs / 1000));
      const result = await this.#container.execInSandbox(
        ["bash", this.#scriptPath("render.sh"), "--convert", realPath, format, dir, String(timeoutSeconds)],
        { timeoutMs: this.#cfg.documents.timeoutMs + 30_000 },
      );
      const parsed = parseJsonLine(result.stdout);
      if (!parsed) {
        if (result.code !== 0 && /timed out|SIGTERM/i.test(result.stderr)) {
          throw new DocumentError("timeout", t().documents.convertTimeout, 504);
        }
        throw new DocumentError("convert_failed", t().documents.convertUnparsable, 502);
      }
      if (parsed.ok !== true) throw mapRenderFailure(parsed, "convert");
      // Only a path the container reports inside the same directory is trusted;
      // anything else falls back to the path we computed ourselves.
      const reported = typeof parsed.path === "string" ? parsed.path : "";
      const produced =
        reported.startsWith(`${dir}/`) && !reported.slice(dir.length + 1).includes("/") ? reported : outputPath;
      this.invalidate(validatedPath);
      this.invalidate(produced);
      return { path: produced, bytes: typeof parsed.bytes === "number" ? parsed.bytes : 0 };
    } finally {
      release();
    }
  }

  /** An HTML page streamed whole for the isolated preview (no inline cap; HTML_PREVIEW_MAX_BYTES at most). */
  async html(validatedPath: string, signal?: AbortSignal): Promise<{ size: number; body: ReadableStream<Uint8Array> }> {
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (stat.size > HTML_PREVIEW_MAX_BYTES) {
      throw new DocumentError(
        "too_large",
        t().documents.textTooLarge(formatBytes(stat.size), formatBytes(HTML_PREVIEW_MAX_BYTES)),
        413,
      );
    }
    // The resolved path, as in text(): a symlink out of the workspace is never followed.
    const res = await this.#container.fetch(`/v1/file/download?path=${encodeURIComponent(stat.realPath)}`, {
      method: "GET",
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(5 * 60_000)]),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new DocumentError("not_found", t().documents.readFailed, 502);
    }
    return { size: stat.size, body: res.body as ReadableStream<Uint8Array> };
  }

  /** Read a small text file for inline display; larger files are download-only. */
  async text(validatedPath: string): Promise<{ text: string; size: number; truncated: boolean }> {
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    // Read the *resolved* path, so a symlink that leaves the workspace is
    // rejected here rather than being followed by the sandbox file API.
    const realPath = stat.realPath;
    if (stat.size > this.#cfg.documents.textMaxBytes) {
      throw new DocumentError(
        "too_large",
        t().documents.textTooLarge(formatBytes(stat.size), formatBytes(this.#cfg.documents.textMaxBytes)),
        413,
      );
    }
    const res = await this.#container.fetch("/v1/file/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ file: realPath }),
      signal: AbortSignal.timeout(30_000),
    });
    const json = (await res.json()) as {
      success?: boolean;
      data?: { content?: string; error_type?: string; message?: string };
    };
    if (!json.success || json.data?.error_type) {
      throw new DocumentError("not_found", json.data?.message ?? t().documents.readFailed, 502);
    }
    const raw = json.data?.content ?? "";
    // A binary file misnamed as text would otherwise be rendered as garbage.
    if (raw.includes("\u0000")) {
      throw new DocumentError("unsupported", t().documents.binaryText, 415);
    }
    const truncated = Buffer.byteLength(raw) > this.#cfg.documents.textMaxBytes;
    return {
      text: truncated ? raw.slice(0, this.#cfg.documents.textMaxBytes) : raw,
      size: stat.size,
      truncated,
    };
  }

  /**
   * One workspace image, sniffed and served inline.
   *
   * The generic download endpoint answers `application/octet-stream` with an
   * attachment disposition, which browsers refuse to render in an `<img>`. This
   * is the narrow alternative: the path is validated (lexically and by realpath),
   * the kind must actually be an image, the bytes must carry a real image magic
   * number, and only then is a typed inline response returned. Nothing here can
   * serve a non-image or a host file.
   */
  async image(validatedPath: string): Promise<{ bytes: Buffer; contentType: string; etag?: string }>;
  async image(
    validatedPath: string,
    known: string | undefined,
  ): Promise<{ bytes: Buffer; contentType: string; etag?: string } | { notModified: true; etag: string }>;
  async image(
    validatedPath: string,
    known?: string,
  ): Promise<{ bytes: Buffer; contentType: string; etag?: string } | { notModified: true; etag: string }> {
    const kind = documentKind(validatedPath);
    if (kind !== "image") {
      throw new DocumentError("unsupported", t().documents.notImage, 415);
    }
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (stat.size === 0) throw new DocumentError("empty_file", t().documents.emptyFile, 422);
    const large = stat.size > MAX_IMAGE_BYTES;
    if (large && (stat.size > MAX_SOURCE_BYTES || extensionOf(validatedPath) === "svg")) {
      throw new DocumentError("too_large", t().documents.imageTooLarge(formatBytes(MAX_IMAGE_BYTES)), 413);
    }
    // The version a console keeps a copy under: the same file, size and mtime answer
    // "unchanged" without the bytes ever leaving the sandbox.
    const etag = `"${createHash("sha256")
      .update(`${stat.realPath}\0${stat.size}\0${stat.mtimeToken}${large ? "\0preview" : ""}`)
      .digest("hex")
      .slice(0, 32)}"`;
    if (known && known === etag) return { notModified: true, etag };
    if (large) {
      const preview = await this.#container.execInSandbox(["python3", "-c", PREVIEW_SCRIPT, stat.realPath], {
        timeoutMs: 60_000,
      });
      const bytes = preview.code === 0 ? Buffer.from(preview.stdout.trim(), "base64") : Buffer.alloc(0);
      if (sniffImage(bytes) !== "image/jpeg") {
        throw new DocumentError("too_large", t().documents.imageTooLarge(formatBytes(MAX_IMAGE_BYTES)), 413);
      }
      return { bytes, contentType: "image/jpeg", etag };
    }
    const bytes = await this.#fetchSandboxFile(stat.realPath);
    // An .svg must really be an SVG; a raster extension must hold raster bytes.
    const contentType =
      extensionOf(validatedPath) === "svg"
        ? looksLikeSvg(bytes.toString("utf8"))
          ? "image/svg+xml"
          : null
        : sniffImage(bytes);
    if (!contentType) {
      throw new DocumentError("unsupported", t().documents.notRecognizedImage, 415);
    }
    return { bytes, contentType, etag };
  }

  /** A workspace file's bytes, whatever it is, for pa_env to hand to a device (envs/gateway.ts); at most `limit` bytes. */
  async fileBytes(validatedPath: string, limit: number): Promise<Buffer> {
    const stat = await this.stat(validatedPath);
    if (!stat.exists) throw new DocumentError("not_found", t().documents.notFound, 404);
    if (!stat.isFile) throw new DocumentError("not_a_file", t().documents.notAFile, 400);
    if (stat.size > limit) throw new DocumentError("too_large", `larger than ${formatBytes(limit)}`, 413);
    return this.#fetchSandboxFile(stat.realPath);
  }

  /** A web picture a message shows, fetched by the account's sandbox and cached. */
  async webImage(raw: string): Promise<{ bytes: Buffer; contentType: string }> {
    return this.#web.webImage(raw);
  }

  /** A widget's web request, made from the account's sandbox to public addresses only. */
  async webFetch(spec: WebFetchRequest): Promise<WebFetchResult> {
    return this.#web.webFetch(spec);
  }

  /** Drop one file's cached renders (used after a document-tool write). */
  invalidate(target: string): void {
    for (const key of [...this.#cache.keys()]) {
      if (key.startsWith(`${target}\u0000`)) {
        const entry = this.#cache.get(key);
        this.#cache.delete(key);
        this.#cacheBytes -= entry?.bytes ?? 0;
      }
    }
  }
}

export { splitPath };
