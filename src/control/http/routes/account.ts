import type { Request, Response, Router } from "express";
import { ProfileError, finishOnboarding, readProfile, saveProfile, syncProfileMemory } from "../../profile.js";
import { getUser } from "../../auth/owner.js";
import { emailTaken, normalizeEmail, visibleEmail } from "../../auth/email.js";
import { consumeAccountCode, verifyAccountCode } from "../../auth/accountCode.js";
import { hashPassword } from "../../auth/passwords.js";
import { MIN_PASSWORD } from "../../auth/invites.js";
import { audit } from "../../db.js";
import { isLocale } from "../../locale.js";
import { t } from "../../i18n/index.js";
import type { RequestContext } from "../security.js";
import { asyncHandler, ctxOf, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** The signed-in account: email and password changes, profile, console language and daily quota. */
export function mountAccountRoutes(router: Router, scope: ApiScope): void {
  const { context, sessions, db, log, track } = scope;
  // A signed-in member changes the password with a code emailed to the account's email; an account
  // that has only the hidden placeholder names an email in the same form, gets the code there, and
  // the change binds it (src/control/auth/accountCode.ts). The owner's password belongs to the
  // deployment (auth/owner.ts), so the owner has none of this. Served by the root router (server.ts).

  /** The member behind the session, the code sender, and the email the code goes to; or the answer already given. */
  const passwordChange = (req: Request, res: Response, ctx: RequestContext) => {
    const user = getUser(db, ctx.session!.ownerId);
    if (!context.accountCodes || !user) {
      res.status(404).json({ error: "not_found" });
      return null;
    }
    if (user.role === "owner") {
      res.status(403).json({ error: "owner_managed", message: t().http.account.ownerManaged });
      return null;
    }
    const bound = visibleEmail(db, user.id);
    const email = bound ?? normalizeEmail(typeof req.body?.email === "string" ? req.body.email : "");
    if (!email) {
      res.status(400).json({ error: "invalid_email", message: t().http.auth.invalidEmail });
      return null;
    }
    return { user, codes: context.accountCodes, email, purpose: bound ? ("password" as const) : ("bind" as const) };
  };

  router.get(
    "/account/security",
    requireKind("primary"),
    requireSession,
    asyncHandler((_req, res, ctx) => {
      const user = getUser(db, ctx.session!.ownerId);
      res.json({
        available: Boolean(context.accountCodes) && user?.role === "member",
        email: user ? visibleEmail(db, user.id) : null,
        minPassword: MIN_PASSWORD,
      });
    }),
  );

  router.post(
    "/account/password/code",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const a = passwordChange(req, res, ctx);
      if (!a) return;
      const sent = await a.codes.send(a.user.id, a.purpose, a.email, ctx.ip);
      if (sent.ok) {
        res.json({ ok: true, retryAfter: sent.retryAfter });
        return;
      }
      if (sent.retryAfter) res.setHeader("Retry-After", String(sent.retryAfter));
      res.status(sent.status).json({
        error: sent.error,
        message: sent.message,
        ...(sent.retryAfter ? { retryAfter: sent.retryAfter } : {}),
      });
    }),
  );

  router.post(
    "/account/password",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const a = passwordChange(req, res, ctx);
      if (!a) return;
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      // Before the code: a password that is too short does not spend one of its tries.
      if (password.length < MIN_PASSWORD) {
        res.status(400).json({ error: "weak_password", message: t().http.auth.weakPassword(MIN_PASSWORD) });
        return;
      }
      const check = verifyAccountCode(
        db,
        a.user.id,
        a.purpose,
        a.email,
        typeof req.body?.code === "string" ? req.body.code : "",
      );
      if (!check.ok) {
        res.status(400).json({ error: `email_code_${check.reason}`, message: t().http.auth.emailCode[check.reason] });
        return;
      }
      const rec = await hashPassword(password);
      db.exec("BEGIN IMMEDIATE");
      try {
        // Only a race gets past this with a taken address: one that was taken when asked got no code.
        const ok =
          consumeAccountCode(db, a.user.id, a.purpose, check.hash) &&
          (a.purpose === "password" ||
            (!emailTaken(db, a.email) &&
              Number(
                db
                  .prepare("UPDATE owners SET email=?,email_placeholder=0 WHERE id=? AND email_placeholder=1")
                  .run(a.email, a.user.id).changes,
              ) > 0));
        if (!ok) {
          db.exec("ROLLBACK");
          res.status(400).json({ error: "email_code_invalid", message: t().http.auth.emailCode.invalid });
          return;
        }
        db.prepare("UPDATE owners SET password_hash=?,password_salt=?,password_params=? WHERE id=?").run(
          rec.hash,
          rec.salt,
          rec.params,
          a.user.id,
        );
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* already rolled back */
        }
        throw err;
      }
      // Every other login of the account ends; this one stays.
      const revoked = sessions.revokeOthersForOwner(a.user.id, ctx.session!.id);
      audit(
        db,
        "account_password_changed",
        `${a.user.username} sessions_revoked=${revoked}${a.purpose === "bind" ? " email_bound" : ""}`,
        ctx.ip,
      );
      track(req, "account_password_changed", { emailBound: a.purpose === "bind" });
      res.json({ ok: true, email: a.email });
    }),
  );

  // The person's profile (src/control/profile.ts), kept centrally (this router is the root one: see server.ts).
  // Each save also rewrites its copy in the account's knowledge base, once that account's runtime is up.
  router.get("/profile", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(readProfile(db, ctxOf(req).session!.ownerId));
  });
  router.put("/profile", requireKind("primary"), requireSession, (req, res) => {
    const userId = ctxOf(req).session!.ownerId;
    let profile;
    try {
      profile = saveProfile(db, userId, req.body?.profile, Date.now(), req.body?.browser);
    } catch (err) {
      if (!(err instanceof ProfileError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    const user = getUser(db, userId);
    void (
      user?.role === "owner" || !context.runtimeForUser
        ? Promise.resolve(db)
        : context.runtimeForUser(userId).then((r) => r.db)
    )
      .then((accountDb) => {
        syncProfileMemory(db, accountDb, userId);
      })
      .catch((err: unknown) =>
        log.warn("profile memory not written", { error: err instanceof Error ? err.message : String(err) }),
      );
    res.json({ profile, onboarding: false });
  });
  // Skipping the first step after registering: it does not come back; the profile stays reachable in settings.
  router.post("/profile/skip", requireKind("primary"), requireSession, (req, res) => {
    const userId = ctxOf(req).session!.ownerId;
    finishOnboarding(db, userId);
    res.json({ onboarding: false });
  });
  // The console language decides what language the account's agents write for people in.
  router.put("/account/locale", requireKind("primary"), requireSession, (req, res) => {
    const locale = req.body?.locale;
    if (!isLocale(locale)) {
      res.status(400).json({ error: "bad_request", message: t().http.common.unsupportedLocale });
      return;
    }
    // A console reporting the language it opened in is not a person switching languages.
    if (req.body?.sync === true) {
      res.json({ ok: true, applied: context.tasks.syncLocale(locale) });
      return;
    }
    context.tasks.setLocale(locale);
    track(req, "locale_change", { locale });
    res.json({ ok: true });
  });
  // How much of today's tokens the account has used, as a share only (the owner's has no limit).
  router.get("/account/quota", requireKind("primary"), requireSession, (_req, res) => {
    const quota = context.tasks.quota();
    res.setHeader("Cache-Control", "no-store");
    res.json(
      quota
        ? {
            limited: true,
            percent: Math.min(100, Math.floor((quota.used / quota.limit) * 100)),
            resetsAt: quota.resetsAt,
          }
        : { limited: false },
    );
  });
}
