/**
 * The read-only side of the browser lifecycle: probing the runtime and adopting
 * what it reports, either on demand (`observeRuntimeStatus`) or as the barrier every
 * real browser use awaits first (`runReconcile`). These work on the lifecycle's
 * shared fields and reach its state machine only through `ops`.
 */

import type { BrowserLifecycleStatus, LifecycleErrorCode } from "../types.js";
import { sanitizeDetail } from "./messages.js";
import type { RuntimeStatus } from "./runtime.js";
import type { LifecycleFields, LifecycleOps } from "./state.js";

/**
 * Refresh the physical view of the browser without waking it, and reconcile the
 * displayed state when it disagrees with reality. Backs `BrowserLifecycle.observeRuntime()`.
 */
export async function observeRuntimeStatus(s: LifecycleFields, ops: LifecycleOps): Promise<BrowserLifecycleStatus> {
  // Capture the epoch before awaiting: if a sleep/wake completes while the probe
  // is in flight, its result describes an older physical world and must be
  // discarded rather than allowed to overwrite the newer state.
  const epochAtStart = s.epoch;
  let res: RuntimeStatus;
  try {
    res = await s.runtime.status({ timeoutMs: s.stopTimeoutMs });
  } catch (err) {
    s.log.warn?.("browser status probe failed", { detail: sanitizeDetail(err) });
    if (s.epoch !== epochAtStart) {
      // A transition landed while we were probing; its verdict is newer than
      // this failed probe, so do not let the failure blank it out.
      s.log.debug?.("discarding stale browser status probe");
      return ops.status();
    }
    s.probedAt = s.clock.now();
    s.browserRunning = null;
    s.reconciled = null;
    return ops.status();
  }
  if (s.epoch !== epochAtStart) {
    // A transition landed while we were probing; keep its verdict.
    s.log.debug?.("discarding stale browser status probe");
    return ops.status();
  }
  s.probedAt = s.clock.now();
  s.browserRunning = res.ok ? res.browserRunning : null;
  if (!res.ok) {
    s.reconciled = null;
    return ops.status();
  }
  // Never reconcile underneath an in-flight transition: the cycle itself owns
  // the state until it settles.
  if (s.sleepPromise || s.wakePromise || s.disposed) return ops.status();

  // The runtime is the only authority on whether a restore is owed: a snapshot
  // existing on disk does not mean this browser was ever released, so it must
  // never be converted into a pending restore here.
  const pending = res.restorePending === true;
  s.transitionBusy = res.transitionBusy === true;
  if (s.transitionBusy) s.reconciled = null;
  if (typeof res.snapshotAt === "number") s.snapshotAt = res.snapshotAt;
  s.snapshotSchema = typeof res.snapshotSchema === "number" ? res.snapshotSchema : null;
  s.snapshotHasStorage = res.snapshotHasStorage === true;
  s.storageCounts = res.storageCounts ?? null;
  if (res.browserRunning && pending) {
    if (!s.pendingRestore) {
      s.pendingRestore = true;
      s.epoch += 1;
      ops.cancelIdle();
      ops.cancelRetry();
      ops.setState("awake");
      ops.fail("restore_pending");
      ops.emit("reconciled", "browser running, snapshot not restored yet; it is restored before next use");
    } else {
      // Still owed: keep the countdown off and remember the identity it belongs to.
      ops.cancelIdle();
    }
    s.asleep = false;
    rememberPendingIdentity(s, res);
    return ops.status();
  }
  if (res.browserRunning === null || res.browserAttribution === "unknown") {
    // Ownership unknown: leave the physical flags exactly as they are. Adopting
    // `asleep` here would let the next ready() start a second Chromium, and
    // adopting "usable" would hand out a browser we cannot account for.
    s.browserRunning = null;
    s.reconciled = null;
    // A pending restore we could not rule out stays owed: the next ready() must
    // still reconcile and restore rather than treat the browser as usable.
    if (s.asleep) s.pendingRestore = true;
    return ops.status();
  }
  if (!res.browserRunning && !s.asleep) {
    // The browser is really gone while we believed it was awake: adopt reality
    // instead of claiming it is usable.
    s.asleep = true;
    s.pendingRestore = false;
    forgetPendingIdentity(s);
    s.epoch += 1;
    ops.cancelIdle();
    ops.setState("asleep");
    ops.emit("reconciled", "browser found stopped; now asleep");
  } else if (res.browserRunning && s.asleep) {
    // The runtime is the only authority on whether a restore is owed. A
    // snapshot file merely existing - e.g. a capture that was followed by a
    // lease cancelling the stop - must never be turned into a pending restore
    // here, or the next caller would rebuild over live pages.
    if (pending) {
      // Chromium is up and the runtime confirms it still owes the restore of the
      // snapshot we released it for: the next caller must restore before use.
      s.pendingRestore = true;
      s.epoch += 1;
      ops.cancelRetry();
      ops.cancelIdle();
      ops.fail("restore_pending");
      ops.emit("reconciled", "browser running, snapshot not restored yet; it is restored before next use");
      rememberPendingIdentity(s, res);
    } else {
      // A browser that came back without being released for a snapshot we still
      // hold is simply running: it is a normal, usable browser, not a lost one.
      s.epoch += 1;
      ops.cancelRetry();
      ops.clearError();
      ops.resumeUsable();
      ops.emit("reconciled", "browser found running; now usable");
    }
    s.asleep = false;
  } else if (s.pendingRestore && res.browserRunning === true) {
    // A pending restore that the runtime no longer reports is done: the tabs are
    // back and the browser is usable again. Only a running browser can prove
    // that; after a failed wake nothing runs and the restore is still owed.
    s.pendingRestore = false;
    forgetPendingIdentity(s);
    s.restoredSnapshotAt = res.restoredSnapshotAt ?? s.snapshotAt;
    ops.clearError();
    ops.resumeUsable();
    ops.emit("reconciled", "snapshot restored into the running browser");
  } else if (
    res.browserRunning === true &&
    !s.asleep &&
    !s.pendingRestore &&
    (s.lastErrorCode === "runtime_error" || s.lastErrorCode === "reconcile_failed")
  ) {
    // The runtime could not be reached or errored earlier, but this probe proves
    // the same browser runs, owned, with nothing owed: the error is stale. Other
    // codes explain why a release was refused and stay until the next cycle.
    ops.cancelRetry();
    ops.clearError();
    if (s.state === "error") ops.resumeUsable();
  }
  if (typeof res.snapshotAt === "number" && s.snapshotAt === null) s.snapshotAt = res.snapshotAt;
  return ops.status();
}

