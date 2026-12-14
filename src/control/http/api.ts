import express, { type Router } from "express";
import type { AppContext } from "../context.js";
import { createApiScope } from "./routes/scope.js";
import { mountGuards } from "./routes/guards.js";
import { mountSupportRoutes } from "./routes/support.js";
import { mountAuthRoutes } from "./routes/auth.js";
import { mountAnalyticsRoutes } from "./routes/analytics.js";
import { mountAccountRoutes } from "./routes/account.js";
import { mountStatusRoutes } from "./routes/status.js";
import { mountVoiceRoutes } from "./routes/voice.js";
import { mountPushRoutes } from "./routes/push.js";
import { mountConversationsRoutes } from "./routes/conversations.js";
import { mountShareRoutes } from "./routes/share.js";
import { mountWidgetsRoutes } from "./routes/widgets.js";
import { mountTasksRoutes } from "./routes/tasks.js";
import { mountGadgetRoutes } from "./routes/gadget.js";
import { mountSchedulesRoutes } from "./routes/schedules.js";
import { mountKbRoutes } from "./routes/kb.js";
import { mountBrowserRoutes } from "./routes/browser.js";
import { mountVaultRoutes } from "./routes/vault.js";
import { mountEventsRoutes } from "./routes/events.js";
import { mountSettingsRoutes } from "./routes/settings.js";
import { mountDevicesRoutes } from "./routes/devices.js";
import { mountSandboxRoutes } from "./routes/sandbox.js";
import { mountFilesRoutes } from "./routes/files.js";
import { mountDocumentsRoutes } from "./routes/documents.js";
import { mountMapsRoutes } from "./routes/maps.js";
import { mountCamerasRoutes } from "./routes/cameras.js";
import { mountWorkspaceRoutes } from "./routes/workspace.js";


/**
 * The control plane's JSON API, one route group per domain under ./routes.
 * Groups mount in this order and Express matches in registration order, so the
 * guards come first and a group never shadows a route of a later one.
 */
export function createApiRouter(context: AppContext): Router {
  const router = express.Router();
  const scope = createApiScope(context);
  mountGuards(router, scope);
  mountSupportRoutes(router, scope);
  mountAuthRoutes(router, scope);
  mountAnalyticsRoutes(router, scope);
  mountAccountRoutes(router, scope);
  mountStatusRoutes(router, scope);
  mountVoiceRoutes(router, scope);
  mountPushRoutes(router, scope);
  mountConversationsRoutes(router, scope);
  mountShareRoutes(router, scope);
  mountWidgetsRoutes(router, scope);
  mountTasksRoutes(router, scope);
  mountGadgetRoutes(router, scope);
  mountSchedulesRoutes(router, scope);
  mountKbRoutes(router, scope);
  mountBrowserRoutes(router, scope);
  mountVaultRoutes(router, scope);
  mountEventsRoutes(router, scope);
  mountSettingsRoutes(router, scope);
  mountDevicesRoutes(router, scope);
  mountSandboxRoutes(router, scope);
  mountFilesRoutes(router, scope);
  mountDocumentsRoutes(router, scope);
  mountMapsRoutes(router, scope);
  mountCamerasRoutes(router, scope);
  mountWorkspaceRoutes(router, scope);
  return router;
}
