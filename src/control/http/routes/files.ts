import type { Router } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileKind } from "../../analytics.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, requireKind, requireSession } from "./shared.js";
import { fileOperationError, requireAbsoluteSandboxPath, shellQuote } from "./shell.js";
import type { ApiScope } from "./scope.js";

/** The sandbox file manager. */
export function mountFilesRoutes(router: Router, scope: ApiScope): void {
  const { cfg, container, track, sandboxFetch, runSandboxCommand, statSandboxPath } = scope;
  /** File manager: all paths are sandbox paths, validated as absolute. */
  router.get(
    "/files/list",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? cfg.sandbox.containerWorkspaceDir));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const backend = await sandboxFetch("/v1/file/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: checked.path }),
      });
      const json = (await backend.json()) as { success?: boolean; data?: unknown; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "list_failed", message: opError ?? json.message ?? t().http.files.listFailed });
        return;
      }
      res.json(json.data);
    }),
  );

  router.get(
    "/files/read",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const backend = await sandboxFetch("/v1/file/read", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: checked.path }),
      });
      const json = (await backend.json()) as { success?: boolean; data?: { content?: string }; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "read_failed", message: opError ?? json.message ?? t().http.files.readFailed });
        return;
      }
      res.json({ path: checked.path, content: json.data?.content ?? "" });
    }),
  );

  router.post(
    "/files/write",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const content = typeof req.body?.content === "string" ? req.body.content : "";
      const backend = await sandboxFetch("/v1/file/write", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: checked.path, content }),
      });
      const json = (await backend.json()) as { success?: boolean; data?: unknown; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "write_failed", message: opError ?? json.message ?? t().http.files.writeFailed });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );

  router.post(
    "/files/delete",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      if (checked.path === "/" || checked.path === cfg.sandbox.containerWorkspaceDir) {
        res.status(400).json({ error: "bad_path", message: t().http.files.rootDelete });
        return;
      }
      // The pinned image has no unlink endpoint, so deletion runs inside the sandbox shell.
      const outcome = await runSandboxCommand(`rm -rf -- ${shellQuote(checked.path)}`);
      if (!outcome.ok) {
        res.status(502).json({
          error: "delete_failed",
          message: outcome.message ?? t().http.files.deleteFailed,
          detail: outcome.output.slice(0, 500),
        });
        return;
      }
      const stillThere = await statSandboxPath(checked.path);
      if (stillThere.exists) {
        res.status(502).json({ error: "delete_unverified", message: t().http.files.deleteUnverified });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );

  router.post(
    "/files/mkdir",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const outcome = await runSandboxCommand(`mkdir -p -- ${shellQuote(checked.path)}`);
      if (!outcome.ok) {
        res.status(502).json({
          error: "mkdir_failed",
          message: outcome.message ?? t().http.files.mkdirFailed,
          detail: outcome.output.slice(0, 500),
        });
        return;
      }
      const stat = await statSandboxPath(checked.path);
      if (!stat.exists || !stat.isDirectory) {
        res.status(502).json({ error: "mkdir_unverified", message: t().http.files.mkdirUnverified });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );

  router.get(
    "/files/download",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      // Streamed like /documents/media: a large file is not held in memory, and a client that leaves stops the read.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.on("close", cancel);
      // Only what kind of file was saved, never its name or path.
      track(req, "file_download", { kind: fileKind(checked.path) });
      try {
        const backend = await container.fetch(`/v1/file/download?path=${encodeURIComponent(checked.path)}`, {
          method: "GET",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]),
        });
        if (!backend.ok || !backend.body) {
          await backend.body?.cancel();
          res.status(502).json({ error: "download_failed", message: t().http.files.downloadFailed });
          return;
        }
        res.setHeader("Content-Type", backend.headers.get("content-type") ?? "application/octet-stream");
        for (const key of ["content-disposition", "content-length"]) {
          const value = backend.headers.get(key);
          if (value) res.setHeader(key, value);
        }
        await pipeline(Readable.fromWeb(backend.body as import("node:stream/web").ReadableStream), res);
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
}