export async function runReconcile(s: LifecycleFields, ops: LifecycleOps): Promise<void> {
  const deadline = s.clock.now() + s.reconcileTimeoutMs;
  for (;;) {
    // Never probe underneath an in-flight transition this process owns: the
    // cycle re-checks ownership itself and will settle the state. A sleep cycle
    // that is itself waiting on this reconcile is not waited for.
    const inFlight = (s.sleepGating ? null : s.sleepPromise) ?? s.wakePromise;
    if (inFlight) {
      await inFlight.catch(() => undefined);
      continue;
    }
    const epochAtStart = s.epoch;
    let res: RuntimeStatus;
    try {
      res = await s.runtime.status({ timeoutMs: s.stopTimeoutMs });
    } catch (err) {
      s.log.warn?.("browser reconcile probe failed", { detail: sanitizeDetail(err) });
      throw reconcileError(s, ops, "reconcile_failed", err);
    }
    if (s.epoch !== epochAtStart) {
      // A transition landed while we were probing; re-probe against the newer
      // physical world instead of trusting a stale answer.
      continue;
    }
    s.probedAt = s.clock.now();
    if (!res.ok) {
      s.browserRunning = null;
      throw reconcileError(s, ops, "reconcile_failed", res.message);
    }
    adoptRuntimeStatus(s, res);
    // Another process is still stopping/restoring. Wait for it to clear, but
    // only within the bounded budget - a lock we cannot outlast fails closed.
    if (res.transitionBusy === true) {
      if (s.clock.now() >= deadline) {
        throw reconcileError(
          s,
          ops,
          "reconcile_failed",
          "another process is still stopping/restoring the browser; timed out waiting",
        );
      }
      await sleep(s, s.reconcileRetryMs);
      continue;
    }
    // Ownership must be confirmed. `null`/`unknown` is never "absent": passing
    // it would let the next caller start a second Chromium.
    if (res.browserRunning === null || res.browserAttribution === "unknown") {
      s.browserRunning = null;
      throw reconcileError(s, ops, "reconcile_failed", "browser ownership could not be confirmed");
    }
    // A successful probe means the transient reconcile failure is over: clear it
    // so the status stops reporting a stale error.
    if (s.lastErrorCode === "reconcile_failed") ops.clearError();
    if (res.browserRunning === false) {
      // Proven gone. The next step (ensureAwake) rebuilds it from the snapshot.
      s.asleep = true;
      s.pendingRestore = false;
      forgetPendingIdentity(s);
      return;
    }
    // Running and owned. A restore the runtime still owes makes the browser
    // unusable until ready() runs (or joins) it.
    if (res.restorePending === true) {
      s.pendingRestore = true;
      s.asleep = false;
      rememberPendingIdentity(s, res);
      return;
    }
    // The barrier may only *raise* the asleep/pending flags, never lower them:
    //  - a locally-recorded `asleep` reflects a release this incarnation really
    //    performed, and a runtime that still claims a running browser is either
    //    stale or looking at a process we never accounted for - the next step
    //    (a real wake/restore) settles it;
    //  - a locally-recorded `pendingRestore` reflects work this incarnation owes;
    //    a probe cannot prove the tabs were rebuilt, so only a completed restore
    //    (`#ensureAwake`) may clear it.
    // Adopting the browser here would hand out a process we refused to trust.
    if (s.asleep || s.pendingRestore) return;
    // A failed sleep left the same browser running: the browser is genuinely
    // usable, so leave a failed-transition state and re-arm the countdown.
    if (s.state === "error" || s.state === "idle") {
      if (s.state === "error") ops.clearError();
      ops.resumeUsable();
    }
    return;
  }
}

