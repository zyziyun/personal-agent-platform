import type { Request, Response, Router } from "express";
import type { AppContext } from "../../context.js";
import { DataError, SANDBOX_SIGN_IN_MS, type Visitor } from "../../share/sharepages.js";
import { pageIdentity } from "../../profile.js";
import { SHARE_NAME } from "../../share/share.js";
import { getUser } from "../../auth/owner.js";
import { serializeCookie } from "../../auth/sessions.js";
import { ctxOf, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Sharepages the account published, and signing visitors in to any sharepage. */
export function mountShareRoutes(router: Router, scope: ApiScope): void {
  const { context, db, track } = scope;
  // Sharepages: the account's published pages and their data, managed from the console as the owner.
  const sharepages = (
    req: Request,
    res: Response,
    run: (userId: string, page: string, share: NonNullable<AppContext["share"]>) => unknown,
  ) => {
    const share = context.share;
    const page = String(req.params.page ?? "");
    if (!share?.data) {
      res.status(404).json({ error: "not_found", message: "Sharepages are not enabled" });
      return;
    }
    if (!SHARE_NAME.test(page)) {
      res.status(400).json({ error: "bad_request", message: "Invalid page name" });
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    try {
      const out = run(ctxOf(req).session!.ownerId, page, share);
      if (out === undefined) res.status(204).end();
      else res.json(out);
    } catch (err) {
      if (!(err instanceof DataError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
    }
  };
  const owner = { owner: true };

  router.get("/sharepages", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ pages: context.share?.data ? context.share.list(ctxOf(req).session!.ownerId) : [] });
  });
  // An owner link: the page with a token in its fragment that lets this account's owner read and write every table, for a while.
  router.post("/sharepages/:page/open", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.exists(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
      track(req, "sharepage_open", {});
      return { url: `${share.pageUrl(userId, page)}#cp=${encodeURIComponent(share.data!.ownerToken(userId, page))}` };
    }),
  );
  // A page's cover: only a picture (checked by its bytes), kept long when the address names its version.
  router.get("/sharepages/:page/cover", requireKind("primary"), requireSession, (req, res) => {
    const page = String(req.params.page ?? "");
    const cover = SHARE_NAME.test(page) ? context.share?.cover(ctxOf(req).session!.ownerId, page) : null;
    if (!cover) {
      res.status(404).setHeader("Cache-Control", "no-store");
      res.json({ error: "not_found", message: "No cover" });
      return;
    }
    res.set({
      "Content-Type": cover.type,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": req.query.v === String(cover.at) ? "private, max-age=31536000, immutable" : "private, no-cache",
    });
    res.send(cover.data);
  });
  // Offline: the page answers nobody but its owner here (its files, data and history stay); online again on request.
  router.patch("/sharepages/:page", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (typeof req.body?.offline !== "boolean")
        throw new DataError(400, "INVALID_INPUT", "Send {offline: true} or {offline: false}");
      return share.setOffline(userId, page, req.body.offline);
    }),
  );
  router.delete("/sharepages/:page", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.remove(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
      return undefined;
    }),
  );
  // Collaborators: other people's agents the owner lets maintain a page; a new one's token is shown once, in its invitation.
  router.get("/sharepages/:page/collaborators", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.exists(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
      return { collaborators: share.data!.collaborators(userId, page) };
    }),
  );
  router.post("/sharepages/:page/collaborators", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      track(req, "sharepage_invite", {});
      return share.invite(userId, page, req.body?.label);
    }),
  );
  router.delete("/sharepages/:page/collaborators/:id", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.data!.removeCollaborator(userId, page, String(req.params.id)))
        throw new DataError(404, "COLLABORATOR_NOT_FOUND", "No such collaborator");
      return undefined;
    }),
  );
  // Earlier versions: what publishes replaced, and making one of them the live page again (files only; the data stays).
  router.get("/sharepages/:page/versions", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      const versions = share.versions(userId, page);
      if (!versions) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
      return { versions };
    }),
  );
  router.post("/sharepages/:page/versions/:at/restore", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      const restored = share.restore(userId, page, String(req.params.at));
      track(req, "sharepage_restore", {});
      return restored;
    }),
  );
  router.get("/sharepages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) =>
      share.data!.list(userId, page, String(req.params.table), owner, {
        limit: req.query.limit,
        after: req.query.after,
      }),
    ),
  );
  router.get("/sharepages/:page/tables/:table/export", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      const table = String(req.params.table);
      res.setHeader("Content-Disposition", `attachment; filename="${page}-${table}.json"`);
      return share.data!.exportTable(userId, page, table);
    }),
  );
  router.patch("/sharepages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) =>
      share.data!.setPermission(userId, page, String(req.params.table), req.body?.permission),
    ),
  );
  router.delete("/sharepages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.data!.dropTable(userId, page, String(req.params.table)))
        throw new DataError(404, "TABLE_NOT_FOUND", "The table does not exist");
      return undefined;
    }),
  );
  router.delete("/sharepages/:page/tables/:table/records/:key", requireKind("primary"), requireSession, (req, res) =>
    sharepages(req, res, (userId, page, share) => {
      if (!share.data!.remove(userId, page, String(req.params.table), String(req.params.key), owner))
        throw new DataError(404, "RECORD_NOT_FOUND", "The record does not exist");
      return undefined;
    }),
  );
  // Signing in to a sharepage (a page or mini app any account published): the page sends its visitor here (`.auth/sign-in`);
  // the person is asked once per page whether it may know who they are and use their AI, then goes back with a visitor
  // token in the page address's fragment, which only that page receives. Asked again silently, it only answers.
  const ssoPage = (req: Request): { userId: string; page: string; title: string; url: string } | null => {
    const share = context.share;
    const owner =
      typeof req.query.owner === "string" ? req.query.owner : typeof req.body?.owner === "string" ? req.body.owner : "";
    const page =
      typeof req.query.page === "string" ? req.query.page : typeof req.body?.page === "string" ? req.body.page : "";
    const userId = share?.data && /^[A-Za-z0-9_-]{2,40}$/.test(owner) ? share.userIdOf(owner) : null;
    const facts = userId ? share!.page(userId, page) : null;
    return facts && !facts.offlineAt ? { userId: userId!, page, title: facts.title, url: facts.url } : null;
  };
  // A page learns an account's public id and nickname only (src/control/profile.ts), never its username, email or account id.
  const visitorOf = (userId: string): Visitor => {
    const identity = pageIdentity(db, userId);
    if (!identity) throw new Error("the account has no public id");
    return identity;
  };
  // The account's own sandbox browser (signed in by `pa-share sign-in`): it may sign in to the account's own pages,
  // and to pages the account already allowed; nothing else of the console. Anything else asks a real sign-in.
  const SANDBOX_SSO_COOKIE = "pa_sandbox_sso";
  const sandboxAccount = (req: Request): string | null => {
    const token = ctxOf(req).cookies[SANDBOX_SSO_COOKIE];
    return token ? (context.share?.data?.sandboxAccount(token, "cookie") ?? null) : null;
  };
  router.get("/sharepage-sso/authorize", requireKind("primary"), (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!target) {
      res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" });
      return;
    }
    const share = context.share!;
    const session = ctxOf(req).session;
    const sandbox = session ? null : sandboxAccount(req);
    if (
      sandbox &&
      getUser(db, sandbox) &&
      (sandbox === target.userId || share.data!.granted(target.userId, target.page, visitorOf(sandbox).id))
    ) {
      const visitor = visitorOf(sandbox);
      share.data!.grant(target.userId, target.page, visitor, sandbox);
      res.redirect(
        303,
        share.returnUrl(
          target.userId,
          target.page,
          req.query.return,
          share.data!.visitorToken(target.userId, target.page, visitor),
        ),
      );
      return;
    }
    if (session && share.data!.granted(target.userId, target.page, visitorOf(session.ownerId).id)) {
      const visitor = visitorOf(session.ownerId);
      share.data!.grant(target.userId, target.page, visitor, session.ownerId);
      res.redirect(
        303,
        share.returnUrl(
          target.userId,
          target.page,
          req.query.return,
          share.data!.visitorToken(target.userId, target.page, visitor),
        ),
      );
      return;
    }
    if (req.query.silent === "1") {
      res.redirect(303, share.returnUrl(target.userId, target.page, req.query.return, "none"));
      return;
    }
    const params = new URLSearchParams({
      owner: String(req.query.owner),
      page: target.page,
      return: typeof req.query.return === "string" ? req.query.return : "",
    });
    res.redirect(303, `/sharepage-sso?${params}`);
  });
  // The link `pa-share sign-in` gives the sandbox: keeps the sign-in in that browser, then opens the page signed in.
  router.get("/sharepage-sso/sandbox", requireKind("primary"), (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const share = context.share;
    const userId =
      share?.data && typeof req.query.ticket === "string"
        ? share.data.sandboxAccount(req.query.ticket, "ticket")
        : null;
    const page = typeof req.query.page === "string" ? req.query.page : "";
    if (!userId || !getUser(db, userId)) {
      res.status(403).json({ error: "SIGN_IN_LINK_EXPIRED", message: "The sign-in link has expired; get a new one" });
      return;
    }
    if (!share!.page(userId, page)) {
      res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" });
      return;
    }
    const visitor = visitorOf(userId);
    share!.data!.grant(userId, page, visitor, userId);
    res.setHeader(
      "Set-Cookie",
      serializeCookie({
        name: SANDBOX_SSO_COOKIE,
        value: share!.data!.sandboxToken(userId, "cookie"),
        httpOnly: true,
        secure: ctxOf(req).secure,
        sameSite: "Lax",
        path: "/api/sharepage-sso",
        maxAgeSeconds: SANDBOX_SIGN_IN_MS / 1000,
      }),
    );
    res.redirect(
      303,
      share!.returnUrl(userId, page, req.query.return, share!.data!.visitorToken(userId, page, visitor)),
    );
  });
  // What the sign-in page shows: the page, and (signed in) who would be signed in to it.
  router.get("/sharepage-sso/page", requireKind("primary"), (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    if (!target) {
      res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" });
      return;
    }
    const session = ctxOf(req).session;
    const share = context.share!;
    res.json({
      title: target.title,
      owner: share.usernameOf(target.userId),
      url: target.url,
      cancelUrl: share.returnUrl(target.userId, target.page, req.query.return, "denied"),
      account: session ? visitorOf(session.ownerId) : null,
    });
  });
  router.post("/sharepage-sso/grant", requireKind("primary"), requireSession, (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    if (!target) {
      res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" });
      return;
    }
    const share = context.share!;
    const visitor = visitorOf(ctxOf(req).session!.ownerId);
    share.data!.grant(target.userId, target.page, visitor, ctxOf(req).session!.ownerId);
    track(req, "sharepage_sign_in", {});
    res.json({
      url: share.returnUrl(
        target.userId,
        target.page,
        req.body?.return,
        share.data!.visitorToken(target.userId, target.page, visitor),
      ),
    });
  });
}
