/**
 * Caller-visible failure text. Errors from the container runtime can embed page
 * URLs, cookies, tokens or serialized storage, so nothing here ever repeats them:
 * the UI gets a fixed catalog sentence per code, the server log a redacted breadcrumb.
 */

import { t } from "../../i18n/index.js";
import type { LifecycleErrorCode } from "../types.js";

/**
 * Fixed, secret-free text per failure code (catalog `browser.lifecycle`), in the
 * language this code runs for. The UI shows this verbatim (or maps the code to
 * its own copy); nothing derived from a runtime error ever lands here, so a URL,
 * cookie or token cannot leak through the status API.
 */
export function errorMessage(code: LifecycleErrorCode): string {
  return t().browser.lifecycle.errors[code];
}

/** The sentence for a snapshot refusal the runtime named by a known code. */
export function blockMessage(reason: string): string | undefined {
  const blocked = t().browser.lifecycle.blocked;
  return Object.hasOwn(blocked, reason) ? blocked[reason as keyof typeof blocked] : undefined;
}

/** A wake the runtime refused: the failure is already recorded, with its detail logged. */
export class WakeRefused extends Error {}

/**
 * Reduce an arbitrary error to a short, URL-free, token-free breadcrumb. This is
 * for server-side logs only - never for the API response or the UI.
 */
export function sanitizeDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/[a-z][a-z0-9+.\-]*:\/\/[^\s"'`]+/gi, "<url>")
    .replace(/[A-Za-z0-9_\-]{40,}/g, "<redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}
