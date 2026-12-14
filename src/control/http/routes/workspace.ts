import type { Router } from "express";
import { workspacePrefix } from "../../auth/workspaceHost.js";
import { getUser } from "../../auth/owner.js";
import { COOKIE_NAMES, clearSessionCookies, sessionCookies } from "../../auth/sessions.js";
import { safeRedirectPath } from "../../auth/tickets.js";
import { t } from "../../i18n/index.js";
import { originAllowed } from "../security.js";
import { asyncHandler, requireKind, requireSession, workspaceOrigin } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** The workspace companion origin: tickets, its session and sign-out. */
export function mountWorkspaceRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, sessions, tickets, db } = scope;
  router.post(
    "/workspace/ticket",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const issued = tickets.issue(ctx.session!.id);
      // A member's workspace lives under its own path prefix on the shared companion origin.
      const prefix = context.runtimeForUser ? workspacePrefix(getUser(db, ctx.session!.ownerId)!.username) : "";
      const next = prefix + safeRedirectPath(typeof req.body?.next === "string" ? req.body.next : "/");
      const origin = workspaceOrigin(ctx, cfg);
      res.json({
        ticket: issued.ticket,
        expiresAt: issued.expiresAt,
        origin,
        url: `${origin}${prefix}/_bootstrap?ticket=${encodeURIComponent(issued.ticket)}&next=${encodeURIComponent(next)}`,
      });
    }),
  );

  router.get(
    "/workspace/session",
    requireKind("workspace"),
    asyncHandler(async (_req, res, ctx) => {
      const owner = ctx.session ? getUser(db, ctx.session.ownerId) : null;
      res.json({
        authenticated: Boolean(ctx.session),
        kind: "workspace",
        username: owner?.username ?? null,
        expiresAt: ctx.session?.expiresAt ?? null,
      });
    }),
  );

  router.post(
    "/workspace/refresh",
    requireKind("workspace"),
    requireSession,
    asyncHandler(async (_req, res, ctx) => {
      const fromAllowedOrigin =
        Boolean(ctx.origin) &&
        (originAllowed(cfg, "workspace", ctx.origin) || originAllowed(cfg, "primary", ctx.origin));
      if (!fromAllowedOrigin) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      const renewed = sessions.heartbeat(ctx.session!);
      if (!renewed) {
        res.setHeader("Set-Cookie", clearSessionCookies("workspace", ctx.secure));
        res.status(401).json({ error: "session_expired", message: t().http.session.workspaceExpired });
        return;
      }
      const csrf = ctx.cookies[COOKIE_NAMES.workspace.csrf] ?? "";
      res.setHeader(
        "Set-Cookie",
        sessionCookies("workspace", ctx.cookies[COOKIE_NAMES.workspace.session]!, csrf, {
          secure: ctx.secure,
          ttlMs: cfg.sessionTtlMs,
        }),
      );
      res.json({ ok: true, expiresAt: renewed.expiresAt });
    }),
  );

  router.post(
    "/workspace/logout",
    requireKind("workspace"),
    requireSession,
    asyncHandler(async (_req, res, ctx) => {
      context.browser.releaseViewersForSession(ctx.session!.id);
      sessions.revoke(ctx.session!.id, "workspace-logout");
      res.setHeader("Set-Cookie", clearSessionCookies("workspace", ctx.secure));
      res.json({ ok: true });
    }),
  );
}
