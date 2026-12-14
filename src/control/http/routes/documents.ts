import type { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HTML_PREVIEW_CSP, HTML_PREVIEW_PREFIX } from "../../documents/html.js";
import { DocumentError } from "../../documents/service.js";
import { t } from "../../i18n/index.js";
import { documentKind, isRenderableKind, mediaType } from "../../documents/paths.js";
import { requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Document previews and conversions done by the sandbox's tools. */
export function mountDocumentsRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, checkedDocumentPath, documentHandler } = scope;

  router.get(
    "/documents/readiness",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const force = String(req.query.refresh ?? "") === "1";
      res.setHeader("Cache-Control", "no-store");
      res.json(await context.documents.readiness(force));
    }),
  );

  /** Explicit operator action: install/verify the sandbox document toolchain. */
  router.post(
    "/documents/provision",
    requireKind("primary"),
    requireSession,
    documentHandler(async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const result = await context.documents.provision();
      res.status(result.ok ? 200 : 502).json(result);
    }),
  );

  /** Metadata for the preview dialog: kind, page count, size, truncation. */
  router.get(
    "/documents/info",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      const kind = documentKind(target);
      const stat = await context.documents.stat(target);
      if (!stat.exists) {
        res.status(404).json({ error: "not_found", message: t().http.files.notFound });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json({
        path: target,
        kind,
        size: stat.size,
        renderable: isRenderableKind(kind),
        textPreviewable: kind === "text",
      });
    }),
  );

  /**
   * Render a workspace document to page rasters inside the sandbox. The reply
   * carries metadata only: page images are fetched one at a time from
   * `/documents/page`, so a large preview never has to be held in one response.
   */
  router.get(
    "/documents/render",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      const result = await context.documents.render(target);
      res.setHeader("Cache-Control", "no-store");
      res.json({
        path: target,
        kind: result.kind,
        pageCount: result.pageCount,
        totalPages: result.totalPages,
        truncated: result.truncated,
        size: result.size,
      });
    }),
  );

  /**
   * One rasterised page. Deliberately the only document bytes the browser ever
   * receives: an authenticated PNG with `nosniff`/`no-store`, never the original
   * Office/PDF bytes (those are only ever served as an attachment download).
   */
  router.get(
    "/documents/page",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      const index = Number.parseInt(String(req.query.page ?? "1"), 10);
      const page = await context.documents.page(target, index);
      res.setHeader("Content-Type", "image/png");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", "inline");
      res.end(page.bytes);
    }),
  );

  /**
   * Convert a workspace document to a NEW file inside the sandbox. The original
   * is never modified; the target format is validated against a fixed allowlist
   * and the command shape is built server-side.
   */
  router.post(
    "/documents/convert",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.body?.path ?? ""));
      const format = String(req.body?.format ?? "");
      const result = await context.documents.convert(target, format);
      res.setHeader("Cache-Control", "no-store");
      res.json(result);
    }),
  );

  /**
   * One workspace image served inline, with a sniffed image content type.
   *
   * Deliberately separate from `/files/download` (octet-stream + attachment,
   * unusable in an `<img>`): only a file whose kind is `image` *and* whose bytes
   * carry a real image magic number is returned, always `inline` with
   * `nosniff`/`no-store`. Nothing here can be used to fetch a non-image or a
   * host file.
   */
  router.get(
    "/documents/image",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      // `known`: the version of a copy the console already keeps; unchanged answers 304, no bytes.
      const known = typeof req.query.known === "string" ? req.query.known : undefined;
      const image = await context.documents.image(target, known);
      res.setHeader("Cache-Control", "no-store");
      if ("notModified" in image) {
        res.setHeader("ETag", image.etag);
        res.status(304).end();
        return;
      }
      if (image.etag) res.setHeader("ETag", image.etag);
      res.setHeader("Content-Type", image.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      // An SVG opened on its own (not through an <img>) still runs no script and
      // loads nothing: an opaque, scriptless origin.
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; sandbox",
      );
      res.setHeader("Content-Disposition", "inline");
      res.end(image.bytes);
    }),
  );

  // A web picture in a message (a product photo): the console's CSP admits only
  // this origin, so the account's sandbox fetches it and only image bytes return.
  router.get(
    "/documents/web-image",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const image = await context.documents.webImage(String(req.query.url ?? ""));
      res.setHeader("Content-Type", image.contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.setHeader("Content-Disposition", "inline");
      res.end(image.bytes);
    }),
  );

  // Audio and video for the console's players (`/documents/video` is the older name, kept for open pages).
  router.get(
    ["/documents/media", "/documents/video"],
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.on("close", cancel);
      try {
        const backend = await context.documents.media(
          target,
          req.headers.range,
          req.method === "HEAD",
          AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]),
        );
        res.status(backend.status);
        res.setHeader("Content-Type", mediaType(target) ?? "application/octet-stream");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("Accept-Ranges", "bytes");
        for (const key of ["content-length", "content-range"]) {
          const value = backend.headers.get(key);
          if (value) res.setHeader(key, value);
        }
        if (backend.body && req.method !== "HEAD") {
          await pipeline(Readable.fromWeb(backend.body as import("node:stream/web").ReadableStream), res);
        } else {
          await backend.body?.cancel();
          res.end();
        }
      } catch (err) {
        if (res.headersSent || controller.signal.aborted) {
          res.destroy();
          return;
        }
        throw err;
      } finally {
        res.off("close", cancel);
      }
    }),
  );

  // Never serve agent HTML with the console origin's privileges. Both the
  // response and the embedding frame enforce an opaque sandbox origin.
  router.get(
    "/documents/html",
    requireKind("workspace"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      if (!/\.html?$/i.test(target)) {
        res.status(400).json({ error: "unsupported", message: t().http.files.htmlOnly });
        return;
      }
      // Streamed whole, so a page with its pictures inlined shows here in the person's own
      // browser instead of being sent to wake and load in the sandbox's.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.on("close", cancel);
      try {
        let page;
        try {
          page = await context.documents.html(target, controller.signal);
        } catch (err) {
          if (err instanceof DocumentError && err.code === "too_large") {
            res.status(413).json({ error: "too_large", message: t().http.files.pageTooLarge });
            return;
          }
          throw err;
        }
        res.setHeader(
          "Content-Security-Policy",
          `${HTML_PREVIEW_CSP}; frame-ancestors ${cfg.primaryOrigins.join(" ")}`,
        );
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
        res.write(HTML_PREVIEW_PREFIX);
        await pipeline(Readable.fromWeb(page.body as import("node:stream/web").ReadableStream), res);
      } catch (err) {
        if (res.headersSent || controller.signal.aborted) {
          res.destroy();
          return;
        }
        throw err;
      } finally {
        res.off("close", cancel);
      }
    }),
  );

  /** Small text files shown inline; binary or oversized content is refused. */
  router.get(
    "/documents/text",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.query.path ?? ""));
      const result = await context.documents.text(target);
      res.setHeader("Cache-Control", "no-store");
      res.json({ path: target, ...result });
    }),
  );
}
