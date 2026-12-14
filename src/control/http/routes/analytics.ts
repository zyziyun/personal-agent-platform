import type { Router } from "express";
import { CLIENT_EVENTS } from "../../../common/analytics.js";
import { usageReport } from "../../usage.js";
import { t } from "../../i18n/index.js";
import { originAllowed } from "../security.js";
import { asyncHandler, ctxOf, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Product analytics events from the console, the owner's report and token usage. */
export function mountAnalyticsRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, db, track } = scope;
  // Events the console reports (src/common/analytics.ts). Signed out, only the sign-in page's view is
  // accepted, from this site and at most a few per address per hour; signed in, a few hundred per account.
  const reported = new Map<string, { since: number; count: number }>();
  router.post("/analytics", requireKind("primary"), (req, res) => {
    const ctx = ctxOf(req);
    const name = req.body?.name;
    if (!(CLIENT_EVENTS as readonly string[]).includes(name) || (!ctx.session && name !== "auth_view")) {
      res.status(400).json({ error: "bad_event" });
      return;
    }
    if (!ctx.session && (!ctx.origin || !originAllowed(cfg, ctx.kind, ctx.origin))) {
      res.status(403).json({ error: "origin_denied" });
      return;
    }
    const now = Date.now(),
      key = ctx.session?.ownerId ?? `ip:${ctx.ip}`,
      limit = ctx.session ? 300 : 30;
    for (const [k, v] of reported) if (now - v.since > 3600000) reported.delete(k);
    const bucket = reported.get(key) ?? { since: now, count: 0 };
    if (bucket.count >= limit || (reported.size >= 5000 && !reported.has(key))) {
      res.status(429).json({ error: "rate_limited" });
      return;
    }
    bucket.count++;
    reported.set(key, bucket);
    track(req, name, req.body?.props);
    res.status(204).end();
  });
  router.get("/analytics/report", requireKind("primary"), requireSession, (req, res) => {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    if (![7, 30, 90].includes(days)) {
      res.status(400).json({ error: "invalid_days", message: t().http.common.badDays });
      return;
    }
    if (!context.analytics) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(context.analytics.report(cfg, days));
  });
  router.get(
    "/usage",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const days = req.query.days === undefined ? 30 : Number(req.query.days);
      if (![7, 30, 90].includes(days)) {
        res.status(400).json({ error: "invalid_days", message: t().http.common.badDays });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.json(usageReport(db, cfg, days));
    }),
  );
}
