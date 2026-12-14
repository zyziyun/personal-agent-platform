import type { SandboxContainer } from "../sandbox/container.js";
import { t } from "../i18n/index.js";
import {
  MAX_WEB_IMAGE_BYTES,
  WEB_FETCH_LIMITS,
  WEB_FETCH_SCRIPT,
  WEB_IMAGE_CACHE_BYTES,
  WEB_IMAGE_FAILED_TTL_MS,
  WEB_IMAGE_SCRIPT,
  WEB_IMAGE_TTL_MS,
} from "./constants.js";
import { DocumentError, sniffImage, type WebFetchRequest, type WebFetchResult } from "./model.js";
import { formatBytes } from "./messages.js";

/** Web pictures and widget web requests, both made from the account's sandbox. */
export class DocumentWeb {
  readonly #container: SandboxContainer;
  #webImages = new Map<
    string,
    { bytes: Buffer; contentType: string; at: number } | { failed: DocumentError; at: number }
  >();
  #webImageBytes = 0;
  #webImageInflight = new Map<string, Promise<{ bytes: Buffer; contentType: string }>>();

  constructor(container: SandboxContainer) {
    this.#container = container;
  }

  /**
   * A web picture a message shows. The account's own sandbox downloads it (it can
   * reach the web anyway, so the control plane gains no fetch-anything ability),
   * and only raster image bytes come back: never SVG, HTML or a redirect target's
   * error page. Results are cached; a failure is remembered briefly.
   */
  async webImage(raw: string): Promise<{ bytes: Buffer; contentType: string }> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new DocumentError("bad_request", t().documents.badImageUrl, 400);
    }
    if (url.protocol !== "https:" || url.username || url.password || raw.length > 2048)
      throw new DocumentError("bad_request", t().documents.httpsOnly, 400);
    const key = url.href;
    const cached = this.#webImages.get(key);
    if (cached && Date.now() - cached.at < ("failed" in cached ? WEB_IMAGE_FAILED_TTL_MS : WEB_IMAGE_TTL_MS)) {
      if ("failed" in cached) throw cached.failed;
      return { bytes: cached.bytes, contentType: cached.contentType };
    }
    let pending = this.#webImageInflight.get(key);
    if (!pending) {
      pending = this.#fetchWebImage(key).finally(() => this.#webImageInflight.delete(key));
      this.#webImageInflight.set(key, pending);
    }
    return pending;
  }

  async #fetchWebImage(key: string): Promise<{ bytes: Buffer; contentType: string }> {
    const remember = (entry: { bytes: Buffer; contentType: string } | { failed: DocumentError }) => {
      const old = this.#webImages.get(key);
      if (old && "bytes" in old) this.#webImageBytes -= old.bytes.length;
      this.#webImages.delete(key);
      this.#webImages.set(key, { ...entry, at: Date.now() });
      if ("bytes" in entry) this.#webImageBytes += entry.bytes.length;
      // Oldest first: a Map iterates in insertion order.
      for (const [k, v] of this.#webImages) {
        if (this.#webImageBytes <= WEB_IMAGE_CACHE_BYTES && this.#webImages.size <= 500) break;
        this.#webImages.delete(k);
        if ("bytes" in v) this.#webImageBytes -= v.bytes.length;
      }
    };
    const result = await this.#container.execInSandbox(["python3", "-c", WEB_IMAGE_SCRIPT, key], { timeoutMs: 25_000 });
    let failure: DocumentError | null = null;
    let bytes = Buffer.alloc(0);
    if (result.code === 3)
      failure = new DocumentError("too_large", t().documents.webImageTooLarge(formatBytes(MAX_WEB_IMAGE_BYTES)), 413);
    else if (result.code !== 0) failure = new DocumentError("fetch_failed", t().documents.webImageUnavailable, 502);
    else bytes = Buffer.from(result.stdout.trim(), "base64");
    const contentType = failure ? null : sniffImage(bytes);
    if (!failure && !contentType) failure = new DocumentError("unsupported", t().documents.notAnImage, 415);
    if (failure) {
      remember({ failed: failure });
      throw failure;
    }
    const image = { bytes, contentType: contentType! };
    remember(image);
    return image;
  }

  /**
   * A widget's web request, made from the account's sandbox (its network, never the host's) to
   * public addresses only, checked again at every redirect. The answer comes back as text, or
   * as base64 for anything that is not text.
   */
  async webFetch(spec: WebFetchRequest): Promise<WebFetchResult> {
    const result = await this.#container.execInSandbox(["python3", "-c", WEB_FETCH_SCRIPT], {
      stdin: JSON.stringify(spec),
      timeoutMs: WEB_FETCH_LIMITS.timeoutMs,
    });
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    } catch {
      /* reported below */
    }
    if (result.code === 4 || parsed?.error === "BLOCKED")
      throw new DocumentError("bad_request", "Only public web addresses can be fetched", 403);
    if (result.code !== 0 || !parsed || typeof parsed.status !== "number")
      throw new DocumentError("fetch_failed", "The address could not be fetched", 502);
    return parsed as unknown as WebFetchResult;
  }
}
