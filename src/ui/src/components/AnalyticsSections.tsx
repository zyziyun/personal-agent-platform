import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { PopupSurface } from "./PopupMotion";
import {
  BOOT_METRICS,
  FEATURES,
  type AccountRow,
  type BootPlatform,
  type ActiveAccount,
  type AnalyticsReport,
  type FunnelEntry,
} from "../../../common/analytics";
import type { AccountUsage } from "../../../common/usage";
import type { DashSeries } from "../dashboardCharts";
import { locale, t } from "../i18n";
import { fmt, short, usd, pct, duration, ago, a, countChange } from "./analyticsFormat";
import { Bar } from "./AnalyticsBlocks";

function Funnel({ steps }: { steps: FunnelEntry[] }) {
  const f = a().funnel;
  const by = Object.fromEntries(steps.map((s) => [s.step, s]));
  const signups = by.signup?.count ?? 0;
  const max = Math.max(1, ...steps.map((s) => s.eligible ?? s.count));
  if (!signups && !by.register_view?.count) return <p className="muted">{f.empty}</p>;
  return (
    <>
      <ol className="dash-funnel">
        {steps.map((s, i) => {
          const prev = steps[i - 1];
          const note =
            s.eligible !== null
              ? f.ofEligible(pct(s.count, s.eligible), fmt(s.eligible))
              : s.step === "register_view"
                ? ""
                : s.step === "signup"
                  ? f.ofPrevious(pct(s.count, prev?.count ?? 0))
                  : `${f.ofPrevious(pct(s.count, prev?.count ?? 0))} · ${f.ofSignups(pct(s.count, signups))}`;
          return (
            <li key={s.step}>
              <div className="dash-row-head">
                <span>{f.steps[s.step] ?? s.step}</span>
                <strong>{fmt(s.count)}</strong>
              </div>
              <Bar value={s.count} max={max} />
              {note && <span className="muted tiny">{note}</span>}
            </li>
          );
        })}
      </ol>
    </>
  );
}