/**
 * Adopt the read-only facts a probe returned. It never *derives* a pending
 * restore from a snapshot file: the runtime is the only authority on whether a
 * restore is still owed, so a snapshot merely existing never triggers a rebuild.
 */
export function adoptRuntimeStatus(s: LifecycleFields, res: RuntimeStatus): void {
  s.browserRunning = res.browserRunning;
  s.transitionBusy = res.transitionBusy === true;
  if (typeof res.snapshotAt === "number") s.snapshotAt = res.snapshotAt;
  s.snapshotSchema = typeof res.snapshotSchema === "number" ? res.snapshotSchema : null;
  s.snapshotHasStorage = res.snapshotHasStorage === true;
  s.storageCounts = res.storageCounts ?? null;
  if (typeof res.restoredSnapshotAt === "number") s.restoredSnapshotAt = res.restoredSnapshotAt;
}

export function reconcileError(s: LifecycleFields, ops: LifecycleOps, code: LifecycleErrorCode, raw?: unknown): Error {
  const { message } = ops.fail(code, raw);
  s.lastErrorCode = code;
  return new Error(message);
}

/** Clock-based sleep so a fake clock keeps tests deterministic. */
export function sleep(s: LifecycleFields, ms: number): Promise<void> {
  return new Promise((resolve) => {
    s.clock.setTimeout(resolve, ms);
  });
}

/** Remember which browser process the owed restore belongs to. */
export function rememberPendingIdentity(s: LifecycleFields, res: RuntimeStatus): void {
  if (typeof res.pendingBrowserPid === "number") s.pendingRestorePid = res.pendingBrowserPid;
  if (typeof res.pendingBrowserStarttime === "number") {
    s.pendingRestoreStarttime = res.pendingBrowserStarttime;
  }
}

export function forgetPendingIdentity(s: LifecycleFields): void {
  s.pendingRestorePid = null;
  s.pendingRestoreStarttime = null;
}
