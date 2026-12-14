import { InlineLoading } from "./Brand";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { onDownloadClick } from "../saveFile";
import type { DocumentReadiness, FileEntry } from "../types";
import { baseName, kindLabel, workspaceFileKind, type WorkspaceFileKind } from "../sandboxLink";
import { t } from "../i18n";

/** Fixed workspace root inside the sandbox (matches the control plane). */
const WORKSPACE_HOME = "/home/gem/workspace";

/** Lowercase extension of a path ("" when it has none). */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

/**
 * Conversions the sandbox toolchain can actually perform for a source file.
 *
 * Only real combinations are offered: showing "Excel" for a Word file would be a
 * promise LibreOffice cannot keep, an unsupported source simply has no
 * conversion entry at all, and a format is never offered as a target of itself
 * (the server rejects a same-format conversion).
 */
function convertTargetsFor(path: string | null): Array<{ value: string; label: string }> {
  const kind = path ? workspaceFileKind(path) : null;
  const source = path ? extensionOf(path) : "";
  const options = optionsForKind(kind);
  return options.filter((option) => option.value !== source);
}

function optionsForKind(kind: WorkspaceFileKind | null): Array<{ value: string; label: string }> {
  switch (kind) {
    case "word":
      return [
        { value: "pdf", label: "PDF" },
        { value: "docx", label: "Word (.docx)" },
        { value: "txt", label: t.workspace.convert.formats.txt },
        { value: "odt", label: t.workspace.convert.formats.odt },
      ];
    case "excel":
      return [
        { value: "pdf", label: "PDF" },
        { value: "xlsx", label: "Excel (.xlsx)" },
        { value: "csv", label: "CSV" },
        { value: "ods", label: t.workspace.convert.formats.ods },
      ];
    case "ppt":
      return [
        { value: "pdf", label: "PDF" },
        { value: "pptx", label: "PowerPoint (.pptx)" },
        { value: "odp", label: t.workspace.convert.formats.odp },
      ];
    case "pdf":
      // No verified LibreOffice target for PDF input in this sandbox.
      return [];
    case "image":
      return [{ value: "pdf", label: "PDF" }];
    case "text":
      return [
        { value: "pdf", label: "PDF" },
        { value: "docx", label: "Word (.docx)" },
      ];
    default:
      return [];
  }
}

/**
 * 「文件」tab: one directory, one file list.
 *
 * Browse, upload, create, preview, download, delete and (for plain text) edit a
 * workspace file — plus, for the formats the sandbox can actually convert, a per
 * row conversion entry with a compact panel. Readiness of the sandbox document
 * toolchain is a secondary, collapsed detail at the bottom: a missing toolchain
 * never blocks browsing or uploading ordinary files.
 */
