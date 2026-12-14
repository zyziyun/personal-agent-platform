import { randomInt } from "node:crypto";
import type { Db } from "../db.js";
import { hashPassword, randomId, generateSecret } from "./passwords.js";
import type { User } from "./owner.js";
import { emailTaken, normalizeEmail, usernameFromEmail } from "./email.js";
import { t } from "../i18n/index.js";
import { startOnboarding } from "../profile.js";
import { consumeSignupCode, verifySignupCode } from "./signupCode.js";
import { PERSON_EVENT_SQL } from "../analytics.js";

/**
 * One-time invite codes: required while 30 accounts have been active in the last 30 days.
 * The owner issues them from the settings page (people ask by mailing the
 * address shown on the register form); a code becomes unusable the moment an
 * account is created with it, or when the owner revokes it.
 */

/** No 0/O, 1/I/L: a code is read off an email and typed on a phone. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export interface Invite {
  code: string;
  note: string;
  createdAt: number;
  usedAt: number | null;
  usedBy: string | null;
  revokedAt: number | null;
}

export const MIN_PASSWORD = 12;
export const OPEN_REGISTRATION_LIMIT = 30;
/** The id whose sandbox is already provisioned for the next registration (see UserRuntimes.prepareSpare). */
export const SPARE_ACCOUNT_KEY = "spare_user_id";

/** How far back an account's last use still counts toward the open-registration limit. */
export const ACTIVE_WINDOW_MS = 30 * 86400000;

/**
 * Whether as many accounts as the limit were active in the last 30 days. Active = registered in that time,
 * or used the product in it (the events the operations report counts as the person, `PERSON_EVENT_SQL`);
 * every role counts. An account nobody has used for 30 days gives its place back.
 */
export function activeAccounts(db: Db, now = Date.now()): number {
  const since = now - ACTIVE_WINDOW_MS;
  // The events table belongs to Analytics, which a deployment may not have created yet.
  const events = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analytics_events'").get();
  const used = events
    ? `OR id IN (SELECT user_id FROM analytics_events WHERE ts>=? AND user_id IS NOT NULL AND ${PERSON_EVENT_SQL})`
    : "";
  const { count } = db
    .prepare(`SELECT COUNT(*) AS count FROM owners WHERE created_at>=? ${used}`)
    .get(...(events ? [since, since] : [since])) as { count: number };
  return count;
}

export function registrationRequiresInvite(db: Db, now = Date.now()): boolean {
  return activeAccounts(db, now) >= OPEN_REGISTRATION_LIMIT;
}

export class RegisterError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Accepts what people paste: lowercase, spaces, missing dashes. */
export function normalizeCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return s.length === 12 ? `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}` : s;
}

