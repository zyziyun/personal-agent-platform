import type { Router } from "express";
import { createSupportRequest, reviewSupportRequest, supportQueue, SupportError } from "../../support.js";
import { feedbackOf, feedbackQueue, setFeedback } from "../../feedback.js";
import { t } from "../../i18n/index.js";
import { originAllowed } from "../security.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Support requests and AI-reply feedback, plus the owner's review queue for both. */
export function mountSupportRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, sessions, db, track } = scope;
  // Public requests need a same-site Origin even without a signed-in session.
  // The bounded IP bucket is transient and does not write contact/IP data to logs.
  const publicRequests = new Map<string, { since: number; count: number }>();
  router.post(
    "/support/requests",
    requireKind("primary"),
    asyncHandler(async (req, res) => {
      const ctx = ctxOf(req);
      if (!ctx.origin || !originAllowed(cfg, ctx.kind, ctx.origin)) {
        res.status(403).json({ error: "origin_denied" });
        return;
      }
      if (!ctx.session) {
        const now = Date.now();
        for (const [key, value] of publicRequests) if (now - value.since > 3600000) publicRequests.delete(key);
        const bucket = publicRequests.get(ctx.ip) ?? { since: now, count: 0 };
        if (bucket.count >= 4 || (publicRequests.size >= 1000 && !publicRequests.has(ctx.ip))) {
          res.status(429).json({ error: "rate_limited", message: t().http.common.tooFrequent });
          return;
        }
        bucket.count++;
        publicRequests.set(ctx.ip, bucket);
      }
      try {
        const userId = ctx.session?.ownerId ?? null;
        const taskDb =
          req.body?.kind === "content" && userId && context.runtimeForUser
            ? (await context.runtimeForUser(userId)).db
            : db;
        if (ctx.session && !sessions.isLive(ctx.session.id)) {
          res.status(401).json({ error: "unauthenticated" });
          return;
        }
        const id = createSupportRequest(db, userId, req.body ?? {}, Date.now(), taskDb);
        track(req, "support_request", { kind: req.body?.kind });
        res.status(201).json({ id });
      } catch (err) {
        if (!(err instanceof SupportError)) throw err;
        res.status(err.status).json({ error: err.code, message: err.message });
      }
    }),
  );
  // 👍 / 👎 on an AI reply (src/control/feedback.ts): the account's own votes, and setting one.
  router.get("/support/feedback", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ratings: feedbackOf(db, ctxOf(req).session!.ownerId) });
  });
  router.put(
    "/support/feedback/:task",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const userId = ctxOf(req).session!.ownerId;
      try {
        const taskDb = context.runtimeForUser ? (await context.runtimeForUser(userId)).db : db;
        const rating = setFeedback(db, userId, param(req, "task"), req.body ?? {}, taskDb);
        if (rating)
          track(req, "message_feedback", {
            rating,
            note: Boolean(typeof req.body?.note === "string" && req.body.note.trim()),
          });
        res.json({ rating });
      } catch (err) {
        if (!(err instanceof SupportError)) throw err;
        res.status(err.status).json({ error: err.code, message: err.message });
      }
    }),
  );
  router.get("/settings/support/feedback", requireKind("primary"), requireSession, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ feedback: feedbackQueue(db) });
  });
  router.get("/settings/support", requireKind("primary"), requireSession, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ requests: supportQueue(db) });
  });
  router.post("/settings/support/:id/review", requireKind("primary"), requireSession, (req, res) => {
    try {
      reviewSupportRequest(db, param(req, "id"), req.body?.decision);
      res.json({ ok: true });
    } catch (err) {
      if (!(err instanceof SupportError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
    }
  });
}
