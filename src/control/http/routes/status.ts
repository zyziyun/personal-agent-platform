import type { Router } from "express";
import { API_MIN, API_VERSION } from "../../../common/version.js";
import { appVersion } from "../../../common/build.js";
import { isMember } from "../../auth/policy.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, requireKind, requireSession, workspaceOrigin } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** API version, control-plane status, console presence and the liveness probe. */
export function mountStatusRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, agent, container, hostTokens, db } = scope;
  // The API version this control plane serves: a UI (web or packaged) built for another one says so.
  router.get("/version", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ component: "control", version: appVersion(), api: API_VERSION, apiMin: API_MIN });
  });

  // ------------------------------------------------------------- status/health

  router.get(
    "/status",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const [agentStatus, hostAuth, sandboxState, sandboxReady] = await Promise.all([
        agent.status(),
        cfg.memberRuntime
          ? Promise.resolve({ ok: true, authMethod: null, email: null, planType: null, error: null, expiresAt: null })
          : hostTokens.status(),
        container.inspect(),
        container.isReady(),
      ]);
      // A container stopped for idleness is asleep, not broken; the console's own heartbeat is waking it.
      // A dozing one is up (only its browser is released), so it reports nothing.
      const idle =
        context.idle && context.idle.state !== "running" && context.idle.state !== "dozing" ? context.idle.state : null;
      if (isMember(db, ctxOf(_req).session!.ownerId)) {
        res.json({
          agent: {
            sessionReady: agentStatus.sessionReady,
            lastError: agentStatus.sessionReady ? null : t().http.common.connecting,
          },
          // A member learns that the start failed, not why.
          hostAuth: { ok: hostAuth.ok },
          sandbox: {
            running: sandboxState.running,
            healthy: sandboxReady,
            setupError: context.sandboxSetupError ? t().http.common.connecting : null,
            surfaces: context.sandboxSurfaces,
            idle,
          },
          workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg),
        });
        return;
      }
      // Refresh surfaces on demand so the dashboard is not stuck on stale data;
      // a stopped (idle) container has none, and probing it only waits for timeouts.
      if (sandboxState.running) {
        try {
          context.sandboxSurfaces = await container.surfaces();
        } catch {
          /* keep the previous snapshot */
        }
      }
      res.json({
        agent: agentStatus,
        hostAuth: {
          ok: hostAuth.ok,
          authMethod: hostAuth.authMethod,
          email: hostAuth.email,
          planType: hostAuth.planType,
          error: hostAuth.error,
          expiresAt: hostAuth.expiresAt,
        },
        sandbox: {
          name: container.name,
          running: sandboxState.running,
          healthy: sandboxReady,
          image: sandboxState.image,
          managed: sandboxState.managedLabel === "1",
          setupError: context.sandboxSetupError,
          surfaces: context.sandboxSurfaces,
          idle,
        },
        workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg),
      });
    }),
  );

  /**
   * The console is on a screen (sent every 20 s while it is). Only a beat that
   * says someone touched it lately (`attended`) counts toward keeping the
   * sandbox: together with sandbox use it decides when an idle container is
   * stopped, and a stopped one starts warming up the moment its owner comes
   * back. Older consoles send no flag, so a tab left open for days on one no
   * longer holds the container.
   */
  router.post(
    "/presence",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (req.body?.attended === true) context.idle?.foreground();
      // The device's own push subscription, when it has one: only that device stays quiet while on screen.
      context.push?.presence(ctxOf(req).session!.ownerId, req.body?.endpoint);
      res.json({ ok: true });
    }),
  );

  router.get(
    "/health",
    asyncHandler(async (_req, res) => {
      res.json({ ok: true });
    }),
  );
}
