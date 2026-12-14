/** The injected clock and logger, and the events the lifecycle reports to its owner. */

import type { BrowserLifecycleState } from "../types.js";
import type { WakeOutcome } from "./runtime.js";

export interface LifecycleClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: LifecycleClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface LifecycleLogger {
  debug?(message: string, meta?: Record<string, unknown>): void;
  info?(message: string, meta?: Record<string, unknown>): void;
  warn?(message: string, meta?: Record<string, unknown>): void;
  error?(message: string, meta?: Record<string, unknown>): void;
}

export type LifecycleEventType =
  | "lease.reserved"
  | "lease.released"
  | "viewer.touched"
  | "viewer.expired"
  | "pin.added"
  | "pin.removed"
  | "idle.scheduled"
  | "sleep.started"
  | "sleep.cancelled"
  | "sleep.done"
  | "sleep.failed"
  | "sleep.blocked"
  | "wake.started"
  | "wake.done"
  | "wake.failed"
  | "reconciled"
  | "shutdown";

export interface LifecycleEvent {
  type: LifecycleEventType;
  state: BrowserLifecycleState;
  message?: string;
  /** `wake.failed`: why, as a fixed code for monitoring (never runtime text, which can carry a URL). */
  reason?: WakeFailureReason;
}

/** What a failed browser wake comes down to: the step the restore stopped at. */
export type WakeFailureReason = "tabs" | "deadline" | "mcp_unready" | "focus" | "storage" | "pa_api" | "other";

/** The fixed code for a runtime's failed wake; its message is matched only against the runtime's own fixed wording. */
export function wakeFailureReason(res: Pick<WakeOutcome, "reason" | "failedTabs" | "message">): WakeFailureReason {
  if (res.reason === "deadline_exceeded") return "deadline";
  if (res.reason === "mcp_unready" || /browser MCP/.test(res.message ?? "")) return "mcp_unready";
  if ((res.failedTabs ?? 0) > 0) return "tabs";
  if (/focus could not be synced/.test(res.message ?? "")) return "focus";
  if (/browser storage/.test(res.message ?? "")) return "storage";
  if (/sandbox browser API/.test(res.message ?? "")) return "pa_api";
  return "other";
}
