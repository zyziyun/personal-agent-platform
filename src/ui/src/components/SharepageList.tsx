import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../api";
import type {
  Sharepage,
  SharepageCollaborator,
  SharepagePermission,
  SharepageRecord,
  SharepageVersion,
} from "../types";
import { hasNativeBrowser, openNativeBrowser } from "../deviceBrowser";
import { onDownloadClick } from "../saveFile";
import { InlineLoading } from "./Brand";
import { MessageTime, useDisplayClock } from "./MessageTime";
import { PopupPresence, PopupSurface } from "./PopupMotion";
import { useSharepageCover } from "../sharepageCover";
import { t } from "../i18n";

const PERMISSIONS: SharepagePermission[] = ["private", "read-public", "public", "signed-in", "per-user"];
/** Columns shown for object records; the rest of a record opens below its row. */
const MAX_COLUMNS = 5;
/** How long 打开 waits for the owner link before opening the page's public address instead. */
const OWNER_LINK_WAIT_MS = 2000;

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/** The icon's one character: the title's first, a letter capitalized. */
function glyph(title: string): string {
  const first = Array.from(title.trim())[0] ?? "?";
  return first.toLocaleUpperCase();
}

const records = (page: Sharepage) => page.tables.reduce((n, table) => n + table.records, 0);

/**
 * A sharepage's picture: its cover (the page as a phone shows it), else its title's first character; faded while offline.
 * On the list's tiles (`marks`) it also says how much data it holds and that it is offline.
 */
function Cover({ page, className, marks = false }: { page: Sharepage; className: string; marks?: boolean }) {
  const url = useSharepageCover(page.cover ? page.name : null, page.cover);
  return (
    <span className={`${className}${url ? " has-cover" : ""}${page.offlineAt ? " is-offline" : ""}`} aria-hidden="true">
      {url ? (
        <img src={url} alt="" decoding="async" draggable={false} />
      ) : (
        <span className="sharepage-cover-glyph">{glyph(page.title)}</span>
      )}
      {marks && page.tables.length > 0 && (
        <span className="sharepage-cover-count">{t.sharepages.count(records(page))}</span>
      )}
      {marks && page.offlineAt && <span className="sharepage-cover-offline">{t.sharepages.offlineBadge}</span>}
    </span>
  );
}

