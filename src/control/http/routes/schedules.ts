import type { Request, Router } from "express";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Scheduled and recurring tasks. */
export function mountSchedulesRoutes(router: Router, scope: ApiScope): void {
  const { context, track } = scope;
  // Scheduled and recurring tasks: created by asking in the main session, managed here.
  // A schedule that is not the account's is not found, whatever the service would say about it.
  const ownSchedule = (req: Request): boolean =>
    context.tasks.listSchedules(ctxOf(req).session!.ownerId).some((s) => s.id === param(req, "id"));
  router.get(
    "/schedules",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({ schedules: context.tasks.listSchedules(ctxOf(req).session!.ownerId) });
    }),
  );
  // Edit a schedule from the page: any of title, instruction, schedule (the whole new rule), needsBrowser, condition (null removes it).
  router.patch(
    "/schedules/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (!ownSchedule(req)) {
        res.status(404).json({ error: "schedule_refused", message: t().http.tasks.scheduleNotFound });
        return;
      }
      const changed = context.tasks.updateScheduleFor(ctxOf(req).session!.ownerId, {
        id: param(req, "id"),
        title: body.title,
        instruction: body.instruction,
        schedule: body.schedule,
        needsBrowser: body.needsBrowser,
        condition: body.condition,
      });
      if (changed.ok) {
        track(req, "schedule_edit");
        res.json({ message: changed.message, schedule: changed.schedule });
        return;
      }
      res.status(409).json({ error: "schedule_refused", message: changed.error });
    }),
  );
  router.post(
    "/schedules/:id/:action",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const action = param(req, "action");
      const userId = ctxOf(req).session!.ownerId;
      if (!ownSchedule(req)) {
        res.status(404).json({ error: "schedule_refused", message: t().http.tasks.scheduleNotFound });
        return;
      }
      try {
        if (action === "run") {
          res.json(context.tasks.runScheduleNow(param(req, "id"), userId));
          track(req, "schedule_action", { action });
          return;
        }
        if (action !== "pause" && action !== "resume" && action !== "cancel") {
          res.status(404).json({ error: "not_found" });
          return;
        }
        res.json(context.tasks.changeSchedule(param(req, "id"), userId, action));
        track(req, "schedule_action", { action });
      } catch (err) {
        res.status(409).json({
          error: "schedule_refused",
          message: err instanceof Error ? err.message : t().http.tasks.actionFailed,
        });
      }
    }),
  );
}
