import type { Router } from "express";
import { onboardingPending, warmNewAccount } from "../../profile.js";
import { BOOTSTRAP_USERNAME, authenticateUser, getUser } from "../../auth/owner.js";
import { normalizeEmail, visibleEmail } from "../../auth/email.js";
import { RegisterError, registerWithInvite, registrationRequiresInvite } from "../../auth/invites.js";
import { followLoginTimezone } from "../../auth/loginTimezone.js";
import { COOKIE_NAMES, clearSessionCookies, sessionCookies } from "../../auth/sessions.js";
import { isSuspended } from "../../auth/suspension.js";
import { audit } from "../../db.js";
import { t } from "../../i18n/index.js";
import { originAllowed } from "../security.js";
import { googleRouter } from "./googleAuth.js";
import { appleRouter } from "./appleAuth.js";
import { asyncHandler, requireKind, requireSession } from "./shared.js";
import type { ApiScope } from "./scope.js";

/** Sign-in, registration, sign-out and session renewal, including the Google and Apple flows. */
export function mountAuthRoutes(router: Router, scope: ApiScope): void {
  const { context, cfg, sessions, limiter, db, log, track } = scope;
  router.use("/auth/google", googleRouter(context));
  router.use("/auth/apple", appleRouter(context));

  router.post(
    "/auth/login",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      // Login is unauthenticated, so it cannot rely on the session-bound CSRF
      // check above; validate Origin explicitly to block cross-site logins.
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      const state = limiter.state(ctx.ip);
      if (state.locked) {
        res.status(429).json({
          error: "rate_limited",
          message: t().http.auth.retryIn(Math.ceil(state.retryAfterMs / 60000)),
        });
        return;
      }
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!password) {
        res.status(400).json({ error: "password_required", message: t().http.auth.passwordRequired });
        return;
      }
      // An account signs in with its email; accounts from before email also with their username.
      const given = typeof req.body?.email === "string" ? req.body.email : req.body?.username;
      const identifier = typeof given === "string" && given.trim() ? given.trim() : BOOTSTRAP_USERNAME;
      const owner = await authenticateUser(db, identifier, password);
      if (!owner) {
        const after = limiter.recordFailure(ctx.ip);
        audit(db, "login_failed", `failures=${after.failures}`, ctx.ip);
        track(req, "login_failed", { method: "password" });
        res.status(401).json({
          error: "invalid_credentials",
          message: after.locked ? t().http.auth.locked : t().http.auth.wrongPassword,
        });
        return;
      }
      if (isSuspended(db, owner.id)) {
        audit(db, "login_suspended", owner.username, ctx.ip);
        res.status(403).json({ error: "account_suspended", message: t().http.auth.accountSuspended });
        return;
      }
      limiter.recordSuccess(ctx.ip);
      const { session, token, csrfToken } = sessions.create(owner.id, "primary", {
        ip: ctx.ip,
        userAgent: req.get("user-agent") ?? undefined,
      });
      res.setHeader(
        "Set-Cookie",
        sessionCookies("primary", token, csrfToken, { secure: ctx.secure, ttlMs: cfg.sessionTtlMs }),
      );
      audit(db, "login_ok", owner.username, ctx.ip);
      track(req, "login", { method: "password", with: identifier.includes("@") ? "email" : "username" }, owner.id);
      log.info("user logged in", { ip: ctx.ip });
      followLoginTimezone(context, owner.id, req.body?.timeZone);
      res.json({ ok: true, username: owner.username, role: owner.role, expiresAt: session.expiresAt });
    }),
  );

  // Self-registration is open for the first 30 accounts, then requires an invite.
  router.post(
    "/auth/register",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      // Unauthenticated like login: no session-bound CSRF, so check Origin explicitly.
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      const state = limiter.state(ctx.ip);
      if (state.locked) {
        res
          .status(429)
          .json({ error: "rate_limited", message: t().http.auth.retryIn(Math.ceil(state.retryAfterMs / 60000)) });
        return;
      }
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      let user;
      try {
        // With a Resend key, a password registration gives back the code emailed to it.
        user = await registerWithInvite(db, {
          email: str(req.body?.email),
          password: str(req.body?.password),
          code: str(req.body?.inviteCode),
          ...(context.signupCodes ? { emailCode: str(req.body?.emailCode) } : {}),
        });
      } catch (err) {
        if (!(err instanceof RegisterError)) throw err;
        // Guessing codes counts like guessing passwords.
        if (err.code === "invalid_invite" || err.code === "invite_used") {
          const after = limiter.recordFailure(ctx.ip);
          audit(db, "register_failed", `${err.code} failures=${after.failures}`, ctx.ip);
        }
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      limiter.recordSuccess(ctx.ip);
      const { session, token, csrfToken } = sessions.create(user.id, "primary", {
        ip: ctx.ip,
        userAgent: req.get("user-agent") ?? undefined,
      });
      res.setHeader(
        "Set-Cookie",
        sessionCookies("primary", token, csrfToken, { secure: ctx.secure, ttlMs: cfg.sessionTtlMs }),
      );
      audit(db, "register_ok", user.username, ctx.ip);
      track(req, "signup", { method: "password", invite: Boolean(str(req.body?.inviteCode).trim()) }, user.id);
      log.info("user registered", { ip: ctx.ip });
      // The sandbox gets ready while the person fills in the profile step.
      warmNewAccount(context, user.id);
      followLoginTimezone(context, user.id, req.body?.timeZone);
      res.json({ ok: true, username: user.username, email: user.email, role: user.role, expiresAt: session.expiresAt });
    }),
  );

  // Emails the code a password registration needs; the same answer whether or not the email has an account.
  router.post(
    "/auth/register/code",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      if (!context.signupCodes) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      const email = normalizeEmail(typeof req.body?.email === "string" ? req.body.email : "");
      if (!email) {
        res.status(400).json({ error: "invalid_email", message: t().http.auth.invalidEmail });
        return;
      }
      const sent = await context.signupCodes.send(email, ctx.ip);
      if (!sent.ok) {
        if (sent.retryAfter) res.setHeader("Retry-After", String(sent.retryAfter));
        res.status(sent.status).json({
          error: sent.error,
          message: sent.message,
          ...(sent.retryAfter ? { retryAfter: sent.retryAfter } : {}),
        });
        return;
      }
      res.json({ ok: true, retryAfter: sent.retryAfter });
    }),
  );

  router.post(
    "/auth/logout",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const session = ctx.session!;
      // A signed-out window can no longer be watching the browser, so drop every
      // viewer lease it held (primary and any linked companion session) instead of
      // waiting for the TTL to expire.
      context.browser.releaseViewersForSession(session.id);
      for (const linked of sessions.linkedIds(session.id)) context.browser.releaseViewersForSession(linked);
      sessions.revoke(session.id, "logout");
      sessions.revokeLinked(session.id, "parent-logout");
      res.setHeader("Set-Cookie", clearSessionCookies("primary", ctx.secure));
      audit(db, "logout", undefined, ctx.ip);
      track(req, "logout");
      res.json({ ok: true });
    }),
  );

  router.post(
    "/auth/refresh",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      // A heartbeat: the session and both cookies live another full TTL; the token stays the same.
      const renewed = sessions.heartbeat(ctx.session!);
      if (!renewed) {
        res.setHeader("Set-Cookie", clearSessionCookies("primary", ctx.secure));
        res.status(401).json({ error: "session_expired", message: t().http.auth.sessionExpired });
        return;
      }
      const csrf = ctx.cookies[COOKIE_NAMES.primary.csrf] ?? "";
      res.setHeader(
        "Set-Cookie",
        sessionCookies("primary", ctx.cookies[COOKIE_NAMES.primary.session]!, csrf, {
          secure: ctx.secure,
          ttlMs: cfg.sessionTtlMs,
        }),
      );
      res.json({ ok: true, expiresAt: renewed.expiresAt });
    }),
  );

  router.get(
    "/auth/session",
    asyncHandler(async (req, res, ctx) => {
      const owner = ctx.session ? getUser(db, ctx.session.ownerId) : null;
      if (!ctx.session) {
        res.json({
          authenticated: false,
          kind: ctx.kind,
          username: owner?.username ?? null,
          inviteEmail: cfg.inviteEmail || null,
          registrationRequiresInvite: registrationRequiresInvite(db),
          // Whether a password registration needs the emailed code (a Resend key is configured).
          emailCode: Boolean(context.signupCodes),
        });
        return;
      }
      res.json({
        authenticated: true,
        kind: ctx.kind,
        username: owner?.username ?? null,
        // The account's email; null for an account that only has the hidden placeholder.
        email: owner ? visibleEmail(db, owner.id) : null,
        role: owner?.role ?? null,
        // A new account's first step (the profile) is still ahead of it.
        onboarding: owner ? onboardingPending(db, owner.id) : false,
        expiresAt: ctx.session.expiresAt,
        secure: ctx.secure,
      });
    }),
  );
}
