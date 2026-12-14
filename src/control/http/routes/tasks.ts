import type { Router } from "express";
import { TASK_FILTERS, type TaskFilter } from "../../../common/taskList.js";
import { DailyLimitError } from "../../quota.js";
import { TaskCursorError } from "../../tasks/taskService/index.js";
import { TurnConflictError } from "../../codex/manager.js";
import { t } from "../../i18n/index.js";
import { requireWorkspaceFilePath } from "../../documents/paths.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** The task list, creating tasks and the per-task actions. */
export function mountTasksRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, track, browserState } = scope;
  // The task list: counts by status, then one filtered page at a time (keyset cursor).
  router.get(
    "/tasks",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const filter = String(req.query.filter ?? "all") as TaskFilter;
      const query = typeof req.query.q === "string" ? req.query.q : "";
      const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : null;
      if (!TASK_FILTERS.includes(filter) || query.length > 200) {
        res.status(400).json({ error: "bad_request", message: t().http.tasks.badFilter });
        return;
      }
      const { asking, decorate } = await browserState(ctxOf(req).session!.ownerId);
      try {
        const page = context.tasks.page({
          userId: ctxOf(req).session!.ownerId,
          filter,
          query,
          cursor,
          limit: Number(req.query.limit ?? 30) || 30,
          asking,
        });
        res.setHeader("Cache-Control", "no-store");
        res.json({ ...page, tasks: page.tasks.map(decorate) });
      } catch (err) {
        if (!(err instanceof TaskCursorError)) throw err;
        res.status(400).json({ error: "bad_request", message: err.message });
      }
    }),
  );

  router.post(
    "/tasks",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      try {
        const b = req.body ?? {};
        if (typeof b.text !== "string" || typeof b.clientMessageId !== "string")
          throw new Error(t().http.tasks.badMessage);
        const attachments = Array.isArray(b.attachments)
          ? b.attachments.map((a: { path?: unknown; kind?: unknown; name?: unknown }) => {
              if (!a || typeof a.path !== "string") throw new Error(t().http.tasks.badAttachment);
              const checked = requireWorkspaceFilePath(a.path, cfg.sandbox.containerWorkspaceDir);
              if (!checked.ok) throw new Error(checked.message);
              return {
                path: checked.path,
                kind: a.kind === "image" ? ("image" as const) : ("file" as const),
                name: typeof a.name === "string" ? a.name : "",
              };
            })
          : [];
        const result = context.tasks.submit({
          userId: ctxOf(req).session!.ownerId,
          text: b.text,
          clientMessageId: b.clientMessageId,
          attachments,
          relatedTaskId: typeof b.relatedTaskId === "string" ? b.relatedTaskId : null,
          locale: typeof b.locale === "string" ? b.locale : null,
          platform: req.get("x-client-platform") ?? null,
        });
        if (!result.duplicate)
          track(req, "task_submit", {
            attachments: attachments.length,
            images: attachments.filter((a: { kind: string }) => a.kind === "image").length,
            reference: typeof b.relatedTaskId === "string",
          });
        res.status(result.duplicate ? 200 : 202).json(result);
      } catch (err) {
        if (err instanceof DailyLimitError) {
          res.status(429).json({ error: "daily_limit", message: err.message, resetsAt: err.resetsAt });
          return;
        }
        res.status(err instanceof TurnConflictError ? 409 : 400).json({
          error: "task_submit_failed",
          message: err instanceof Error ? err.message : t().http.tasks.submitFailed,
        });
      }
    }),
  );

  router.post(
    "/tasks/:id/stop",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      try {
        await context.tasks.stop(param(req, "id"));
        track(req, "task_stop");
        res.json({ ok: true });
      } catch (err) {
        res
          .status(409)
          .json({ error: "stop_failed", message: err instanceof Error ? err.message : t().http.tasks.stopFailed });
      }
    }),
  );
  router.post("/tasks/:id/archive", requireKind("primary"), requireSession, (req, res) => {
    const id = param(req, "id");
    if (!context.tasks.belongsTo(id, ctxOf(req).session!.ownerId)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    try {
      context.tasks.archive(id);
      track(req, "task_archive");
      res.json({ ok: true });
    } catch (err) {
      res
        .status(409)
        .json({ error: "archive_refused", message: err instanceof Error ? err.message : t().http.tasks.archiveFailed });
    }
  });
  router.post(
    "/tasks/:id/retry-planning",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      try {
        context.tasks.retryPlanning(param(req, "id"));
        track(req, "task_retry");
        res.json({ ok: true });
      } catch (err) {
        res
          .status(409)
          .json({ error: "retry_refused", message: err instanceof Error ? err.message : t().http.tasks.retryRefused });
      }
    }),
  );

  // One of the account's tasks, for a console address that names it (`/u/<name>/tasks/<id>`).
  router.get("/tasks/:id", requireKind("primary"), requireSession, (req, res) => {
    const id = param(req, "id");
    const row = context.tasks.belongsTo(id, ctxOf(req).session!.ownerId) ? context.tasks.get(id) : null;
    if (!row) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ task: context.tasks.view(row) });
  });
}
