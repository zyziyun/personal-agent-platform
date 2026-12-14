import { AI_LIMITS, DECIDE_LIMITS, RATE_LIMITS } from "./model.js";

/**
 * In-memory counters for one control plane: anonymous reads and writes per address and page
 * (a minute's window), and a signed-in visitor's AI answers and decisions per page (a minute's
 * and a day's). They start from zero after a restart.
 */
export class RateLimits {
  #hits = new Map<string, number>();
  #window = 0;
  #aiMinute = new Map<string, number>();
  #aiDay = new Map<string, number>();
  #aiWindows = { minute: 0, day: 0 };

  /** Count one anonymous request; false once the address went over its share this minute. */
  allow(ip: string, userId: string, page: string, kind: "reads" | "writes", now = Date.now()): boolean {
    const window = Math.floor(now / 60_000);
    if (window !== this.#window) {
      this.#window = window;
      this.#hits.clear();
    }
    const key = `${kind}\u0000${ip}\u0000${userId}\u0000${page}`;
    const n = (this.#hits.get(key) ?? 0) + 1;
    this.#hits.set(key, n);
    return n <= RATE_LIMITS[kind];
  }

  /** Count one AI answer for a visitor on a page; false once they went over their share (a minute's, or a day's). */
  allowAi(visitorId: string, userId: string, page: string, now = Date.now()): boolean {
    return this.#allowVisitor("ai", AI_LIMITS, visitorId, userId, page, now);
  }

  /** The same for a decision. */
  allowDecide(visitorId: string, userId: string, page: string, now = Date.now()): boolean {
    return this.#allowVisitor("decide", DECIDE_LIMITS, visitorId, userId, page, now);
  }

  #allowVisitor(
    kind: string,
    limits: { perMinute: number; perDay: number },
    visitorId: string,
    userId: string,
    page: string,
    now: number,
  ): boolean {
    const minute = Math.floor(now / 60_000),
      day = Math.floor(now / 86_400_000);
    if (minute !== this.#aiWindows.minute) {
      this.#aiWindows.minute = minute;
      this.#aiMinute.clear();
    }
    if (day !== this.#aiWindows.day) {
      this.#aiWindows.day = day;
      this.#aiDay.clear();
    }
    const key = `${kind}\u0000${visitorId}\u0000${userId}\u0000${page}`;
    const m = this.#aiMinute.get(key) ?? 0,
      d = this.#aiDay.get(key) ?? 0;
    if (m >= limits.perMinute || d >= limits.perDay) return false;
    this.#aiMinute.set(key, m + 1);
    this.#aiDay.set(key, d + 1);
    return true;
  }
}