function newCode(): string {
  let s = "";
  for (let i = 0; i < 12; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return normalizeCode(s);
}

export function createInvite(db: Db, note = ""): Invite {
  const invite: Invite = {
    code: newCode(),
    note: note.trim().slice(0, 200),
    createdAt: Date.now(),
    usedAt: null,
    usedBy: null,
    revokedAt: null,
  };
  db.prepare("INSERT INTO invites (code,note,created_at) VALUES (?,?,?)").run(
    invite.code,
    invite.note,
    invite.createdAt,
  );
  return invite;
}

export function listInvites(db: Db): Invite[] {
  return (
    db
      .prepare(
        "SELECT i.code,i.note,i.created_at,i.used_at,o.username AS used_by,i.revoked_at FROM invites i LEFT JOIN owners o ON o.id=i.used_by ORDER BY i.created_at DESC",
      )
      .all() as Array<{
      code: string;
      note: string;
      created_at: number;
      used_at: number | null;
      used_by: string | null;
      revoked_at: number | null;
    }>
  ).map((r) => ({
    code: r.code,
    note: r.note,
    createdAt: r.created_at,
    usedAt: r.used_at,
    usedBy: r.used_by,
    revokedAt: r.revoked_at,
  }));
}

/** Only an unused code can be revoked; a used one already did its one job. */
export function revokeInvite(db: Db, code: string): boolean {
  return (
    Number(
      db
        .prepare("UPDATE invites SET revoked_at=? WHERE code=? AND used_at IS NULL AND revoked_at IS NULL")
        .run(Date.now(), normalizeCode(code)).changes,
    ) > 0
  );
}

/**
 * Create a member. Check the open-registration quota, claim any supplied code,
 * and insert the account in one write transaction. Concurrent registrations
 * cannot exceed the quota or spend the same code twice. A Google or Apple
 * registration takes the provider's verified email as the account's email.
 * `emailCode`, when given, is the code emailed to that address (signupCode.ts),
 * checked before anything about the account and used up with it.
 */
export async function registerWithInvite(
  db: Db,
  input: { email: string; password: string; code: string; emailCode?: string },
  google?: OAuthIdentity,
): Promise<User & { email: string }> {
  const email = normalizeEmail(input.email);
  const code = normalizeCode(input.code);
  if (!email) throw new RegisterError(400, "invalid_email", t().http.auth.invalidEmail);
  if (input.password.length < MIN_PASSWORD)
    throw new RegisterError(400, "weak_password", t().http.auth.weakPassword(MIN_PASSWORD));
  // Before "this email is taken": without the code, nobody learns whether an address has an account.
  let emailCodeHash: string | null = null;
  if (input.emailCode !== undefined) {
    const check = verifySignupCode(db, email, input.emailCode);
    if (!check.ok) throw new RegisterError(400, `email_code_${check.reason}`, t().http.auth.emailCode[check.reason]);
    emailCodeHash = check.hash;
  }
  const rec = await hashPassword(input.password);
  let id = randomId("user");
  let username = "";
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!code && registrationRequiresInvite(db))
      throw new RegisterError(400, "invite_required", t().http.auth.inviteRequired);
    if (code) {
      const invite = db.prepare("SELECT used_at,revoked_at FROM invites WHERE code=?").get(code) as
        { used_at: number | null; revoked_at: number | null } | undefined;
      if (!invite || invite.revoked_at !== null)
        throw new RegisterError(400, "invalid_invite", t().http.auth.invalidInvite);
      if (invite.used_at !== null) throw new RegisterError(400, "invite_used", t().http.auth.inviteUsed);
    }
    if (emailCodeHash && !consumeSignupCode(db, email, emailCodeHash))
      throw new RegisterError(400, "email_code_expired", t().http.auth.emailCode.expired);
    if (emailTaken(db, email)) {
      throw google
        ? new RegisterError(409, "email_taken", t().http.auth.emailTakenUsePassword)
        : new RegisterError(409, "email_taken", t().http.auth.emailTaken);
    }
    username = usernameFromEmail(db, email);
    const now = Date.now();
    // The new account takes the spare sandbox's id, so it starts on a container that already exists.
    const spare = (
      db.prepare("SELECT value FROM meta WHERE key=?").get(SPARE_ACCOUNT_KEY) as { value: string } | undefined
    )?.value;
    if (spare && !db.prepare("SELECT 1 FROM owners WHERE id=?").get(spare)) id = spare;
    if (spare) db.prepare("DELETE FROM meta WHERE key=?").run(SPARE_ACCOUNT_KEY);
    if (google) {
      const apple = google.provider === "apple";
      const flow = db
        .prepare(
          `SELECT subject FROM ${apple ? "apple" : "google"}_login_flows WHERE client_hash=? AND status='ready' AND expires_at>?`,
        )
        .get(google.clientHash, now) as { subject: string } | undefined;
      if (flow?.subject !== google.subject)
        throw apple
          ? new RegisterError(401, "apple_expired", t().http.auth.appleExpired)
          : new RegisterError(401, "google_expired", t().http.auth.googleExpired);
      if (db.prepare(`SELECT 1 FROM ${apple ? "apple" : "google"}_identities WHERE subject=?`).get(google.subject)) {
        throw apple
          ? new RegisterError(409, "apple_registered", t().http.auth.appleRegistered)
          : new RegisterError(409, "google_registered", t().http.auth.googleRegistered);
      }
    }
    db.prepare(
      "INSERT INTO owners (id,username,email,password_hash,password_salt,password_params,created_at,role) VALUES (?,?,?,?,?,?,?,'member')",
    ).run(id, username, email, rec.hash, rec.salt, rec.params, now);
    if (code) db.prepare("UPDATE invites SET used_at=?,used_by=? WHERE code=?").run(now, id, code);
    // Every new account starts with the profile step (src/control/profile.ts).
    startOnboarding(db, id, now);
    if (google) {
      const table = google.provider === "apple" ? "apple" : "google";
      db.prepare(`INSERT INTO ${table}_identities (subject,owner_id,email,created_at) VALUES (?,?,?,?)`).run(
        google.subject,
        id,
        google.email,
        now,
      );
      db.prepare(`DELETE FROM ${table}_login_flows WHERE client_hash=?`).run(google.clientHash);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return { id, username, email, role: "member" };
}

/** A verified sign-in that has no account yet; `provider` defaults to Google. */
export interface OAuthIdentity {
  provider?: "google" | "apple";
  subject: string;
  email: string;
  clientHash: string;
}

/** OAuth-only accounts have an unguessable password, never disclosed or used by a caller. */
export function registerGoogleWithInvite(
  db: Db,
  identity: OAuthIdentity,
  input: { code: string },
): Promise<User & { email: string }> {
  return registerWithInvite(db, { email: identity.email, password: generateSecret(48), code: input.code }, identity);
}
