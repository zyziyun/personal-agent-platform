import type { Request, Response, NextFunction, Router } from "express";
import { publicPayload } from "../../auth/policy.js";
import { getUser } from "../../auth/owner.js";
import { t } from "../../i18n/index.js";
import { UNSAFE_METHODS, guardUnsafe } from "../security.js";
import { ctxOf } from "./shared.js";
import type { ApiScope } from "./scope.js";

/**
 * Guards every API request passes before any route group: CORS for the two
 * companion endpoints, CSRF and origin checks on writes, and identity-scoped
 * ownership checks. CSRF is enforced here; the companion origin relies on its
 * Origin allowlist because third-party sandbox UIs cannot send our CSRF header.
 */
export function mountGuards(router: Router, scope: ApiScope): void {
  const { context, cfg, sessions, agent, db } = scope;
  /**
   * Cross-origin access is granted to exactly two companion endpoints that the
   * control plane must call from a different origin: reading the companion
   * session and renewing it. Sandbox writes are never cross-origin enabled.
   */
  const companionCorsPaths = new Set(["/workspace/session", "/workspace/refresh"]);
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!companionCorsPaths.has(req.path)) {
      next();
      return;
    }
    const origin = req.get("origin");
    if (origin && cfg.primaryOrigins.some((o) => o.replace(/\/+$/, "") === origin.replace(/\/+$/, ""))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-client-platform, x-pa-locale");
      res.setHeader("Access-Control-Allow-Methods", req.path === "/workspace/refresh" ? "POST,OPTIONS" : "GET,OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  router.use((req, res, next) => {
    const ctx = ctxOf(req);
    if (!ctx.session) {
      next();
      return;
    }
    if (UNSAFE_METHODS.has(req.method)) {
      // Companion renewal is invoked from the control-plane origin; it is the one
      // explicitly allowed cross-origin write and carries no user payload.
      const isCompanionRenew =
        req.path === "/workspace/refresh" &&
        ctx.kind === "workspace" &&
        Boolean(ctx.origin) &&
        cfg.primaryOrigins.some((o) => o.replace(/\/+$/, "") === (ctx.origin ?? "").replace(/\/+$/, ""));
      if (isCompanionRenew) {
        next();
        return;
      }
      const requireCsrf = ctx.kind === "primary";
      const result = guardUnsafe(cfg, ctx, req.get("x-csrf-token") ?? undefined, sessions, { requireCsrf });
      if (!result.ok) {
        res.status(result.status).json({ error: result.code, message: result.message });
        return;
      }
    }
    next();
  });

  // Identity-scoped ledger access. Shared sandbox surfaces remain trusted-user facilities.
  router.use((req, res, next) => {
    const ctx = ctxOf(req);
    if (!ctx.session) {
      next();
      return;
    }
    const user = getUser(db, ctx.session.ownerId);
    if (!user) {
      res.status(401).json({ error: "unauthenticated" });
      return;
    }
    const restricted = user.role !== "owner";
    const pathname = req.path.toLowerCase().replace(/\/+$/, "");
    const ownerPaths = [
      "/usage",
      "/analytics/report",
      "/settings",
      "/models",
      "/capabilities",
      "/sandbox/context",
      "/documents/provision",
      "/gadget/history",
    ];
    if (restricted && ownerPaths.some((p) => pathname === p || pathname.startsWith(p + "/"))) {
      res.status(403).json({ error: "forbidden", message: t().http.common.ownerOnly });
      return;
    }
    const match = /^\/(conversations|tasks)\/([^/]+)/i.exec(req.path);
    if (match) {
      const id = decodeURIComponent(match[2]);
      const own =
        match[1].toLowerCase() === "tasks"
          ? context.tasks.belongsTo(id, user.id)
          : agent.getConversation(id)?.owner_id === user.id;
      if (!own) {
        res.status(404).json({ error: "not_found" });
        return;
      }
    }
    const approval = /^\/approvals\/([^/]+)\/respond/i.exec(req.path);
    if (approval) {
      const row = db
        .prepare("SELECT c.owner_id FROM server_requests r JOIN conversations c ON c.id=r.conversation_id WHERE r.id=?")
        .get(decodeURIComponent(approval[1])) as { owner_id: string } | undefined;
      if (row?.owner_id !== user.id) {
        res.status(404).json({ error: "not_found" });
        return;
      }
    }
    if (restricted) {
      const json = res.json.bind(res);
      res.json = (body: unknown) => json(publicPayload(body));
      // Legacy free-form conversations are owner-only; member execution always uses tasks.
      if (pathname === "/conversations" && req.method !== "GET") {
        res.status(403).json({ error: "forbidden", message: t().http.common.useMainChat });
        return;
      }
    }
    next();
  });
}
