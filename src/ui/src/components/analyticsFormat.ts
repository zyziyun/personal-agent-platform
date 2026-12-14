import type { PeriodTotals } from "../../../common/analytics";
import { locale, t } from "../i18n";

const fmt = (n: number) => n.toLocaleString(locale);
const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
const short = (n: number) => compact.format(n);
const one = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 1 });
/** An estimated cost in US dollars (src/control/usage.ts PRICES). */
const usd = (n: number) =>
  n.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: n < 100 ? 2 : 0 });
const pct = (part: number, whole: number) =>
  !whole ? "—" : part > 0 && part / whole < 0.01 ? "<1%" : `${Math.round((part / whole) * 100)}%`;
const unit = (u: "second" | "minute" | "hour") =>
  new Intl.NumberFormat(locale, { style: "unit", unit: u, unitDisplay: "short", maximumFractionDigits: 1 });
const SECOND = unit("second"),
  MINUTE = unit("minute"),
  HOUR = unit("hour");
/** A task's duration in the largest unit that keeps it readable. */
const duration = (ms: number | null) =>
  ms === null
    ? "—"
    : ms < 60_000
      ? SECOND.format(Math.round(ms / 1000))
      : ms < 3_600_000
        ? MINUTE.format(ms / 60_000)
        : HOUR.format(ms / 3_600_000);
const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
function ago(ms: number, now: number) {
  const s = Math.round((ms - now) / 1000);
  for (const [limit, size, u] of [
    [60, 1, "second"],
    [3600, 60, "minute"],
    [86400, 3600, "hour"],
    [Infinity, 86400, "day"],
  ] as const) {
    if (Math.abs(s) < limit) return relative.format(Math.round(s / size), u);
  }
  return "";
}
const RANGES = [7, 30, 90] as const;
const a = () => t.analytics;

/* ---------------------------------------------------------------- change vs the previous period */

type Change = { text: string; tone: "good" | "bad" | "flat"; label: string } | null;
/** A count's change in percent; `upIsGood` decides which way is good. */
function countChange(cur: number, prev: number, upIsGood = true): Change {
  if (!cur && !prev) return { text: a().deltaSame, tone: "flat", label: a().deltaSame };
  if (!prev) return { text: a().deltaNew, tone: upIsGood ? "good" : "bad", label: a().deltaNew };
  const r = (cur - prev) / prev;
  if (Math.abs(r) < 0.005) return { text: a().deltaSame, tone: "flat", label: a().deltaSame };
  const up = r > 0,
    size = `${Math.round(Math.abs(r) * 100)}%`;
  return {
    text: `${up ? "▲" : "▼"} ${size}`,
    tone: up === upIsGood ? "good" : "bad",
    label: `${up ? a().up : a().down} ${size}`,
  };
}
/** A rate's change in percentage points. */
function rateChange(cur: number | null, prev: number | null): Change {
  if (cur === null || prev === null) return null;
  const d = (Math.sign(cur - prev) * Math.round(Math.abs(cur - prev) * 1000)) / 10;
  if (Math.abs(d) < 0.5) return { text: a().deltaSame, tone: "flat", label: a().deltaSame };
  const n = one(Math.abs(d));
  return {
    text: `${d > 0 ? "▲" : "▼"} ${a().points(n)}`,
    tone: d > 0 ? "good" : "bad",
    label: `${d > 0 ? a().up : a().down} ${a().points(n)}`,
  };
}
const rate = (p: PeriodTotals | undefined) => (p && p.tasks ? p.completed / p.tasks : null);

export { fmt, short, one, usd, pct, duration, ago, RANGES, a, countChange, rateChange, rate };
export type { Change };
