import { InlineLoading } from "./Brand";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { CapabilitiesResponse } from "../types";
import { t } from "../i18n";

/** 「API」tab: the sandbox capabilities and a request console against its API. */
export function ApiTab({ notify }: { notify: (message: string, level?: "info" | "error") => void }) {
  const [caps, setCaps] = useState<CapabilitiesResponse | null>(null);
  const [capsLoading, setCapsLoading] = useState(true);
  const [method, setMethod] = useState("GET");
  const [path, setPath] = useState("/v1/sandbox");
  const [body, setBody] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await api.capabilities();
        if (!cancelled) setCaps(data);
      } catch (err) {
        if (!cancelled) notify(err instanceof Error ? err.message : String(err), "error");
      } finally {
        if (!cancelled) setCapsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [notify]);

  return (
    <div className="caps">
      <div className="cap-groups">
        {capsLoading && !caps && (
          <p>
            <InlineLoading label={t.workspace.api.loading} />
          </p>
        )}
        {caps?.inventory.groups.map((group) => (
          <details key={group.id} open={group.id === "browser"}>
            <summary>
              {group.title}
              <span className="muted">{t.workspace.api.endpointCount(group.endpoints.length)}</span>
            </summary>
            <p className="muted">{group.description}</p>
            {group.surfaces.length > 0 && (
              <div className="chips">
                {group.surfaces.map((s) => (
                  <button
                    key={s.path}
                    type="button"
                    className="chip"
                    onClick={() => {
                      setMethod("GET");
                      setPath(s.path);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            )}
            <ul className="endpoints">
              {group.endpoints.map((e) => (
                <li key={`${e.method}${e.path}`}>
                  <button
                    type="button"
                    className="endpoint"
                    onClick={() => {
                      setMethod(e.method);
                      setPath(e.path);
                    }}
                  >
                    <span className={`method ${e.method}`}>{e.method}</span>
                    <code>{e.path}</code>
                    <span className="muted">{e.summary}</span>
                  </button>
                </li>
              ))}
            </ul>
          </details>
        ))}
      </div>

      <div className="explorer">
        <h4>{t.workspace.api.call}</h4>
        <div className="row">
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="/v1/..." />
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void (async () => {
                try {
                  let parsed: unknown;
                  if (body.trim()) parsed = JSON.parse(body);
                  const res = await api.sandboxRequest(method, path, parsed);
                  setResult(`HTTP ${res.status}\n${res.body}`);
                } catch (err) {
                  setResult(err instanceof Error ? err.message : String(err));
                } finally {
                  setBusy(false);
                }
              })();
            }}
          >
            {t.workspace.api.send}
          </button>
        </div>
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder={t.workspace.api.bodyPlaceholder}
          spellCheck={false}
        />
        {result !== null && <pre className="result">{result}</pre>}

        <h4>{t.workspace.api.mcpServers}</h4>
        <p className="muted">
          {capsLoading && !caps
            ? t.workspace.api.reading
            : caps?.mcpServers.length
              ? caps.mcpServers.join(t.workspace.api.listSeparator)
              : caps
                ? t.workspace.api.noMcp
                : t.workspace.api.readFailed}
        </p>
        <h4>{t.workspace.api.skills}</h4>
        <p className="muted">
          {capsLoading && !caps
            ? t.workspace.api.reading
            : caps?.skills.length
              ? caps.skills.map((s) => s.name).join(t.workspace.api.listSeparator)
              : caps
                ? t.workspace.api.noSkills
                : t.workspace.api.readFailed}
        </p>
        {caps?.inventory.sandboxVersion && (
          <p className="muted">{t.workspace.api.sandboxVersion(caps.inventory.sandboxVersion)}</p>
        )}
      </div>
    </div>
  );
}
