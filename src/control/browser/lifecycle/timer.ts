import type { LifecycleClock } from "./events.js";

/** One pending callback on the injected clock: the idle countdown, the retry and the expiry check each use one. */
export class OneShotTimer {
  #clock: LifecycleClock;
  #handle: unknown = null;

  constructor(clock: LifecycleClock) {
    this.#clock = clock;
  }

  get armed(): boolean {
    return this.#handle !== null;
  }

  arm(fn: () => void, ms: number): void {
    this.#handle = this.#clock.setTimeout(() => {
      this.#handle = null;
      fn();
    }, ms);
  }

  cancel(): void {
    if (this.#handle !== null) {
      this.#clock.clearTimeout(this.#handle);
      this.#handle = null;
    }
  }
}