function Icon({ d }: { d: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}
const COPY =
  "M9 9.5A1.5 1.5 0 0 1 10.5 8h8A1.5 1.5 0 0 1 20 9.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 9 18.5Z M15 8V5.5A1.5 1.5 0 0 0 13.5 4h-8A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H9";
const SHARE =
  "M12 15V4 M8 7.5 12 4l4 3.5 M7 11H6a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 6 20h12a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 18 11h-1";
const CLOSE = "M6 6l12 12 M18 6 6 18";

/**
 * The account's sharepages as a home screen: one icon each, newest first, whether or
 * not a page keeps data (all of them are sharepages). An icon opens the sharepage's sheet: open it as the
 * owner, copy or share its link, look through its data, invite other people's
 * agents to maintain it, delete it. Changing a page itself is an agent's job.
 */
export function SharepageList({ active, onExpired }: { active: boolean; onExpired: () => void }) {
  const [pages, setPages] = useState<Sharepage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const fail = useCallback(
    (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) onExpired();
      setError(err instanceof Error ? err.message : t.sharepages.loadFailed);
    },
    [onExpired],
  );
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setPages((await api.sharepages()).pages);
      setError(null);
    } catch (err) {
      fail(err);
    } finally {
      setLoading(false);
    }
  }, [fail]);
  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const page = pages?.find((p) => p.name === selected) ?? null;
  const shelf = (list: Sharepage[]) =>
    list.length > 0 && (
      <section className="sharepage-shelf">
        <ul className="sharepage-grid" data-testid="sharepage-list">
          {list.map((p) => (
            <li key={p.name} data-page={p.name}>
              <button
                type="button"
                className="sharepage-tile"
                aria-label={t.sharepages.pageLabel(p.title)}
                onClick={() => setSelected(p.name)}
              >
                <Cover page={p} className="sharepage-cover" marks />
                <span className="sharepage-tile-title">{p.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </section>
    );

  return (
    <section className="library-page sharepages-page" aria-label={t.sharepages.title}>
      <header className="chat-head">
        <div className="chat-title">
          <h2>{t.sharepages.title}</h2>
          <span className="library-sub muted tiny">{t.sharepages.sub}</span>
        </div>
      </header>
      <div className="task-list-scroll">
        {pages && pages.length === 0 && (
          <div className="empty sharepages-empty">
            <span className="sharepage-glyph" aria-hidden="true">
              +
            </span>
            <h3>{t.sharepages.emptyTitle}</h3>
            <p>{t.sharepages.emptyBody}</p>
          </div>
        )}
        {shelf(pages ?? [])}
        {error && (
          <p className="error sharepages-error" role="alert">
            {error}
            {!loading && (
              <>
                {" "}
                <button type="button" className="ghost" onClick={() => void load()}>
                  {t.sharepages.retry}
                </button>
              </>
            )}
          </p>
        )}
        {loading && !pages && (
          <div className="task-list-end">
            <span className="muted tiny">
              <InlineLoading label={t.sharepages.loading} />
            </span>
          </div>
        )}
      </div>
      <PopupPresence>
        {page && (
          <SharepageSheet
            page={page}
            onClose={() => setSelected(null)}
            onChanged={load}
            onRemoved={() => {
              setSelected(null);
              setPages((old) => old?.filter((p) => p.name !== page.name) ?? null);
            }}
            onError={fail}
          />
        )}
      </PopupPresence>
    </section>
  );
}

function SharepageSheet({
  page,
  onClose,
  onChanged,
  onRemoved,
  onError,
}: {
  page: Sharepage;
  onClose: () => void;
  onChanged: () => Promise<void>;
  onRemoved: () => void;
  onError: (err: unknown) => void;
}) {
  const now = useDisplayClock();
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  const [opening, setOpening] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const hasData = page.tables.length > 0;
  const offline = Boolean(page.offlineAt);
  const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  // The sections below refresh without waiting on it; onChanged (the list's load) reports its own failures.
  const refresh = () => void onChanged();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // The owner link is made on the server; a window opened in the tap itself is not blocked while it comes.
  // It is waited for only briefly: when the server is slow or out of reach the page opens at its public
  // address instead, so the button never hangs. A refusal from the server (a page gone) is shown instead.
  const open = async () => {
    const pending = hasNativeBrowser() ? null : window.open("about:blank", "_blank");
    setOpening(true);
    const wait = new AbortController();
    const timer = setTimeout(() => wait.abort(), OWNER_LINK_WAIT_MS);
    let url = page.url;
    try {
      url = (await api.sharepageOpen(page.name, wait.signal)).url;
    } catch (err) {
      if (err instanceof ApiError && err.status < 500) {
        pending?.close();
        onError(err);
        setOpening(false);
        return;
      }
    } finally {
      clearTimeout(timer);
    }
    try {
      if (pending) {
        pending.opener = null;
        pending.location.href = url;
      } else if (!openNativeBrowser(url)) window.open(url, "_blank", "noopener,noreferrer");
    } finally {
      setOpening(false);
    }
  };
  // Offline and back: the list is read again before the buttons change.
  const setOffline = async (value: boolean) => {
    setSwitching(true);
    try {
      await api.sharepageSetOffline(page.name, value);
      await onChanged();
    } catch (err) {
      onError(err);
    } finally {
      setSwitching(false);
    }
  };
  const remove = async () => {
    setDeleting(true);
    try {
      await api.sharepageDelete(page.name);
      onRemoved();
    } catch (err) {
      onError(err);
      setDeleting(false);
    }
  };

  return createPortal(
    <PopupSurface
      className="file-preview-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="file-preview sharepage-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sharepage-sheet-title"
        data-page={page.name}
      >
        <Cover page={page} className="sharepage-sheet-cover" />
        <header className="sharepage-sheet-head">
          <div className="sharepage-sheet-name">
            <h2 id="sharepage-sheet-title">{page.title}</h2>
            <p className="muted tiny">
              {offline && <span className="sharepage-offline-badge">{t.sharepages.offlineBadge}</span>}
              {page.tables.length > 0 && t.sharepages.summaryData(page.tables.length, records(page))}
              <MessageTime at={Math.max(page.updatedAt, ...page.tables.map((x) => x.updatedAt))} now={now} />
              {page.updatedBy && <span className="sharepage-updated-by">{t.sharepages.updatedBy(page.updatedBy)}</span>}
            </p>
          </div>
          <button
            type="button"
            className="ghost sharepage-icon-button"
            aria-label={t.sharepages.close}
            title={t.sharepages.close}
            onClick={onClose}
          >
            <Icon d={CLOSE} />
          </button>
        </header>
        <div className="sharepage-sheet-actions">
          {offline ? (
            <button type="button" className="primary" disabled={switching} onClick={() => void setOffline(false)}>
              {switching ? t.sharepages.bringingOnline : t.sharepages.online}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="primary"
                disabled={opening}
                title={t.sharepages.openHint}
                onClick={() => void open()}
              >
                {opening ? t.sharepages.opening : t.sharepages.open}
              </button>
              <button
                type="button"
                className="ghost sharepage-icon-button"
                aria-label={t.sharepages.copy}
                title={t.sharepages.copy}
                onClick={() => void copyText(page.url).then((ok) => setCopied(ok ? "ok" : "failed"))}
              >
                <Icon d={COPY} />
              </button>
              {canShare && (
                <button
                  type="button"
                  className="ghost sharepage-icon-button"
                  aria-label={t.sharepages.share}
                  title={t.sharepages.share}
                  onClick={() => void navigator.share({ title: page.title, url: page.url }).catch(() => undefined)}
                >
                  <Icon d={SHARE} />
                </button>
              )}
              <span className="sharepage-copied tiny" role="status">
                {copied === "ok" ? t.sharepages.copied : copied === "failed" ? t.sharepages.copyFailed : ""}
              </span>
            </>
          )}
          <span className="sharepage-manage">
            {!offline && (
              <button
                type="button"
                className="ghost"
                disabled={switching}
                title={t.sharepages.offlineHint}
                onClick={() => void setOffline(true)}
              >
                {switching ? t.sharepages.takingOffline : t.sharepages.offline}
              </button>
            )}
            <button
              type="button"
              className="ghost sharepage-danger"
              aria-label={t.sharepages.delete}
              title={t.sharepages.delete}
              aria-expanded={confirming}
              onClick={() => setConfirming(true)}
            >
              {t.sharepages.deleteShort}
            </button>
          </span>
        </div>
        {confirming && (
          <div
            className="sharepage-confirm sharepage-delete-confirm"
            role="alertdialog"
            aria-label={t.sharepages.delete}
          >
            <span className="tiny">
              {t.sharepages.deleteHint(page.title, page.tables.length, records(page))}
              {!offline && <> {t.sharepages.deleteOfflineTip}</>}
            </span>
            <span className="sharepage-confirm-actions">
              <button type="button" className="ghost tiny" disabled={deleting} onClick={() => setConfirming(false)}>
                {t.sharepages.cancel}
              </button>
              <button type="button" className="danger tiny" disabled={deleting} onClick={() => void remove()}>
                {deleting ? t.sharepages.deleting : t.sharepages.confirmDelete}
              </button>
            </span>
          </div>
        )}
        <div className="sharepage-sheet-body">
          {offline && <p className="sharepage-offline-note tiny">{t.sharepages.offlineNote}</p>}
          {hasData && <SharepageData page={page} onChanged={refresh} onError={onError} />}
          <p className="sharepage-tip muted tiny">{t.sharepages.tip}</p>
          <SharepageCollaborators page={page} onChanged={refresh} onError={onError} />
          <SharepageVersions page={page} onChanged={refresh} onError={onError} />
        </div>
      </div>
    </PopupSurface>,
    document.body,
  );
}

/**
 * Other people's agents allowed to maintain the page. A new one comes with its invitation (the API,
 * its token and how to start), shown here once to copy and pass on; a collaborator can be removed any time.
 */
function SharepageCollaborators({
  page,
  onChanged,
  onError,
}: {
  page: Sharepage;
  onChanged: () => void;
  onError: (err: unknown) => void;
}) {
  const now = useDisplayClock();
  const [list, setList] = useState<SharepageCollaborator[] | null>(null);
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [invitation, setInvitation] = useState<string | null>(null);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  /** The collaborator whose remove was tapped once: the second tap removes it. */
  const [armed, setArmed] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setList((await api.sharepageCollaborators(page.name)).collaborators);
    } catch (err) {
      onError(err);
    }
  }, [page.name, onError]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const invite = async () => {
    if (!label.trim()) return;
    setBusy(true);
    try {
      const out = await api.sharepageInvite(page.name, label.trim());
      setInvitation(out.invitation);
      setLabel("");
      void load();
      onChanged();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    if (armed !== id) {
      setArmed(id);
      return;
    }
    setArmed(null);
    try {
      await api.sharepageRevoke(page.name, id);
      setList((old) => old?.filter((c) => c.id !== id) ?? null);
      onChanged();
    } catch (err) {
      onError(err);
    }
  };

  return (
    <section className="sharepage-collab" aria-labelledby="sharepage-collab-title" data-testid="sharepage-collab">
      <h3 id="sharepage-collab-title">{t.sharepages.collabTitle}</h3>
      <p className="muted tiny">{t.sharepages.collabIntro}</p>
      {invitation && (
        <div className="sharepage-invitation" data-testid="sharepage-invitation">
          <p className="tiny">{t.sharepages.invitationHint}</p>
          <textarea
            readOnly
            value={invitation}
            rows={7}
            aria-label={t.sharepages.copyInvitation}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="sharepage-invitation-actions">
            <button
              type="button"
              className="primary"
              onClick={() => void copyText(invitation).then((ok) => setCopied(ok ? "ok" : "failed"))}
            >
              {t.sharepages.copyInvitation}
            </button>
            <span className="sharepage-copied tiny" role="status">
              {copied === "ok" ? t.sharepages.invitationCopied : copied === "failed" ? t.sharepages.copyFailed : ""}
            </span>
            <span className="spacer" />
            <button type="button" className="ghost" onClick={() => setInvitation(null)}>
              {t.sharepages.done}
            </button>
          </div>
        </div>
      )}
      {list && list.length > 0 && (
        <ul className="sharepage-collab-list">
          {list.map((c) => (
            <li key={c.id} data-id={c.id}>
              <span className="sharepage-collab-name">{c.label}</span>
              <span className="muted tiny">
                {c.lastUsedAt ? (
                  <>
                    {t.sharepages.lastUsed} <MessageTime at={c.lastUsedAt} now={now} />
                  </>
                ) : (
                  t.sharepages.neverUsed
                )}
              </span>
              <button
                type="button"
                className={`tiny sharepage-row-delete ${armed === c.id ? "danger" : "ghost"}`}
                aria-label={t.sharepages.revoke(c.label)}
                title={t.sharepages.revoke(c.label)}
                onClick={() => void revoke(c.id)}
              >
                {armed === c.id ? t.sharepages.confirmRevoke : <Icon d={CLOSE} />}
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="sharepage-collab-new"
        onSubmit={(event) => {
          event.preventDefault();
          void invite();
        }}
      >
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={t.sharepages.collabPlaceholder}
          aria-label={t.sharepages.collabLabel}
          maxLength={80}
        />
        <button type="submit" className="ghost" disabled={busy || !label.trim()}>
          {busy ? t.sharepages.inviting : t.sharepages.invite}
        </button>
      </form>
    </section>
  );
}

/**
 * The versions publishes replaced, to make one the live page again (its files only; the data stays).
 * Folded until asked for, and only then read; restoring takes two taps.
 */
function SharepageVersions({
  page,
  onChanged,
  onError,
}: {
  page: Sharepage;
  onChanged: () => void;
  onError: (err: unknown) => void;
}) {
  const now = useDisplayClock();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<SharepageVersion[] | null>(null);
  /** The version whose restore was tapped once: the second tap restores it. */
  const [armed, setArmed] = useState<number | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [done, setDone] = useState(false);
  const load = useCallback(async () => {
    try {
      setList((await api.sharepageVersions(page.name)).versions);
    } catch (err) {
      onError(err);
    }
  }, [page.name, onError]);
  useEffect(() => {
    if (open) void load();
  }, [open, load, page.updatedAt]);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(false), 2000);
    return () => clearTimeout(timer);
  }, [done]);

  const restore = async (at: number) => {
    if (armed !== at) {
      setArmed(at);
      return;
    }
    setArmed(null);
    setBusy(at);
    try {
      await api.sharepageRestore(page.name, at);
      onChanged();
      setDone(true);
      void load();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="sharepage-versions" data-testid="sharepage-versions">
      <h3>
        <button
          type="button"
          className="sharepage-versions-toggle"
          aria-expanded={open}
          aria-controls="sharepage-versions-list"
          onClick={() => setOpen((o) => !o)}
        >
          <span>{t.sharepages.versionsTitle}</span>
          <span className="sharepage-versions-chevron" aria-hidden="true" />
        </button>
      </h3>
      <div id="sharepage-versions-list" className="sharepage-versions-panel" hidden={!open}>
        {open && (
          <>
            <p className="muted tiny">{t.sharepages.versionsIntro}</p>
            {list === null && (
              <span className="muted tiny">
                <InlineLoading label={t.sharepages.loading} />
              </span>
            )}
            {list && list.length === 0 && <p className="muted tiny">{t.sharepages.versionsEmpty}</p>}
            {list && list.length > 0 && (
              <ul className="sharepage-versions-list">
                {list.map((v) => (
                  <li key={v.at} data-at={v.at}>
                    <span className="sharepage-version-info">
                      <span className="sharepage-version-time">
                        <MessageTime at={v.at} now={now} />
                      </span>
                      <span className="muted tiny">
                        {v.restoredFrom ? (
                          <>
                            {t.sharepages.versionRestoredFrom} <MessageTime at={v.restoredFrom} now={now} />
                          </>
                        ) : v.updatedBy ? (
                          t.sharepages.versionBy(v.updatedBy)
                        ) : (
                          t.sharepages.versionByYou
                        )}
                      </span>
                      <span className="muted tiny">{t.sharepages.versionSize(v.files, v.bytes)}</span>
                    </span>
                    <button
                      type="button"
                      className={`tiny sharepage-version-restore ${armed === v.at ? "danger" : "ghost"}`}
                      disabled={busy !== null}
                      aria-label={armed === v.at ? t.sharepages.confirmRestore : t.sharepages.restoreVersion}
                      title={t.sharepages.restoreVersion}
                      onClick={() => void restore(v.at)}
                    >
                      {busy === v.at
                        ? t.sharepages.restoring
                        : armed === v.at
                          ? t.sharepages.confirmRestore
                          : t.sharepages.restoreVersion}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <span className="sharepage-copied tiny" role="status">
              {done ? t.sharepages.restored : ""}
            </span>
          </>
        )}
      </div>
    </section>
  );
}

/** A cell's text: strings as written, anything else as compact JSON. */
function cell(value: unknown): string {
  if (value === undefined || value === null) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function SharepageData({
  page,
  onChanged,
  onError,
}: {
  page: Sharepage;
  onChanged: () => void;
  onError: (err: unknown) => void;
}) {
  const now = useDisplayClock();
  const [selected, setSelected] = useState(page.tables[0]?.name ?? "");
  const table = page.tables.find((x) => x.name === selected) ?? page.tables[0];
  const [rows, setRows] = useState<SharepageRecord[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [dropping, setDropping] = useState<"ask" | "busy" | null>(null);
  /** The record whose delete was tapped once: the second tap deletes it. */
  const [armed, setArmed] = useState<string | null>(null);
  /** The record shown whole below its row (cells hold one line each). */
  const [opened, setOpened] = useState<string | null>(null);

  const fetchRows = useCallback(
    async (after: string | null) => {
      if (!table) return;
      setLoading(true);
      try {
        const out = await api.sharepageRecords(page.name, table.name, after);
        setRows((old) => (after ? [...old, ...out.records] : out.records));
        setNext(out.nextCursor);
      } catch (err) {
        onError(err);
      } finally {
        setLoading(false);
      }
    },
    [page.name, table?.name, onError],
  );
  useEffect(() => {
    setRows([]);
    setNext(null);
    setDropping(null);
    setArmed(null);
    setOpened(null);
    void fetchRows(null);
  }, [fetchRows, table?.updatedAt]);

  // Object records become columns (their first keys); anything else is one column.
  const columns = useMemo(() => {
    const keys: string[] = [];
    for (const r of rows)
      if (isObject(r.value)) for (const k of Object.keys(r.value)) if (!keys.includes(k)) keys.push(k);
    return keys.slice(0, MAX_COLUMNS);
  }, [rows]);
  // Records written by signed-in visitors say who.
  const authored = rows.some((r) => r.by);

  if (!table) return null;
  const permission = async (value: SharepagePermission) => {
    if (value === table.permission) return;
    try {
      await api.sharepagePermission(page.name, table.name, value);
      onChanged();
    } catch (err) {
      onError(err);
    }
  };
  const drop = async () => {
    setDropping("busy");
    try {
      await api.sharepageDropTable(page.name, table.name);
      onChanged();
    } catch (err) {
      onError(err);
      setDropping(null);
    }
  };
  const removeRow = async (key: string) => {
    if (armed !== key) {
      setArmed(key);
      return;
    }
    setArmed(null);
    try {
      await api.sharepageDeleteRecord(page.name, table.name, key);
      setRows((old) => old.filter((r) => r.key !== key));
      onChanged();
    } catch (err) {
      onError(err);
    }
  };

  return (
    <div className="sharepage-data" data-testid="sharepage-data">
      {page.tables.length > 1 && (
        <div
          className="sharepage-tabs"
          role="tablist"
          aria-label={t.sharepages.summaryData(page.tables.length, records(page))}
        >
          {page.tables.map((x) => (
            <button
              key={x.name}
              type="button"
              role="tab"
              aria-selected={x.name === table.name}
              className="sharepage-tab"
              onClick={() => setSelected(x.name)}
            >
              {x.name}
              <span>{x.records}</span>
            </button>
          ))}
        </div>
      )}
      <div className="sharepage-table-tools">
        <div className="sharepage-segments" role="radiogroup" aria-label={t.sharepages.permission}>
          {PERMISSIONS.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={p === table.permission}
              className={`sharepage-segment ${p}`}
              title={t.sharepages.permissionHints[p]}
              onClick={() => void permission(p)}
            >
              {t.sharepages.permissions[p]}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <a
          className="tiny share-card-open sharepage-export"
          href={api.sharepageExportUrl(page.name, table.name)}
          download={`${page.name}-${table.name}.json`}
          onClick={onDownloadClick}
        >
          {t.sharepages.exportJson}
        </a>
        {dropping === null && (
          <button type="button" className="ghost tiny" onClick={() => setDropping("ask")}>
            {t.sharepages.dropTable}
          </button>
        )}
      </div>
      <p className="sharepage-permission-hint muted tiny">{t.sharepages.permissionHints[table.permission]}</p>
      {dropping !== null && (
        <div className="sharepage-confirm" role="alertdialog" aria-label={t.sharepages.dropHint(table.name)}>
          <span className="tiny">{t.sharepages.dropHint(table.name)}</span>
          <span className="sharepage-confirm-actions">
            <button
              type="button"
              className="ghost tiny"
              disabled={dropping === "busy"}
              onClick={() => setDropping(null)}
            >
              {t.sharepages.cancel}
            </button>
            <button type="button" className="danger tiny" disabled={dropping === "busy"} onClick={() => void drop()}>
              {t.sharepages.confirmDrop}
            </button>
          </span>
        </div>
      )}
      {rows.length === 0 && !loading && <p className="sharepage-no-rows muted tiny">{t.sharepages.noRecords}</p>}
      {rows.length > 0 && (
        <div className="sharepage-table-wrap">
          <table className="sharepage-table">
            <thead>
              <tr>
                <th scope="col">{t.sharepages.timeColumn}</th>
                {authored && <th scope="col">{t.sharepages.byColumn}</th>}
                {columns.length ? (
                  columns.map((c) => (
                    <th key={c} scope="col">
                      {c}
                    </th>
                  ))
                ) : (
                  <th scope="col">{t.sharepages.valueColumn}</th>
                )}
                <th scope="col" aria-label={t.sharepages.confirmDeleteRecord} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.key}>
                  {/* A tap anywhere on the row shows the whole record; its time is the button that says so. */}
                  <tr
                    data-key={r.key}
                    className={opened === r.key ? "is-open" : undefined}
                    onClick={() => setOpened((o) => (o === r.key ? null : r.key))}
                  >
                    <td className="sharepage-time">
                      <button
                        type="button"
                        className="sharepage-row-toggle"
                        aria-expanded={opened === r.key}
                        aria-label={t.sharepages.expandRecord(r.key)}
                      >
                        <MessageTime at={r.updatedAt} now={now} />
                      </button>
                    </td>
                    {authored && (
                      <td>
                        <span className="sharepage-cell">{r.by?.name ?? ""}</span>
                      </td>
                    )}
                    {columns.length ? (
                      columns.map((c) => (
                        <td key={c}>
                          <span className="sharepage-cell">{isObject(r.value) ? cell(r.value[c]) : ""}</span>
                        </td>
                      ))
                    ) : (
                      <td>
                        <span className="sharepage-cell">{cell(r.value)}</span>
                      </td>
                    )}
                    <td className="sharepage-row-action">
                      <button
                        type="button"
                        className={`tiny sharepage-row-delete ${armed === r.key ? "danger" : "ghost"}`}
                        aria-label={t.sharepages.deleteRecord(r.key)}
                        title={t.sharepages.deleteRecord(r.key)}
                        onClick={(event) => {
                          event.stopPropagation();
                          void removeRow(r.key);
                        }}
                      >
                        {armed === r.key ? t.sharepages.confirmDeleteRecord : <Icon d={CLOSE} />}
                      </button>
                    </td>
                  </tr>
                  {opened === r.key && (
                    <tr className="sharepage-record-row" data-testid="sharepage-record">
                      <td colSpan={(authored ? 3 : 2) + Math.max(columns.length, 1)}>
                        <div className="sharepage-record-full">
                          <span className="muted tiny">
                            {t.sharepages.recordKey} {r.key}
                          </span>
                          <pre>{typeof r.value === "string" ? r.value : JSON.stringify(r.value, null, 2)}</pre>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loading ? (
        <span className="muted tiny">
          <InlineLoading label={t.sharepages.loading} />
        </span>
      ) : (
        next && (
          <button type="button" className="ghost tiny sharepage-more" onClick={() => void fetchRows(next)}>
            {t.sharepages.more}
          </button>
        )
      )}
    </div>
  );
}
