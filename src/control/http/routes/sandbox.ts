import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { exitTerminal, TERMINAL_ID, TerminalRegistry } from "../../terminals.js";
import { audit } from "../../db.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, requireKind, requireSession, workspaceOrigin } from "./shared.js";
import { requireAbsoluteSandboxPath, shellQuote } from "./shell.js";
import type { ApiScope } from "./scope.js";

function summarize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const json = JSON.stringify(value);
  if (json.length <= 4000) return value;
  return { truncated: true, length: json.length, preview: json.slice(0, 4000) };
}

export { asyncHandler, requireKind, requireSession, ctxOf, audit };

/** Sandbox capabilities, the API explorer, terminals, uploads and context. */
export function mountSandboxRoutes(router: Router, scope: ApiScope): void {
  const { cfg, pa, container, db, sandboxFetch, runSandboxCommand, statSandboxPath } = scope;
  router.get(
    "/capabilities",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const [inventory, mcpServers, skills, jupyter, code] = await Promise.all([
        pa.buildInventory(),
        pa.mcpServers(),
        pa.skills(),
        pa.jupyterInfo(),
        pa.codeInfo(),
      ]);
      res.json({
        inventory,
        mcpServers,
        skills,
        jupyter: summarize(jupyter),
        code: summarize(code),
        workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg),
      });
    }),
  );

  // ------------------------------------------------------- sandbox helpers

  /**
   * Generic sandbox API explorer. Restricted to the sandbox's own API surface so
   * it cannot be used as an arbitrary host-side request tool.
   */
  router.post(
    "/sandbox/request",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const method = String(req.body?.method ?? "GET").toUpperCase();
      const pathname = String(req.body?.path ?? "");
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) {
        res.status(400).json({ error: "bad_method", message: t().http.sandbox.badMethod });
        return;
      }
      if (!/^\/(v1|mcp|cdp|json)(\/|$|\?)/.test(pathname)) {
        res.status(400).json({ error: "bad_path", message: t().http.sandbox.badPath });
        return;
      }
      const backend = await sandboxFetch(pathname, {
        method,
        headers: req.body?.body !== undefined ? { "content-type": "application/json" } : undefined,
        body: req.body?.body !== undefined ? JSON.stringify(req.body.body) : undefined,
      });
      const text = await backend.text();
      res.status(backend.status).json({
        status: backend.status,
        contentType: backend.headers.get("content-type"),
        body: text.length > 200_000 ? `${text.slice(0, 200_000)}\n${t().http.sandbox.truncated}` : text,
      });
    }),
  );

  router.get(
    "/sandbox/terminal-url",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const backend = await sandboxFetch("/v1/shell/terminal-url");
      const json = (await backend.json()) as { success?: boolean; data?: string };
      res.json({ ok: Boolean(json.success), url: json.data ?? null });
    }),
  );

  // Interactive terminals only: see TerminalRegistry for why the sandbox's own list is not used.
  const terminals = new TerminalRegistry(db);
  router.get(
    "/sandbox/shell-sessions",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const state = await container.inspect();
        const sessions = terminals.list(state.startedAt, state.running).map((t) => ({
          id: t.id,
          status: "ready",
          workingDir: cfg.sandbox.containerWorkspaceDir,
          lastUsedAt: new Date(t.createdAt).toISOString(),
        }));
        res.json({ sessions });
      } catch {
        res.status(502).json({ error: "sessions_unavailable", message: t().http.sandbox.terminalsUnavailable });
      }
    }),
  );

  router.post(
    "/sandbox/shell-sessions",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      // The terminal page attaches only to sessions made here, not to /v1/shell/sessions/create ones.
      const backend = await sandboxFetch("/v1/shell/terminal-url", {}, 15_000);
      const result = (await backend.json().catch(() => null)) as { success?: boolean; data?: unknown } | null;
      let id: string | null = null;
      try {
        id = typeof result?.data === "string" ? new URL(result.data).searchParams.get("session_id") : null;
      } catch {
        id = null;
      }
      if (!backend.ok || !result?.success || !id || !TERMINAL_ID.test(id)) {
        res.status(502).json({ message: t().http.sandbox.terminalCreateFailed });
        return;
      }
      terminals.add(id);
      res.status(201).json({ id });
    }),
  );
  router.delete(
    "/sandbox/shell-sessions/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const id = String(req.params.id);
      if (!TERMINAL_ID.test(id)) {
        res.status(400).json({ message: t().http.sandbox.badTerminal });
        return;
      }
      if (!terminals.has(id)) {
        res.status(404).json({ message: t().http.sandbox.terminalGone });
        return;
      }
      try {
        await exitTerminal(container.backend(), id);
      } catch {
        res.status(502).json({ message: t().http.sandbox.terminalCloseFailed });
        return;
      }
      terminals.remove(id);
      res.json({ ok: true });
    }),
  );

  /**
   * Upload a file into the sandbox through the control plane. The browser never
   * gets a direct sandbox credential; the server relays to the sandbox API.
   */
  router.post(
    "/sandbox/upload",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const contentBase64 = typeof req.body?.contentBase64 === "string" ? req.body.contentBase64 : "";
      if (!name || !contentBase64) {
        res.status(400).json({ error: "bad_request", message: t().http.files.uploadMissing });
        return;
      }
      const buffer = Buffer.from(contentBase64, "base64");
      if (buffer.byteLength > 25 * 1024 * 1024) {
        res.status(413).json({ error: "too_large", message: t().http.files.uploadTooLarge });
        return;
      }
      const safeName = name.replace(/[^\w.\-()\u4e00-\u9fa5]+/g, "_").slice(-120) || "upload.bin";
      // Raw attachments land in a fixed workspace directory instead of the
      // workspace root. An explicit `dir` is still honoured for generic callers.
      const explicitDir = typeof req.body?.dir === "string" && req.body.dir.trim() ? req.body.dir.trim() : null;
      const requestedDir = explicitDir ?? `${cfg.sandbox.containerWorkspaceDir}/uploads`;
      const dirCheck = requireAbsoluteSandboxPath(requestedDir);
      if (!dirCheck.ok) {
        res.status(400).json({ error: "bad_path", message: dirCheck.message });
        return;
      }
      const dir = dirCheck.path;
      // Only the fixed default uploads directory is created automatically. An
      // explicit `dir` keeps the previous contract: the caller's directory must
      // already exist, and the API never creates an arbitrary sandbox path.
      if (!explicitDir) {
        const mkdir = await runSandboxCommand(`mkdir -p -- ${shellQuote(dir)}`);
        if (!mkdir.ok) {
          res.status(502).json({
            error: "mkdir_failed",
            message: mkdir.message ?? t().http.files.uploadDirFailed,
            detail: mkdir.output.slice(0, 500),
          });
          return;
        }
        const dirStat = await statSandboxPath(dir);
        if (!dirStat.exists || !dirStat.isDirectory) {
          res.status(502).json({ error: "mkdir_unverified", message: t().http.files.uploadDirUnverified });
          return;
        }
      }
      // A short random segment prevents two same-millisecond uploads with the same
      // name from overwriting each other.
      const target = `${dir === "/" ? "" : dir}/${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`;
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(buffer)]), safeName);
      form.append("path", target);
      const backend = await container.fetch("/v1/file/upload", {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      const json = (await backend.json()) as { success?: boolean; message?: string };
      if (!backend.ok || json.success === false) {
        res.status(502).json({ error: "upload_failed", message: json.message ?? t().http.files.uploadFailed });
        return;
      }
      const kind =
        /^image\//.test(String(req.body?.mime ?? "")) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(safeName)
          ? "image"
          : "file";
      res.json({ path: target, name: safeName, kind, size: buffer.byteLength });
    }),
  );

  router.get(
    "/sandbox/context",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      res.json({ context: await pa.sandboxContext() });
    }),
  );
}