export function FilesTab({
  canConfigure,
  notify,
  onPreview,
}: {
  canConfigure: boolean;
  notify: (message: string, level?: "info" | "error") => void;
  onPreview: (path: string) => void;
}) {
  /** The directory the list actually shows. Only a server response sets it. */
  const [path, setPath] = useState(WORKSPACE_HOME);
  /** The path input's own value, so typing never repoints the loaded directory. */
  const [draft, setDraft] = useState(WORKSPACE_HOME);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [editing, setEditing] = useState<{ path: string; content: string } | null>(null);
  const [newName, setNewName] = useState("");

  // Document tooling is optional for everything above; it only unlocks conversion.
  const [readiness, setReadiness] = useState<DocumentReadiness | null>(null);
  const [checking, setChecking] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [convertPath, setConvertPath] = useState<string | null>(null);
  const [format, setFormat] = useState("pdf");
  const [converting, setConverting] = useState(false);
  const [output, setOutput] = useState<{ path: string; bytes: number } | null>(null);

  /** Monotonic navigation id: a late listing must never override a newer choice. */
  const navGenRef = useRef(0);
  const convertPanelRef = useRef<HTMLElement | null>(null);

  const load = useCallback(
    async (target: string) => {
      const generation = ++navGenRef.current;
      setLoading(true);
      try {
        const data = await api.listFiles(target);
        if (generation !== navGenRef.current) return; // superseded by a newer navigation
        const shown = data.path ?? target;
        setEntries(data.files ?? []);
        setPath(shown);
        setDraft(shown);
      } catch (err) {
        if (generation !== navGenRef.current) return;
        notify(err instanceof Error ? err.message : String(err), "error");
      } finally {
        if (generation === navGenRef.current) setLoading(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    void load(WORKSPACE_HOME);
  }, [load]);

  /** Move to another directory: anything selected for the previous one is stale. */
  const navigate = useCallback(
    (dir: string) => {
      setConvertPath(null);
      setOutput(null);
      setEditing(null);
      void load(dir);
    },
    [load],
  );

  /** Stay where the user is and re-read the directory that is actually shown. */
  const refresh = useCallback(() => void load(path), [load, path]);

  /**
   * Re-list the directory an operation ran in, but only if the user has not
   * navigated elsewhere meanwhile: an unconditional reload would bump the
   * navigation id and cancel the listing already on its way to the directory
   * they chose.
   */
  const reloadIfUnchanged = useCallback(
    (generation: number, dir: string) => {
      if (navGenRef.current === generation) void load(dir);
    },
    [load],
  );

  const check = useCallback(
    async (refreshReadiness = false) => {
      setChecking(true);
      try {
        setReadiness(await api.documentReadiness(refreshReadiness));
      } catch (err) {
        notify(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setChecking(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    void check();
  }, [check]);

  const install = useCallback(async () => {
    setInstalling(true);
    try {
      const result = await api.provisionDocuments();
      setReadiness(result.readiness);
      notify(result.message, result.ok ? "info" : "error");
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setInstalling(false);
    }
  }, [notify]);

  const parent = useMemo(() => path.replace(/\/[^/]+\/?$/, "") || "/", [path]);
  const ready = readiness?.ready === true;
  const previewReady = readiness?.previewReady === true;
  const authoringReady = readiness?.authoringReady === true;
  const convertTargets = useMemo(() => convertTargetsFor(convertPath), [convertPath]);
  const convertKind = convertPath ? workspaceFileKind(convertPath) : null;

  // Keep the chosen format valid for the file currently in the panel.
  useEffect(() => {
    if (convertTargets.length === 0) return;
    if (!convertTargets.some((option) => option.value === format)) setFormat(convertTargets[0].value);
  }, [convertTargets, format]);

  // The panel sits below the list, so picking 转换 from a row far down must bring
  // it into view instead of leaving the feedback off-screen.
  useEffect(() => {
    if (!convertPath) return;
    convertPanelRef.current?.scrollIntoView({ block: "nearest" });
  }, [convertPath]);

  const convert = useCallback(async () => {
    const source = convertPath;
    if (!source || converting) return; // one conversion at a time
    // Remember the navigation this conversion belongs to: if the user moves to
    // another directory while it runs, the finished result must not load the
    // old one back (that would also supersede the newer, still-pending listing).
    const generation = navGenRef.current;
    setConverting(true);
    setOutput(null);
    try {
      // The server validates the path and format and runs the fixed container
      // command; the console never builds a shell string.
      const result = await api.convertDocument(source, format);
      setOutput(result);
      notify(t.workspace.convert.done(result.path));
      if (navGenRef.current === generation) void load(path);
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setConverting(false);
    }
  }, [convertPath, converting, format, load, notify, path]);

  // One line per user-facing capability, with the underlying library/command in
  // a collapsed detail: the operator sees readiness, not an implementation list.
  const capabilityRows = [
    {
      label: t.workspace.docs.rows.word,
      ok: readiness?.tools.soffice === true && readiness?.python.docx === true,
      detail: "LibreOffice + python-docx",
    },
    {
      label: t.workspace.docs.rows.excel,
      ok: readiness?.tools.soffice === true && readiness?.python.openpyxl === true,
      detail: "LibreOffice + openpyxl",
    },
    {
      label: t.workspace.docs.rows.ppt,
      ok: readiness?.tools.soffice === true && readiness?.python.pptx === true,
      detail: "LibreOffice + python-pptx",
    },
    {
      label: t.workspace.docs.rows.pdf,
      ok: readiness?.tools.pdftoppm === true,
      detail: "poppler (pdftoppm / pdfinfo)",
    },
    { label: t.workspace.docs.rows.cjkFont, ok: readiness?.tools.cjkFont === true, detail: "fonts-noto-cjk" },
  ];

  return (
    <div className="files">
      <div className="row">
        <button type="button" className="ghost" onClick={() => navigate(parent)} disabled={path === "/"}>
          {t.workspace.files.up}
        </button>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && navigate(draft)}
          aria-label={t.workspace.files.currentDir}
        />
        <button type="button" className="ghost" onClick={refresh}>
          {t.workspace.files.refresh}
        </button>
      </div>
      <div className="row">
        <input
          placeholder={t.workspace.files.newNamePlaceholder}
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <button
          type="button"
          className="ghost"
          onClick={() => {
            const name = newName.trim();
            if (!name) return;
            // The loaded directory, captured now: a later draft edit or a
            // navigation must not retarget this write.
            const dir = path;
            const generation = navGenRef.current;
            void (async () => {
              try {
                await api.writeFile(`${dir}/${name}`, "");
                setNewName("");
                reloadIfUnchanged(generation, dir);
              } catch (err) {
                notify(err instanceof Error ? err.message : String(err), "error");
              }
            })();
          }}
        >
          {t.workspace.files.newFile}
        </button>
        <button
          type="button"
          className="ghost"
          onClick={() => {
            const name = newName.trim();
            if (!name) return;
            const dir = path;
            const generation = navGenRef.current;
            void (async () => {
              try {
                await api.mkdir(`${dir}/${name}`);
                setNewName("");
                reloadIfUnchanged(generation, dir);
              } catch (err) {
                notify(err instanceof Error ? err.message : String(err), "error");
              }
            })();
          }}
        >
          {t.workspace.files.newDir}
        </button>
        {/* Same robust pattern as the chat composer: a real label opens the
            native picker instead of a programmatic click on a hidden input. */}
        <label className="file-button">
          {t.workspace.files.upload}
          <input
            type="file"
            className="file-input"
            aria-label={t.workspace.files.uploadInput}
            data-testid="workspace-upload-input"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              const dir = path;
              const generation = navGenRef.current;
              void (async () => {
                try {
                  const uploaded = await api.upload(file, dir);
                  notify(t.workspace.files.uploaded(dir, uploaded.path));
                  reloadIfUnchanged(generation, dir);
                } catch (err) {
                  notify(err instanceof Error ? err.message : String(err), "error");
                }
              })();
            }}
          />
        </label>
      </div>

      <ul className="file-list">
        {loading && (
          <li>
            <InlineLoading label={t.workspace.files.loading} />
          </li>
        )}
        {!loading && entries.length === 0 && <li className="muted">{t.workspace.files.empty}</li>}
        {entries.map((entry) => {
          const kind = entry.is_directory ? null : workspaceFileKind(entry.path);
          const canConvert = entry.is_directory ? [] : convertTargetsFor(entry.path);
          return (
            <li
              key={entry.path}
              className={[entry.is_directory ? "is-directory" : "", convertPath === entry.path ? "selected" : ""]
                .filter(Boolean)
                .join(" ")}
            >
              <div className="file-main">
                <button
                  type="button"
                  className="file-name"
                  title={entry.name}
                  onClick={() => {
                    if (entry.is_directory) {
                      navigate(entry.path);
                      return;
                    }
                    // Previewable documents and images open the unified preview;
                    // plain text does too (shown as escaped text). Editing is a
                    // separate, explicit control, so nothing binary ever reaches
                    // the textarea.
                    onPreview(entry.path);
                  }}
                >
                  {entry.is_directory ? "📁" : "📄"} {entry.name}
                </button>
                <span className="file-size">{entry.is_directory ? "" : formatSize(entry.size)}</span>
              </div>
              <div className="file-actions">
                {!entry.is_directory && (
                  <>
                    <button type="button" className="link" onClick={() => onPreview(entry.path)}>
                      {t.workspace.files.preview}
                    </button>
                    {kind === "text" && (
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          // Remember the directory this edit belongs to: a slow
                          // read must not open the old file in a new directory.
                          const generation = navGenRef.current;
                          void (async () => {
                            try {
                              const data = await api.readFile(entry.path);
                              if (navGenRef.current !== generation) return;
                              setEditing({ path: data.path, content: data.content });
                            } catch (err) {
                              notify(err instanceof Error ? err.message : String(err), "error");
                            }
                          })();
                        }}
                      >
                        {t.workspace.files.edit}
                      </button>
                    )}
                    {canConvert.length > 0 && (
                      <button
                        type="button"
                        className="link"
                        aria-label={t.workspace.files.convertItem(entry.name)}
                        disabled={converting}
                        onClick={() => {
                          setOutput(null);
                          if (convertPath === entry.path) {
                            setConvertPath(null);
                            return;
                          }
                          setFormat(canConvert[0].value);
                          setConvertPath(entry.path);
                        }}
                      >
                        {t.workspace.files.convert}
                      </button>
                    )}
                    <a className="link" href={api.downloadUrl(entry.path)} download onClick={onDownloadClick}>
                      {t.workspace.files.download}
                    </a>
                  </>
                )}
                <button
                  type="button"
                  className="link danger-text"
                  onClick={() => {
                    const label = entry.is_directory ? t.workspace.files.deleteDir : t.workspace.files.deleteFile;
                    if (!window.confirm(t.workspace.files.confirmDelete(label, entry.path))) return;
                    const dir = path;
                    const generation = navGenRef.current;
                    void (async () => {
                      try {
                        await api.deleteFile(entry.path);
                        if (convertPath === entry.path) {
                          setConvertPath(null);
                          setOutput(null);
                        }
                        reloadIfUnchanged(generation, dir);
                      } catch (err) {
                        notify(err instanceof Error ? err.message : String(err), "error");
                      }
                    })();
                  }}
                >
                  {t.workspace.files.delete}
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      {convertPath && (
        <section className="docs-convert" data-testid="file-convert-panel" aria-live="polite" ref={convertPanelRef}>
          <div className="row">
            <strong className="docs-convert-name" title={convertPath}>
              {t.workspace.convert.title(baseName(convertPath))}
            </strong>
            <label className="field">
              <span>{t.workspace.convert.to}</span>
              <select value={format} onChange={(e) => setFormat(e.target.value)} disabled={converting}>
                {convertTargets.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="primary" onClick={() => void convert()} disabled={converting || !ready}>
              {converting ? t.workspace.convert.converting : t.workspace.convert.run}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setConvertPath(null);
                setOutput(null);
              }}
              disabled={converting}
            >
              {t.workspace.convert.cancel}
            </button>
          </div>
          {convertKind && <p className="muted tiny">{t.workspace.convert.currentKind(kindLabel(convertKind))}</p>}
          {canConfigure && !ready && (
            <p className="muted tiny">
              {readiness?.enabled === false
                ? t.workspace.convert.disabled
                : authoringReady
                  ? t.workspace.convert.authoringReady
                  : t.workspace.convert.notReady}
            </p>
          )}
          {output && (
            <p className="banner" role="status">
              {t.workspace.convert.generated}
              <code>{output.path}</code>
              <button type="button" className="link" onClick={() => onPreview(output.path)}>
                {t.workspace.files.preview}
              </button>
              <a className="link" href={api.downloadUrl(output.path)} download onClick={onDownloadClick}>
                {t.workspace.files.download}
              </a>
            </p>
          )}
        </section>
      )}

      {editing && (
        <div className="editor">
          <div className="row">
            <strong>{editing.path}</strong>
            <span className="spacer" />
            <button
              type="button"
              className="primary"
              onClick={() => {
                const dir = path;
                const generation = navGenRef.current;
                void (async () => {
                  try {
                    await api.writeFile(editing.path, editing.content);
                    notify(t.workspace.files.saved);
                    setEditing(null);
                    reloadIfUnchanged(generation, dir);
                  } catch (err) {
                    notify(err instanceof Error ? err.message : String(err), "error");
                  }
                })();
              }}
            >
              {t.workspace.files.save}
            </button>
            <button type="button" className="ghost" onClick={() => setEditing(null)}>
              {t.workspace.files.close}
            </button>
          </div>
          <textarea
            value={editing.content}
            onChange={(e) => setEditing({ ...editing, content: e.target.value })}
            spellCheck={false}
          />
        </div>
      )}

      {/* Secondary by design: the file list stays the primary surface, and a
          missing toolchain only disables conversion. */}
      <details className="docs-processing" data-testid="docs-processing">
        <summary>
          {t.workspace.docs.title}{" "}
          <span
            className={`docs-badge ${ready ? "ok" : previewReady ? "warn" : "error"}`}
            data-testid="docs-readiness-badge"
          >
            {checking
              ? t.workspace.docs.checking
              : ready
                ? t.workspace.docs.allReady
                : previewReady
                  ? t.workspace.docs.previewOnly
                  : t.workspace.docs.notReady}
          </span>
        </summary>
        <div className="row">
          <span className="muted tiny">{t.workspace.docs.summary}</span>
          <span className="spacer" />
          <button type="button" className="ghost" onClick={() => void check(true)} disabled={checking}>
            {t.workspace.docs.recheck}
          </button>
          {canConfigure && !ready && (
            <button
              type="button"
              className="primary"
              onClick={() => void install()}
              disabled={installing || !readiness?.enabled}
            >
              {installing ? t.workspace.docs.installing : t.workspace.docs.install}
            </button>
          )}
        </div>
        {readiness?.error && (
          <p className="banner warn" role="status">
            {readiness.error}
          </p>
        )}
        {readiness && readiness.enabled && (
          <ul className="docs-checks">
            {capabilityRows.map((row) => (
              <li key={row.label}>
                <span aria-hidden="true">{row.ok ? "✅" : "⬜"}</span> {row.label}
                <details className="docs-detail">
                  <summary>{t.workspace.docs.implementation}</summary>
                  <code>{row.detail}</code>
                </details>
              </li>
            ))}
          </ul>
        )}
        <p className="muted tiny">{t.workspace.docs.note}</p>
      </details>
    </div>
  );
}

function formatSize(size: number | null): string {
  if (size === null || size === undefined) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}
