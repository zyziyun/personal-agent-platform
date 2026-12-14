import { InlineLoading } from "./Brand";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { PopupPresence } from "./PopupMotion";
import type { AnalyticsReport } from "../../../common/analytics";
import type { UsageReport } from "../../../common/usage";
import type { DashChartSpec, DashSeries } from "../dashboardCharts";
import { locale, t } from "../i18n";
import { fmt, short, one, usd, pct, duration, RANGES, a, countChange, rateChange, rate } from "./analyticsFormat";
import { Kpi, DashChart, Section } from "./AnalyticsBlocks";
import {
  Funnel,
  Retention,
  Features,
  Platforms,
  Quality,
  Boot,
  Accounts,
  ActiveTodayDialog,
} from "./AnalyticsSections";

/* ---------------------------------------------------------------- the page */

/**
 * The owner's dashboard (src/control/analytics.ts, src/control/usage): an overview with the change against the
 * period before, daily trends, the activation funnel and new accounts' retention, feature use, platforms, task
 * quality, every account and token usage. One range above everything scopes it all.
 */
export function AnalyticsDashboard({ onExpired }: { onExpired: () => void }) {
  const [days, setDays] = useState(30);
  const [product, setProduct] = useState<AnalyticsReport | null>(null),
    [usage, setUsage] = useState<UsageReport | null>(null);
  const [errors, setErrors] = useState<{ product?: string; usage?: string }>({});
  const [refresh, setRefresh] = useState(0);
  const [showActive, setShowActive] = useState(false);
  const activeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const fail = (key: "product" | "usage", fallback: string) => (err: unknown) => {
      if (controller.signal.aborted) return;
      if (err instanceof ApiError && err.status === 401) onExpired();
      else setErrors((e) => ({ ...e, [key]: err instanceof Error ? err.message : fallback }));
    };
    const load = async () => {
      if (busy) return;
      busy = true;
      await Promise.all([
        api.analytics(days, controller.signal).then(
          (d) => {
            if (!controller.signal.aborted) {
              setProduct(d);
              setErrors((e) => ({ ...e, product: "" }));
            }
          },
          fail("product", a().readFailed),
        ),
        api.usage(days, controller.signal).then(
          (d) => {
            if (!controller.signal.aborted) {
              setUsage(d);
              setErrors((e) => ({ ...e, usage: "" }));
            }
          },
          fail("usage", t.usage.readFailed),
        ),
      ]);
      busy = false;
    };
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 60_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [days, refresh, onExpired]);

  // A new range keeps the last figures on screen, dimmed, until its own arrive.
  const p = product,
    u = usage;
  const stale = (p && p.days !== days) || (u && u.days !== days);
  const tz = p?.timezone ?? u?.timezone;
  const generated = Math.min(p?.generatedAt ?? Infinity, u?.generatedAt ?? Infinity);
  const valid = u?.accounts.filter((x) => x.available) ?? [];
  const tokenTotal = valid.reduce((n, x) => n + x.totals.total, 0);
  const costTotal = valid.reduce((n, x) => n + (x.totals.usd ?? 0), 0);
  const usageOf = u ? new Map(u.accounts.map((x) => [x.id, x])) : null;
  const c = a().charts;

  const charts = useMemo(() => {
    if (!p) return null;
    const x = p.dates;
    const series = (
      name: string,
      values: number[],
      color: DashSeries["color"],
      type: DashSeries["type"] = "bar",
      stack = false,
    ): DashSeries => ({ name, values, color, type, stack });
    return {
      active: {
        x,
        format: fmt,
        series: [
          series(
            c.dau,
            p.daily.map((d) => d.active),
            "--dash-series",
          ),
          ...(p.daily.every((d) => d.wau !== undefined)
            ? [
                series(
                  c.wau,
                  p.daily.map((d) => d.wau ?? 0),
                  "--dash-context",
                  "line",
                ),
              ]
            : []),
        ],
      },
      // Good at the base, bad on top, the working ones between: the two outcome colors never touch.
      tasks: {
        x,
        format: fmt,
        series: [
          series(
            c.completed,
            p.daily.map((d) => d.completed),
            "--dash-good",
            "bar",
            true,
          ),
          series(
            c.other,
            p.daily.map((d) => Math.max(0, d.tasks - d.completed - d.failed)),
            "--dash-series",
            "bar",
            true,
          ),
          series(
            c.failed,
            p.daily.map((d) => d.failed),
            "--dash-bad",
            "bar",
            true,
          ),
        ],
      },
      signups: {
        x,
        format: fmt,
        series: [
          series(
            c.signups,
            p.daily.map((d) => d.signups),
            "--dash-series",
          ),
        ],
      },
    } satisfies Record<string, DashChartSpec>;
  }, [p, c]);
  const tokenChart = useMemo<DashChartSpec | null>(() => {
    if (!u) return null;
    const counted = u.accounts.filter((x) => x.available);
    return {
      x: u.dates,
      format: short,
      series: [
        {
          name: c.tokens,
          type: "bar",
          color: "--dash-series",
          values: u.dates.map((_, i) => counted.reduce((n, acc) => n + (acc.days[i]?.total ?? 0), 0)),
        },
      ],
    };
  }, [u, c]);

  const cur = p?.current,
    prev = p?.previous;
  const engaged = p?.accounts?.filter((x) => x.activeDays > 0) ?? [];
  const now = p?.generatedAt ?? Date.now();

  return (
    <section className="usage-dashboard" aria-labelledby="analytics-title">
      <header className="chat-head">
        <div className="chat-title">
          <h2 id="analytics-title">{a().title}</h2>
          <span className="task-list-sub muted tiny">{a().subtitle}</span>
        </div>
        <div className="chat-head-actions">
          <button className="ghost" onClick={() => setRefresh((v) => v + 1)}>
            {a().refresh}
          </button>
        </div>
      </header>
      <div className="usage-body dash-body">
        <div className="dash-toolbar">
          <div className="dash-range" role="radiogroup" aria-label={a().range}>
            {RANGES.map((n) => (
              <button
                key={n}
                type="button"
                role="radio"
                aria-checked={days === n}
                className={days === n ? "on" : undefined}
                onClick={() => setDays(n)}
              >
                {a().lastDays(n)}
              </button>
            ))}
          </div>
          {tz && (
            <span className="dash-updated muted tiny">
              {a().updated(
                new Date(generated).toLocaleTimeString(locale, { timeZone: tz, hour: "2-digit", minute: "2-digit" }),
              )}
            </span>
          )}
        </div>
        {errors.product && (
          <p className="banner error" role="alert">
            {a().stale(errors.product)}
          </p>
        )}
        {errors.usage && (
          <p className="banner error" role="alert">
            {a().stale(errors.usage)}
          </p>
        )}
        {p && !cur && <p className="banner">{a().olderControl}</p>}
        {!p && !u ? (
          <p>
            <InlineLoading label={a().loading} />
          </p>
        ) : (
          <div className={`dash-content${stale ? " is-refreshing" : ""}`} aria-busy={stale ? true : undefined}>
            <section className="dash-overview" aria-labelledby="dash-overview">
              <h2 id="dash-overview" className="dash-sr-only">
                {a().sections.overview}
              </h2>
              <div className="dash-kpis">
                {p && cur && prev && (
                  <>
                    <Kpi
                      days={p.days}
                      label={a().kpi.active}
                      value={fmt(cur.active)}
                      change={countChange(cur.active, prev.active)}
                      sub={a().kpi.activeSub(fmt(p.totals.activeToday), fmt(p.totals.active7), fmt(p.totals.active30))}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.today}
                      value={fmt(p.totals.activeToday)}
                      sub={a().kpi.todaySub(pct(p.totals.activeToday, p.totals.active30))}
                      onClick={() => setShowActive(true)}
                      buttonRef={activeButton}
                      more={a().activeList.open}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.signups}
                      value={fmt(cur.signups)}
                      change={countChange(cur.signups, prev.signups)}
                      sub={a().kpi.signupsSub(fmt(p.totals.accounts))}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.tasks}
                      value={fmt(cur.tasks)}
                      change={countChange(cur.tasks, prev.tasks)}
                      sub={a().kpi.tasksSub(
                        fmt(p.totals.sources.manual),
                        fmt(p.totals.sources.schedule),
                        fmt(p.totals.sources.gadget),
                      )}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.completion}
                      value={pct(cur.completed, cur.tasks)}
                      change={rateChange(rate(cur), rate(prev))}
                      sub={a().kpi.completionSub(fmt(cur.failed), fmt(cur.interrupted))}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.duration}
                      value={duration(cur.medianTaskMs)}
                      change={
                        cur.medianTaskMs !== null && prev.medianTaskMs !== null
                          ? countChange(cur.medianTaskMs, prev.medianTaskMs, false)
                          : null
                      }
                      sub={a().kpi.durationSub(duration(p.quality?.p90Ms ?? null))}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.sessions}
                      value={fmt(cur.sessions)}
                      change={countChange(cur.sessions, prev.sessions)}
                      sub={a().kpi.sessionsSub(
                        one(cur.active ? cur.sessions / cur.active : 0),
                        one(engaged.length ? engaged.reduce((n, x) => n + x.activeDays, 0) / engaged.length : 0),
                      )}
                    />
                  </>
                )}
                {p && !cur && (
                  <>
                    <Kpi
                      days={p.days}
                      label={a().kpi.signups}
                      value={fmt(p.totals.signups)}
                      sub={a().kpi.signupsSub(fmt(p.totals.accounts))}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.today}
                      value={fmt(p.totals.activeToday)}
                      sub={a().kpi.activeSub(fmt(p.totals.activeToday), fmt(p.totals.active7), fmt(p.totals.active30))}
                      onClick={() => setShowActive(true)}
                      buttonRef={activeButton}
                      more={a().activeList.open}
                    />
                    <Kpi
                      days={p.days}
                      label={a().kpi.tasks}
                      value={fmt(p.totals.tasks)}
                      sub={a().kpi.tasksSub(
                        fmt(p.totals.sources.manual),
                        fmt(p.totals.sources.schedule),
                        fmt(p.totals.sources.gadget),
                      )}
                    />
                    <Kpi days={p.days} label={a().kpi.completion} value={pct(p.totals.completed, p.totals.tasks)} />
                  </>
                )}
                {u && (
                  <Kpi
                    days={u.days}
                    label={a().kpi.tokens}
                    value={<span title={fmt(tokenTotal)}>{short(tokenTotal)}</span>}
                    sub={
                      <>
                        {valid.some((x) => x.totals.usd !== undefined) && (
                          <span className="dash-kpi-cost">{a().kpi.cost(usd(costTotal))}</span>
                        )}
                        {a().kpi.tokensSub(
                          short(valid.reduce((n, x) => n + x.totals.input, 0)),
                          short(valid.reduce((n, x) => n + x.totals.output, 0)),
                        )}
                      </>
                    }
                  />
                )}
              </div>
            </section>

            {(charts || tokenChart) && (
              <Section id="dash-trends" title={a().sections.trends} className="dash-wide-card">
                <div className="dash-charts">
                  {charts && p && (
                    <>
                      <DashChart
                        label={c.active}
                        summary={c.avg(one(p.daily.reduce((n, d) => n + d.active, 0) / Math.max(1, p.daily.length)))}
                        spec={charts.active}
                      />
                      <DashChart label={c.tasks} summary={c.total(fmt(p.totals.tasks))} spec={charts.tasks} />
                      <DashChart label={c.signups} summary={c.total(fmt(p.totals.signups))} spec={charts.signups} />
                    </>
                  )}
                  {tokenChart && <DashChart label={c.tokens} summary={c.total(short(tokenTotal))} spec={tokenChart} />}
                </div>
              </Section>
            )}

            {p?.activation && (
              <div className="dash-grid">
                <Section id="dash-activation" title={a().sections.activation}>
                  <Funnel steps={p.activation} />
                </Section>
                <div className="dash-column">
                  <Section id="dash-retention" title={a().sections.retention}>
                    <Retention cohorts={p.cohorts ?? []} />
                  </Section>
                  {p.features && (
                    <Section id="dash-platforms" title={a().sections.platforms}>
                      <Platforms report={p} />
                    </Section>
                  )}
                </div>
              </div>
            )}

            {p?.quality && (
              <Section id="dash-quality" title={a().sections.quality} className="dash-wide-card">
                <Quality quality={p.quality} />
              </Section>
            )}

            {p?.features && (
              <Section id="dash-features" title={a().sections.features} className="dash-wide-card">
                <Features report={p} />
              </Section>
            )}

            {p?.boot && (
              <Section id="dash-boot" title={a().sections.boot} className="dash-wide-card">
                <Boot rows={p.boot} />
              </Section>
            )}

            {p?.accounts && (
              <Section id="dash-accounts" title={a().sections.accounts} className="dash-wide-card">
                {u?.accounts.some((x) => !x.available) && (
                  <p className="banner error" role="alert">
                    {t.usage.unavailable(u.accounts.filter((x) => !x.available).map((x) => x.username))}
                  </p>
                )}
                <Accounts rows={p.accounts} usage={usageOf} now={now} total={p.accounts.length} />
              </Section>
            )}

            {/* Without the activity report the token table stands alone. */}
            {u && !p?.accounts && (
              <Section id="dash-tokens" title={a().sections.tokens} className="dash-wide-card dash-tokens">
                {u.accounts.some((x) => !x.available) && (
                  <p className="banner error" role="alert">
                    {t.usage.unavailable(u.accounts.filter((x) => !x.available).map((x) => x.username))}
                  </p>
                )}
                {tokenTotal === 0 ? (
                  <p className="muted">{t.usage.noUsage}</p>
                ) : (
                  <div className="dash-table-scroll">
                    <table className="dash-table">
                      <thead>
                        <tr>
                          <th scope="col">{t.usage.columns.user}</th>
                          <th scope="col">{t.usage.columns.total}</th>
                          <th scope="col">{t.usage.columns.share}</th>
                          <th scope="col">{t.usage.columns.input}</th>
                          <th scope="col" className="dash-wide">
                            {t.usage.columns.cached}
                          </th>
                          <th scope="col">{t.usage.columns.output}</th>
                          <th scope="col">{t.usage.columns.cost}</th>
                          <th scope="col">{t.usage.columns.quota}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {[...u.accounts]
                          .sort((x, y) => (y.available ? y.totals.total : -1) - (x.available ? x.totals.total : -1))
                          .map((x) => (
                            <tr key={x.id}>
                              <th scope="row">
                                {x.username}
                                <small>{x.role === "owner" ? t.usage.roles.owner : t.usage.roles.member}</small>
                              </th>
                              {x.available ? (
                                <>
                                  <td>
                                    <span title={fmt(x.totals.total)}>{short(x.totals.total)}</span>
                                  </td>
                                  <td>{pct(x.totals.total, tokenTotal)}</td>
                                  <td>
                                    <span title={fmt(x.totals.input)}>{short(x.totals.input)}</span>
                                  </td>
                                  <td className="dash-wide">
                                    <span title={fmt(x.totals.cached)}>{short(x.totals.cached)}</span>
                                  </td>
                                  <td>
                                    <span title={fmt(x.totals.output)}>{short(x.totals.output)}</span>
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
                                      <span title={`${fmt(x.quota.used)} / ${fmt(x.quota.limit)}`}>
                                        {pct(x.quota.used, x.quota.limit)}
                                      </span>
                                    ) : (
                                      "—"
                                    )}
                                  </td>
                                </>
                              ) : (
                                <td colSpan={7}>{t.usage.notAvailable}</td>
                              )}
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Section>
            )}

            <div className="dash-card dash-wide-card dash-more">
              {p && (
                <details className="dash-details">
                  <summary>{a().daily}</summary>
                  <div className="dash-table-scroll">
                    <table className="dash-table">
                      <thead>
                        <tr>
                          <th scope="col">{a().columns.date}</th>
                          {(["active", "signups", "logins", "sessions", "tasks", "completed", "failed"] as const).map(
                            (k) => (
                              <th scope="col" key={k}>
                                {a().columns[k]}
                              </th>
                            ),
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {[...p.daily].reverse().map((d) => (
                          <tr key={d.date}>
                            <th scope="row">{d.date}</th>
                            {(["active", "signups", "logins", "sessions", "tasks", "completed", "failed"] as const).map(
                              (k) => (
                                <td key={k}>{d[k] === undefined ? "—" : fmt(d[k]!)}</td>
                              ),
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}

              {p && (
                <details className="dash-details">
                  <summary>{a().allEvents}</summary>
                  {p.events.length === 0 ? (
                    <p className="muted">{a().noEvents}</p>
                  ) : (
                    <div className="dash-table-scroll">
                      <table className="dash-table">
                        <thead>
                          <tr>
                            <th scope="col">{a().eventColumns.event}</th>
                            <th scope="col">{a().eventColumns.count}</th>
                            <th scope="col">{a().eventColumns.users}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {p.events.map((e) => (
                            <tr key={e.name}>
                              <th scope="row">
                                {a().events[e.name] ?? e.name}
                                <small>{e.name}</small>
                              </th>
                              <td>{fmt(e.count)}</td>
                              <td>{fmt(e.users)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </details>
              )}

              <details className="dash-details">
                <summary>{a().methodology}</summary>
                {p?.activation && <p className="dash-note muted tiny">{a().funnel.note}</p>}
                {p?.features && <p className="dash-note muted tiny">{a().features.note}</p>}
                {p?.boot && <p className="dash-note muted tiny">{a().boot.note}</p>}
                {p && (
                  <p className="dash-note muted tiny">
                    {a().note(
                      p.collectionStartedAt
                        ? new Date(p.collectionStartedAt).toLocaleString(locale, { timeZone: tz })
                        : null,
                    )}
                  </p>
                )}
                {u && <p className="dash-note muted tiny">{t.usage.note}</p>}
                {u && <p className="dash-note muted tiny">{t.usage.historyNote}</p>}
                {u && <p className="dash-note muted tiny">{t.usage.costNote}</p>}
                {u && <p className="dash-note muted tiny">{t.usage.quotaNote}</p>}
                {u && (
                  <ul className="usage-coverage muted tiny">
                    {u.accounts.map((x) => (
                      <li key={x.id}>
                        {t.usage.coverage(
                          x.username,
                          x.collectionStartedAt
                            ? new Date(x.collectionStartedAt).toLocaleString(locale, { timeZone: tz })
                            : null,
                          x.firstRecordAt
                            ? new Date(x.firstRecordAt).toLocaleDateString(locale, { timeZone: tz })
                            : null,
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </details>
            </div>
          </div>
        )}
      </div>
      <PopupPresence onExited={() => activeButton.current?.focus()}>
        {showActive && p && (
          <ActiveTodayDialog
            accounts={p.activeTodayAccounts}
            timezone={p.timezone}
            onClose={() => setShowActive(false)}
          />
        )}
      </PopupPresence>
    </section>
  );
}
