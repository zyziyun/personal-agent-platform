import type { Request, Response, Router } from "express";
import { normalizeSite, VaultError, type Vault } from "../../vault.js";
import { t } from "../../i18n/index.js";
import { asyncHandler, ctxOf, param, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";
import { OWNER_USER_ID } from "../../auth/owner.js";

/** The password vault: saved sign-ins and site scripts. */
export function mountVaultRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, track } = scope;
  // The account's saved sign-ins. A password is returned by one call only, to the signed-in person who asks for it.
  // Only the account this runtime belongs to: a request that reached another account's runtime gets nothing.
  const vault = (req: Request, res: Response): Vault | null => {
    res.setHeader("Cache-Control", "no-store");
    const own =
      context.vault && ctxOf(req).session!.ownerId === (cfg.runtimeUserId ?? OWNER_USER_ID) ? context.vault : null;
    if (!own) res.status(404).json({ error: "not_found" });
    return own;
  };
  const vaultFailure = (res: Response, err: unknown): void => {
    if (!(err instanceof VaultError)) throw err;
    res.status(err.status).json({ error: err.code, message: err.message });
  };
  router.get(
    "/vault",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      const site = typeof req.query.site === "string" ? normalizeSite(req.query.site) : null;
      // The kept sign-in steps carry selectors and placeholders only, never a value.
      res.json({
        entries: site ? v.matching(site) : v.list(),
        scripts: site
          ? []
          : v.scripts().map(({ site: s, successes, failures, lastNote, updatedAt, steps }) => ({
              site: s,
              successes,
              failures,
              lastNote,
              updatedAt,
              steps: steps.length,
            })),
      });
    }),
  );
  router.post(
    "/vault",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      try {
        res.status(201).json({
          entry: v.create({
            site: req.body?.site,
            username: req.body?.username,
            password: req.body?.password,
            method: req.body?.method,
          }),
        });
        track(req, "vault_save", { method: req.body?.method === "google" ? "google" : "password" });
      } catch (err) {
        vaultFailure(res, err);
      }
    }),
  );
  router.put(
    "/vault/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      try {
        const entry = v.update(param(req, "id"), {
          site: req.body?.site,
          username: req.body?.username,
          password: req.body?.password,
          method: req.body?.method,
        });
        if (entry) res.json({ entry });
        else res.status(404).json({ error: "not_found", message: t().http.vault.noEntry });
      } catch (err) {
        vaultFailure(res, err);
      }
    }),
  );
  router.delete(
    "/vault/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      if (v.remove(param(req, "id"))) res.json({ ok: true });
      else res.status(404).json({ error: "not_found", message: t().http.vault.noEntry });
    }),
  );
  router.delete(
    "/vault/scripts/:site",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      if (v.forgetScript(param(req, "site"))) res.json({ ok: true });
      else res.status(404).json({ error: "not_found", message: t().http.vault.noScript });
    }),
  );
  router.post(
    "/vault/:id/reveal",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const v = vault(req, res);
      if (!v) return;
      const password = v.secret(param(req, "id"));
      if (password === null) res.status(404).json({ error: "not_found", message: t().http.vault.noSecret });
      else res.json({ password });
    }),
  );
}
