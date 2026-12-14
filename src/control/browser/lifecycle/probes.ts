/**
 * Pure verdicts over what the runtime reported. They read a probe or a snapshot
 * result and name what it proves; they never touch the lifecycle's state, so each
 * rule can be read (and tested) on its own.
 */

import { STORAGE_SNAPSHOT_SCHEMAS } from "../types.js";
import type { LifecycleErrorCode } from "../types.js";
import type { RuntimeStatus, SnapshotOutcome } from "./runtime.js";

/**
 * What the probe taken immediately before a stop proves. It is a several-way
 * answer rather than a boolean, because "nothing is listening" and "I cannot
 * tell what is listening" mean opposite things: the first means the release
 * already happened, the second must block.
 */
export type StopSource =
  | { kind: "ready"; pid: number; starttime: number | null }
  | { kind: "already-gone" }
  | { kind: "restore-owed" }
  | { kind: "transition-busy" }
  | { kind: "storage-missing" }
  | { kind: "unknown" };

/** The stop verdict for a probe that answered (`res.ok`). */
export function stopSourceOf(res: RuntimeStatus): StopSource {
  // Another process (typically a previous control plane) owns a stop/restore
  // right now. Signalling underneath it would fight over the same browser, so
  // this cycle stands down; the idle countdown re-arms and retries later.
  if (res.transitionBusy === true) return { kind: "transition-busy" };
  if (res.browserRunning === null || res.browserAttribution === "unknown") {
    // Ownership could not be proven. That is not "no browser": signalling now
    // could hit a process we never attributed, so refuse.
    return { kind: "unknown" };
  }
  if (!res.browserRunning) {
    // Nothing to release: the browser already went away (out-of-band stop, or a
    // previous partially-applied stop). Adopt it instead of signalling blind.
    return { kind: "already-gone" };
  }
  if (res.restorePending === true) return { kind: "restore-owed" };
  if (typeof res.pid !== "number") return { kind: "unknown" };
  // Dual gate: the core refuses to release on a snapshot the runtime itself
  // reports as lossy. The helper enforces the same rule immediately before the
  // signal, so a snapshot that lost its storage can never authorise a stop.
  if (res.snapshotHasStorage !== true) return { kind: "storage-missing" };
  if (typeof res.snapshotSchema === "number" && !STORAGE_SNAPSHOT_SCHEMAS.includes(res.snapshotSchema)) {
    return { kind: "storage-missing" };
  }
  return { pid: res.pid, starttime: typeof res.starttime === "number" ? res.starttime : null, kind: "ready" };
}

/**
 * Map a refused stop to an honest, secret-free code. `transition-busy` and
 * `storage-missing` are refusals, not failures: the browser is untouched.
 */
export function stopRefusalCode(kind: Exclude<StopSource["kind"], "ready" | "already-gone">): LifecycleErrorCode {
  return kind === "restore-owed"
    ? "restore_pending"
    : kind === "storage-missing"
      ? "snapshot_storage_missing"
      : kind === "transition-busy"
        ? "transition_busy"
        : "stop_unattributed";
}

/**
 * Why a snapshot cannot be followed by a stop, or null when it can. The most
 * specific reason wins so the UI can name the real problem.
 */
export function snapshotRefusalCode(snap: SnapshotOutcome): LifecycleErrorCode | null {
  // `skipped > 0` matters as much as `ok`: the runtime refuses to write a
  // partial snapshot, but a runtime that reported success while dropping pages
  // would silently lose them, so this is checked independently.
  const incomplete = (snap.skipped ?? 0) > 0;
  // A successful snapshot must also carry the storage capture: the runtime fails
  // outright without it, so a `ok` result that reports a lossy schema is treated
  // as a refusal here too, before any stop is even considered.
  const lossyStorage = snap.ok && !snap.blocked && snap.storageCounts == null;
  if (snap.ok && !snap.blocked && !incomplete && !lossyStorage) return null;
  return incomplete
    ? "snapshot_incomplete"
    : snap.blocked
      ? "snapshot_blocked"
      : lossyStorage
        ? "snapshot_storage_missing"
        : "snapshot_failed";
}

/** The browser identity the lifecycle was dealing with, for `matchesKnownIdentity`. */
export interface KnownIdentity {
  asleep: boolean;
  stopSourcePid: number | null;
  stopSourceStarttime: number | null;
  pendingRestorePid: number | null;
  pendingRestoreStarttime: number | null;
}

/**
 * True when the probed browser is the exact process this lifecycle was dealing
 * with. The reference identity is the stop source recorded before the stop; a
 * process the runtime cannot name (no PID) is never vouched for.
 */
export function matchesKnownIdentity(res: RuntimeStatus, known: KnownIdentity): boolean {
  if (typeof res.pid !== "number") {
    // The runtime cannot name the process, so it cannot vouch for it either.
    return false;
  }
  if (known.asleep) return false;
  if (known.stopSourcePid === null) {
    // Nothing was ever recorded: we have no identity to match against, so we
    // cannot claim this is the same process.
    return false;
  }
  if (known.stopSourcePid !== res.pid) return false;
  if (known.stopSourceStarttime !== null) {
    if (typeof res.starttime !== "number" || res.starttime !== known.stopSourceStarttime) return false;
  }
  if (known.pendingRestorePid !== null && known.pendingRestorePid !== res.pid) return false;
  if (
    known.pendingRestoreStarttime !== null &&
    typeof res.starttime === "number" &&
    known.pendingRestoreStarttime !== res.starttime
  ) {
    return false;
  }
  return true;
}
