import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { DashChartSpec } from "../dashboardCharts";
import type { MountedChart } from "../chartRender";
import { a, type Change } from "./analyticsFormat";

function Kpi({
  label,
  value,
  sub,
  change,
  days,
  onClick,
  buttonRef,
  more,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  change?: Change;
  days: number;
  onClick?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  more?: string;
}) {
  const body = (
    <>
      <span className="dash-kpi-label">{label}</span>
      <span className="dash-kpi-figure">
        <strong className="dash-kpi-value">{value}</strong>
        {change && (
          <span
            className={`dash-delta ${change.tone}`}
            title={a().vsPrevious(days)}
            aria-label={`${change.label} · ${a().vsPrevious(days)}`}
          >
            {change.text}
          </span>
        )}
      </span>
      {sub && <span className="dash-kpi-sub">{sub}</span>}
      {more && <span className="dash-kpi-more">{more}</span>}
    </>
  );
  return onClick ? (
    <button ref={buttonRef} type="button" className="dash-kpi dash-kpi-button" aria-haspopup="dialog" onClick={onClick}>
      {body}
    </button>
  ) : (
    <article className="dash-kpi">{body}</article>
  );
}

/* ---------------------------------------------------------------- charts */

/** ECharts is large: loaded once the dashboard draws its first chart (with chartRender.ts, shared with message charts). */
let loading: Promise<typeof import("../dashboardCharts")> | null = null;
function renderer() {
  loading ??= import("../dashboardCharts");
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

/** One daily chart: a title and its headline figure, the plot, and a legend when it has more than one series. */
function DashChart({ label, summary, spec }: { label: string; summary: string; spec: DashChartSpec }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"drawing" | "ready" | "failed">("drawing");
  useEffect(() => {
    let live = true,
      mounted: MountedChart | null = null;
    renderer()
      .then(({ mountDashChart }) => {
        if (!live || !host.current) return;
        mounted = mountDashChart(host.current, spec);
        setState("ready");
      })
      .catch(() => {
        if (live) setState("failed");
      });
    return () => {
      live = false;
      mounted?.dispose();
    };
  }, [spec]);
  return (
    <figure className="dash-chart" role="img" aria-label={a().charts.label(label)}>
      <figcaption>
        <span>{label}</span>
        <strong>{summary}</strong>
      </figcaption>
      <div className="dash-canvas-wrap">
        <div ref={host} className="dash-canvas" data-state={state} />
        {state !== "ready" && (
          <span className="dash-canvas-status muted tiny">
            {state === "drawing" ? a().charts.drawing : a().charts.failedToDraw}
          </span>
        )}
      </div>
      {spec.series.length > 1 && (
        <div className="dash-legend">
          {spec.series.map((s) => (
            <span key={s.name}>
              <i className={s.type === "line" ? "line" : undefined} style={{ background: `var(${s.color})` }} />
              {s.name}
            </span>
          ))}
        </div>
      )}
    </figure>
  );
}

/* ---------------------------------------------------------------- sections */

/** A horizontal bar: its share of the largest value, in the dashboard's one series hue. */
const Bar = ({ value, max }: { value: number; max: number }) => (
  <b className="dash-bar" aria-hidden="true">
    <i style={{ width: `${max ? Math.max(value ? 2 : 0, (value / max) * 100) : 0}%` }} />
  </b>
);

function Section({
  id,
  title,
  aside,
  children,
  className = "",
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`dash-card ${className}`} aria-labelledby={id}>
      <div className="dash-card-head">
        <h2 id={id}>{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

export { Kpi, DashChart, Bar, Section };