function Retention({ cohorts }: { cohorts: NonNullable<AnalyticsReport["cohorts"]> }) {
  const r = a().retention;
  if (!cohorts.length) return <p className="muted">{r.empty}</p>;
  const cell = (x: { eligible: number; retained: number }) =>
    x.eligible === 0 ? (
      <td className="dash-heat muted">{r.notYet}</td>
    ) : (
      // Darker is more: one hue, its strength the share that came back (capped so the text stays legible).
      <td
        className="dash-heat"
        style={{
          background: `color-mix(in srgb, var(--dash-series) ${Math.round((x.retained / x.eligible) * 45)}%, transparent)`,
        }}
      >
        <strong>{pct(x.retained, x.eligible)}</strong>
        <small>
          {fmt(x.retained)}/{fmt(x.eligible)}
        </small>
      </td>
    );
  return (
    <div className="dash-table-scroll">
      <table className="dash-table dash-retention">
        <thead>
          <tr>
            <th scope="col">{r.columns.cohort}</th>
            <th scope="col">{r.columns.size}</th>
            <th scope="col">{r.columns.d1}</th>
            <th scope="col">{r.columns.d7}</th>
          </tr>
        </thead>
        <tbody>
          {[...cohorts].reverse().map((c) => (
            <tr key={c.start}>
              <th scope="row">{r.week(c.start.slice(5))}</th>
              <td>{fmt(c.size)}</td>
              {cell(c.d1)}
              {cell(c.d7)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Features({ report }: { report: AnalyticsReport }) {
  const f = a().features;
  const order = new Map(FEATURES.map((x, i) => [x, i]));
  const used = (report.features ?? [])
    .filter((x) => x.users || x.count)
    .sort((x, y) => y.users - x.users || y.count - x.count || order.get(x.feature)! - order.get(y.feature)!);
  const unused = (report.features ?? []).filter((x) => !x.users && !x.count);
  const active = report.current?.active ?? 0;
  const max = Math.max(1, ...used.map((x) => x.users));
  // The welcome cards are named by the cards' own titles in this language.
  const cards = t.feed.empty.features,
    starters = t.feed.empty.starters;
  const cardName = (key: string) => {
    const [kind, id] = key.split(":");
    if (kind === "starter") return starters[Number(id)]?.label ?? f.starter(Number(id) + 1);
    return cards.find((c) => c.icon === id)?.title ?? id ?? key;
  };
  return (
    <>
      {used.length === 0 ? (
        <p className="muted">{a().noEvents}</p>
      ) : (
        <ul className="dash-bars dash-bars-2">
          {used.map((x) => {
            const change = countChange(x.users, x.prevUsers);
            return (
              <li key={x.feature}>
                <div className="dash-row-head">
                  <span>{f.names[x.feature] ?? x.feature}</span>
                  <strong title={f.columns.users}>{fmt(x.users)}</strong>
                </div>
                <Bar value={x.users} max={max} />
                <span className="muted tiny">
                  {f.share(pct(x.users, active))} · {f.uses(fmt(x.count))}
                  {change && (
                    <>
                      {" "}
                      ·{" "}
                      <span
                        className={`dash-delta ${change.tone}`}
                        aria-label={`${change.label} · ${a().vsPrevious(report.days)}`}
                      >
                        {change.text}
                      </span>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {unused.length > 0 && (
        <p className="muted tiny dash-unused">
          {f.unused}: {unused.map((x) => f.names[x.feature] ?? x.feature).join(a().activeList.separator)}
        </p>
      )}
      {report.welcomeCards && report.welcomeCards.length > 0 && (
        <div className="dash-sub">
          <h3>{f.welcome}</h3>
          <ul className="dash-chips">
            {report.welcomeCards.map((w) => (
              <li key={w.card}>
                <span>{cardName(w.card)}</span>
                <span className="muted tiny">{f.taps(fmt(w.count), fmt(w.users))}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function Platforms({ report }: { report: AnalyticsReport }) {
  const names = a().platformNames;
  const rows = [...report.platforms].sort((x, y) => y.users - x.users || y.events - x.events);
  const max = Math.max(1, ...rows.map((x) => x.users));
  if (rows.length === 0) return <p className="muted">{a().noEvents}</p>;
  return (
    <ul className="dash-bars">
      {rows.map((x) => (
        <li key={x.platform}>
          <div className="dash-row-head">
            <span>{names[x.platform] ?? x.platform}</span>
            <strong>{fmt(x.users)}</strong>
          </div>
          <Bar value={x.users} max={max} />
        </li>
      ))}
    </ul>
  );
}

function Quality({ quality }: { quality: NonNullable<AnalyticsReport["quality"]> }) {
  const q = a().quality;
  const o = quality.outcomes;
  const parts: Array<{ key: string; n: number; color: DashSeries["color"]; label: string }> = [
    { key: "completed", n: o.completed, color: "--dash-good", label: q.outcomes.completed },
    { key: "other", n: o.other, color: "--dash-series", label: q.outcomes.other },
    { key: "interrupted", n: o.interrupted, color: "--dash-context", label: q.outcomes.interrupted },
    { key: "failed", n: o.failed + o.unknown, color: "--dash-bad", label: q.outcomes.failed },
  ];
  const total = parts.reduce((s, x) => s + x.n, 0);
  return (
    <>
      {total === 0 ? (
        <p className="muted">{q.noTasks}</p>
      ) : (
        <>
          <div
            className="dash-stack"
            role="img"
            aria-label={parts.map((x) => q.share(x.label, fmt(x.n), pct(x.n, total))).join(", ")}
          >
            {parts
              .filter((x) => x.n)
              .map((x) => (
                <i
                  key={x.key}
                  style={{ flexGrow: x.n, background: `var(${x.color})` }}
                  title={q.share(x.label, fmt(x.n), pct(x.n, total))}
                />
              ))}
          </div>
          <div className="dash-legend">
            {parts.map((x) => (
              <span key={x.key}>
                <i style={{ background: `var(${x.color})` }} />
                {q.share(x.label, fmt(x.n), pct(x.n, total))}
              </span>
            ))}
          </div>
        </>
      )}
      <dl className="dash-stats">
        <div>
          <dt>{q.failRate}</dt>
          <dd>{pct(o.failed + o.unknown, total)}</dd>
        </div>
        <div>
          <dt>{q.interrupted}</dt>
          <dd>{pct(o.interrupted, total)}</dd>
        </div>
        <div>
          <dt>{q.median}</dt>
          <dd>{duration(quality.medianMs)}</dd>
        </div>
        <div>
          <dt>{q.p90}</dt>
          <dd>{duration(quality.p90Ms)}</dd>
        </div>
      </dl>
      <dl className="dash-signals">
        <div>
          <dt>{q.signals.stops}</dt>
          <dd>{fmt(quality.stops)}</dd>
        </div>
        <div>
          <dt>{q.signals.retries}</dt>
          <dd>{fmt(quality.retries)}</dd>
        </div>
        <div>
          <dt>{q.signals.likes}</dt>
          <dd>{fmt(quality.likes ?? 0)}</dd>
        </div>
        <div>
          <dt>{q.signals.dislikes}</dt>
          <dd>{fmt(quality.dislikes ?? 0)}</dd>
        </div>
        <div>
          <dt>{q.signals.reports}</dt>
          <dd>{fmt(quality.reports)}</dd>
        </div>
        <div>
          <dt>{q.signals.restoreFailures}</dt>
          <dd>{fmt(quality.restoreFailures)}</dd>
        </div>
      </dl>
      {/* Whose browser, and at what step: enough to tell one account's stuck page from a fault everyone hits. */}
      {quality.restoreAccounts?.length ? (
        <p className="dash-restore-detail muted tiny">
          {q.signals.restoreFailures}:{" "}
          {quality.restoreAccounts.map((x) => `${x.username} ${fmt(x.count)}`).join(a().activeList.separator)}
          {" · "}
          {Object.entries(quality.restoreReasons ?? {})
            .sort((x, y) => y[1] - x[1])
            .map(([k, n]) => `${q.restoreReasons[k] ?? k} ${fmt(n)}`)
            .join(a().activeList.separator)}
        </p>
      ) : null}
    </>
  );
}

type SortKey = "account" | "lastSeen" | "activeDays" | "sessions" | "tasks" | "completion" | "tokens" | "cost";
/** How long opening the console takes on each platform, step by step (median / P90 in seconds). */
function Boot({ rows }: { rows: BootPlatform[] }) {
  const b = a().boot;
  const sec = (ms: number | null) => (ms === null ? "—" : (ms / 1000).toFixed(1));
  const steps = BOOT_METRICS.filter((m): m is Exclude<typeof m, "version"> => m !== "version");
  if (!rows.length) return <p className="muted">{b.empty}</p>;
  return (
    <>
      <div className="dash-table-scroll">
        <table className="dash-table dash-boot">
          <thead>
            <tr>
              <th scope="col">{b.columns.platform}</th>
              <th scope="col">{b.columns.opens}</th>
              <th scope="col">{b.columns.cached}</th>
              {steps.map((m) => (
                <th scope="col" key={m}>
                  {b.columns[m]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.platform}>
                <th scope="row">{a().platformNames[r.platform] ?? r.platform}</th>
                <td>{fmt(r.opens)}</td>
                <td>{pct(r.cached, r.opens)}</td>
                {steps.map((m) => (
                  <td key={m}>
                    {sec(r.times[m].p50)} / {sec(r.times[m].p90)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** Every account in one table: what it did, and the tokens it used (owner only: an estimated cost and today's share of the limit). */
function Accounts({
  rows,
  usage,
  now,
  total,
}: {
  rows: AccountRow[];
  usage: Map<string, AccountUsage> | null;
  now: number;
  total: number;
}) {
  const c = a().accounts;
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "lastSeen", desc: true });
  const value = (r: AccountRow, key: SortKey): number | string => {
    switch (key) {
      case "account":
        return r.username.toLowerCase();
      case "lastSeen":
        return r.lastSeenAt ?? -1;
      case "activeDays":
        return r.activeDays;
      case "sessions":
        return r.sessions;
      case "tasks":
        return r.tasks;
      case "completion":
        return r.tasks ? r.completed / r.tasks : -1;
      case "tokens":
        return usage?.get(r.id)?.totals.total ?? -1;
      case "cost":
        return usage?.get(r.id)?.totals.usd ?? -1;
    }
  };
  const shown = rows
    .filter((r) => r.username.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((x, y) => {
      const vx = value(x, sort.key),
        vy = value(y, sort.key);
      const cmp = typeof vx === "string" ? vx.localeCompare(String(vy)) : vx - (vy as number);
      return (sort.desc ? -cmp : cmp) || x.username.localeCompare(y.username);
    });
  const head = (key: SortKey, wide = false) => {
    const label = key === "cost" ? t.usage.columns.cost : c.columns[key];
    const on = sort.key === key;
    return (
      <th
        scope="col"
        className={wide ? "dash-wide" : undefined}
        aria-sort={on ? (sort.desc ? "descending" : "ascending") : "none"}
      >
        <button
          type="button"
          className="dash-sort"
          aria-label={c.sort(label)}
          onClick={() => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== "account" }))}
        >
          {label}
          <span aria-hidden="true">{on ? (sort.desc ? " ↓" : " ↑") : ""}</span>
        </button>
      </th>
    );
  };
  return (
    <>
      <div className="dash-table-tools">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={c.search}
          aria-label={c.search}
        />
        <span className="muted tiny">{c.count(fmt(shown.length), fmt(total))}</span>
      </div>
      <div className="dash-table-scroll">
        <table className="dash-table dash-accounts">
          <thead>
            <tr>
              {head("account")}
              {head("lastSeen")}
              {head("activeDays")}
              {head("sessions", true)}
              {head("tasks")}
              {head("completion")}
              {usage && (
                <>
                  {head("tokens")}
                  {head("cost")}
                  <th scope="col">{t.usage.columns.quota}</th>
                </>
              )}
              <th scope="col" className="dash-wide dash-text">
                {c.columns.platforms}
              </th>
              <th scope="col" className="dash-wide dash-text">
                {c.columns.model}
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <th scope="row">
                  {r.username}
                  <small>{r.role === "owner" ? t.usage.roles.owner : t.usage.roles.member}</small>
                </th>
                <td>
                  {r.lastSeenAt ? (
                    <time
                      dateTime={new Date(r.lastSeenAt).toISOString()}
                      title={new Date(r.lastSeenAt).toLocaleString(locale)}
                    >
                      {ago(r.lastSeenAt, now)}
                    </time>
                  ) : (
                    <span className="muted">{c.never}</span>
                  )}
                </td>
                <td>{fmt(r.activeDays)}</td>
                <td className="dash-wide">{fmt(r.sessions)}</td>
                <td>{fmt(r.tasks)}</td>
                <td>{pct(r.completed, r.tasks)}</td>
                {usage && <UsageCells x={usage.get(r.id)} />}
                <td className="dash-wide dash-text">
                  {r.platforms.map((p) => a().platformNames[p] ?? p).join(a().activeList.separator) || "—"}
                </td>
                <td className="dash-wide dash-text">{r.model ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown.length === 0 && <p className="muted">{c.empty}</p>}
    </>
  );
}

/** An account's token columns; a dash where its ledger could not be read or it has none. */
function UsageCells({ x }: { x: AccountUsage | undefined }) {
  if (!x?.available)
    return (
      <>
        <td>—</td>
        <td>—</td>
        <td>—</td>
      </>
    );
  return (
    <>
      <td>
        <span
          title={`${fmt(x.totals.total)} · ${t.usage.columns.input} ${fmt(x.totals.input)} · ${t.usage.columns.cached} ${fmt(x.totals.cached)} · ${t.usage.columns.output} ${fmt(x.totals.output)}`}
        >
          {short(x.totals.total)}
        </span>
      </td>
      <td>
        {x.totals.usd == null ? (
          <span className="muted" title={x.model ?? undefined}>
            {t.usage.columns.noPrice}
          </span>
        ) : (
          <span title={x.model ?? undefined}>{usd(x.totals.usd)}</span>
        )}
      </td>
      <td>
        {x.quota ? (
          <span title={`${fmt(x.quota.used)} / ${fmt(x.quota.limit)}`}>{pct(x.quota.used, x.quota.limit)}</span>
        ) : (
          "—"
        )}
      </td>
    </>
  );
}

/** Who was active today: one line each, latest first, with what they did and where. */
function ActiveTodayDialog({
  accounts,
  timezone,
  onClose,
}: {
  accounts: ActiveAccount[] | undefined;
  timezone: string;
  onClose: () => void;
}) {
  const l = a().activeList;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);
  return createPortal(
    <PopupSurface className="modal-backdrop" onClick={onClose}>
      <div
        className="modal dash-active"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dash-active-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="dash-active-title">{l.title(fmt(accounts?.length ?? 0))}</h3>
        {!accounts ? (
          <p className="muted">{l.unsupported}</p>
        ) : accounts.length === 0 ? (
          <p className="muted">{l.empty}</p>
        ) : (
          <ul>
            {accounts.map((x, i) => (
              <li key={`${x.username ?? ""}-${i}`}>
                <div>
                  <strong>{x.username ?? l.deleted}</strong>
                  {x.role && <small>{x.role === "owner" ? t.usage.roles.owner : t.usage.roles.member}</small>}
                  <time className="muted" dateTime={new Date(x.lastSeenAt).toISOString()}>
                    {l.lastSeen(
                      new Date(x.lastSeenAt).toLocaleTimeString(locale, {
                        timeZone: timezone,
                        hour: "2-digit",
                        minute: "2-digit",
                      }),
                    )}
                  </time>
                </div>
                <p className="muted tiny">
                  {[
                    l.events(fmt(x.events)),
                    l.tasks(fmt(x.tasks)),
                    ...(x.platforms.length
                      ? [x.platforms.map((p) => a().platformNames[p] ?? p).join(l.separator)]
                      : []),
                  ].join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        )}
        <div className="modal-actions">
          <button className="ghost" onClick={onClose} autoFocus>
            {l.close}
          </button>
        </div>
      </div>
    </PopupSurface>,
    document.body,
  );
}

export { Funnel, Retention, Features, Platforms, Quality, Boot, Accounts, ActiveTodayDialog };
