/**
 * Sandbox browser lifecycle: the public surface of `lifecycle/`.
 *
 * The state machine itself is `lifecycle/browserLifecycle.ts`; the holders it
 * counts, the runtime contract it drives and the pure verdicts it relies on each
 * live in their own module next to it. Import from here.
 */

export { BrowserLifecycle } from "./lifecycle/browserLifecycle.js";
export { systemClock, wakeFailureReason } from "./lifecycle/events.js";
export type {
  LifecycleClock,
  LifecycleEvent,
  LifecycleEventType,
  LifecycleLogger,
  WakeFailureReason,
} from "./lifecycle/events.js";
export { sanitizeDetail } from "./lifecycle/messages.js";
export type { BrowserLifecycleOptions, Lease, LeaseKind, SleepOutcome, SleepVerdict } from "./lifecycle/options.js";
export type {
  BrowserRuntimeLike,
  RuntimeStatus,
  SnapshotOutcome,
  StopOutcome,
  WakeOutcome,
} from "./lifecycle/runtime.js";
