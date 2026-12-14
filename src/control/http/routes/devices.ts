import type { Router } from "express";
import { DEVICE_KINDS, type DeviceKind } from "../../deviceLink.js";
import { audit } from "../../db.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/** The account's phone, linked devices and the iOS device bridge. */
export function mountDevicesRoutes(router: Router, scope: ApiScope): void {
  const { context, db } = scope;
  // The account's own phone: whether it has one (host USB for the owner, or a linked Mac) and whether it is connected.
  // The screen itself is a WebSocket (PhoneGateway).
  router.get(
    "/phone",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const userId = ctxOf(req).session!.ownerId;
      if (!context.phone?.available(userId)) {
        res.json({ available: false, device: null });
        return;
      }
      const status = await context.phone.status(userId);
      res.json({ available: true, reachable: status !== null, device: status?.device ?? null });
    }),
  );
  // The screen now, for a task card that used the phone.
  router.get(
    "/phone/screenshot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const shot = await context.phone?.screenshot(ctxOf(req).session!.ownerId);
      if (!shot) {
        res.status(404).json({ error: "phone_unavailable", message: t().http.phone.notConnected });
        return;
      }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.type).send(shot.body);
    }),
  );

  // Macs this account linked to offer their phones (the app's bridge dials in with the token, DeviceLinks),
  // as kind "ios", iPhones the iOS app linked to offer their photos, reminders and calendar (iosDevice.ts), and as kind "android",
  // phones the Android app linked (docs/EXEC-ENVS.md).
  // The token is returned once, to the console that asked for it, which hands it to the app.
  const linkKind = (raw: unknown): DeviceKind | null =>
    raw === undefined || raw === "" ? "mac" : (DEVICE_KINDS.find((k) => k === raw) ?? null);
  router.get("/device-links", requireKind("primary"), requireSession, (req, res) => {
    const kind = linkKind(req.query.kind);
    if (!kind) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const ownerId = ctxOf(req).session!.ownerId;
    // `envs`: this account's agent has the execution environments (docs/EXEC-ENVS.md), so a phone's own browser is worth a switch.
    const envs =
      context.cfg.execEnvs === true &&
      (!context.cfg.execEnvsOwnerOnly || ownerId === (context.cfg.runtimeUserId ?? OWNER_USER_ID));
    res.json({ links: context.deviceLinks?.list(ownerId, kind) ?? [], envs });
  });
  router.post("/device-links", requireKind("primary"), requireSession, (req, res) => {
    if (!context.deviceLinks) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const kind = linkKind(req.body?.kind);
    if (!kind) {
      res.status(400).json({ error: "bad_request" });
      return;
    }
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const { link, token } = context.deviceLinks.create(ctxOf(req).session!.ownerId, name, kind);
    audit(db, kind === "mac" ? "device_link_created" : `${kind}_link_created`, link.id, ctxOf(req).ip);
    res.setHeader("Cache-Control", "no-store");
    res.json({ link, token });
  });
  router.delete("/device-links/:id", requireKind("primary"), requireSession, (req, res) => {
    const removed = context.deviceLinks?.revoke(ctxOf(req).session!.ownerId, String(req.params.id)) ?? false;
    if (removed) audit(db, "device_link_revoked", String(req.params.id), ctxOf(req).ip);
    res.status(removed ? 200 : 404).json({ ok: removed });
  });

  // What the account's connected iPhone says about its abilities (photos, reminders, calendar), for the console's list.
  router.get(
    "/ios-device",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const userId = ctxOf(req).session!.ownerId;
      if (!context.deviceLinks?.hasLink(userId, "ios")) {
        res.json({ linked: false, reachable: false, abilities: null });
        return;
      }
      const status = (await context.ios?.status(userId)) ?? null;
      res.json({ linked: true, reachable: status !== null, abilities: status?.abilities ?? null });
    }),
  );
}
