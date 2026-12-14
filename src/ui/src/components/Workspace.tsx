import { PopupPresence, PopupSurface } from "./PopupMotion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import type { StatusResponse } from "../types";
import { FilePreview } from "./FilePreview";
import { TerminalSessions } from "./TerminalSessions";
import { PhoneScreen } from "./PhoneScreen";
import { MacPhoneLinks } from "./MacPhoneLinks";
import { BrowserViewerController } from "../browserViewer";
import { BrowserStatusBar, fetchBrowserStatus, STATUS_POLL_MS } from "./BrowserStatusBar";
import { needsRestore } from "../browserStatusView";
import { DESKTOP_PATH } from "./TaskConsole";
import { MacBrowser } from "./MacBrowser";
import { MacTerminal } from "./MacTerminal";
import { DesktopFrame } from "./DesktopFrame";
import { BrowserTabs } from "./BrowserTabs";
import { AppIcon } from "./AppIcon";
import { browserApi, UI_KEEP_ALIVE_NOTE, type BrowserLifecycleStateView } from "../api";
import { locale, t } from "../i18n";
import { attention } from "../attention";
import { ApiTab } from "./WorkspaceApi";
import { FilesTab } from "./WorkspaceFiles";
interface Props {
  canConfigure?: boolean;
  open: boolean;
  status: StatusResponse | null;
  initialPath?: string;
  onClose: () => void;
  onNotify: (message: string, level?: "info" | "error") => void;
  /** Bumped by the app after it creates a sandbox browser tab, to reveal it. */
  browserNonce?: number;
}

type TabId =
  "browser" | "macBrowser" | "macTerminal" | "terminal" | "files" | "editor" | "notebook" | "preview" | "phone" | "api";

const TABS: Array<{ id: TabId; label: string; path?: string; kind: "frame" | "native" }> = [
  // The browser is shown on the sandbox desktop (noVNC): its own keyboard, gestures and windows.
  { id: "browser", label: t.workspace.apps.browser, path: DESKTOP_PATH, kind: "frame" },
  // The AI's own Chrome on a Mac the account linked (bin/user-browser.mjs): its pages live, and the person's own.
  { id: "macBrowser", label: t.workspace.apps.macBrowser, kind: "native" },
  // The terminal on that Mac (bin/mac-shell.mjs): whether the agent may use it, and the switch inside the Mac app.
  { id: "macTerminal", label: t.workspace.apps.macTerminal, kind: "native" },
  { id: "terminal", label: t.workspace.apps.terminal, path: "/terminal", kind: "native" },
  { id: "files", label: t.workspace.apps.files, kind: "native" },
  { id: "editor", label: t.workspace.apps.editor, path: "/code-server/", kind: "frame" },
  { id: "notebook", label: t.workspace.apps.notebook, path: "/jupyter/lab", kind: "frame" },
  { id: "preview", label: t.workspace.apps.preview, kind: "native" },
  // The account's own Android phone (the host's USB for the owner, or a Mac it linked), and where a Mac is linked.
  { id: "phone", label: t.workspace.apps.phone, kind: "native" },
  { id: "api", label: t.workspace.apps.api, kind: "native" },
];

export function Workspace({ open, status, initialPath, onClose, onNotify, browserNonce, canConfigure = true }: Props) {
  const [terminalId, setTerminalId] = useState<string | null>(null);
  /** The account has a phone to show (the host's for the owner, or a linked Mac's). */
  const [phoneAvailable, setPhoneAvailable] = useState(false);
  /** The Phone app shows its Macs instead of the screen. */
  const [managingPhones, setManagingPhones] = useState(false);
  const [tab, setTab] = useState<TabId>("browser");
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [sessionReady, setSessionReady] = useState(false);
  const [originHint, setOriginHint] = useState("");
  const [frameError, setFrameError] = useState<string | null>(null);
  /** Monotonic navigation id: a late async result must never override a newer choice. */
  const navGenRef = useRef(0);
  const userNavigatedRef = useRef(false);
  const [fullscreen, setFullscreen] = useState(false);
  /** The app window is closed or minimized to the Dock: only the desktop shows. */
  const [minimized, setMinimized] = useState(false);
  const clock = useClock();
  const [previewPath, setPreviewPath] = useState("/");
  const [previewSrc, setPreviewSrc] = useState<string | null>(null);
  /** Workspace file shown in the unified preview dialog (null = closed). */
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [frameStatus, setFrameStatus] = useState<"idle" | "loading" | "loaded" | "timeout">("idle");
  const origin = status?.workspaceOrigin ?? originHint;
  /** True while this window holds a viewer lease on the sandbox browser. */
  const [watching, setWatching] = useState(false);
  /** Read-only lifecycle status; polling it never wakes or extends the browser. */
  const [browserStatus, setBrowserStatus] = useState<BrowserLifecycleStateView | null>(null);
  /**
   * The keep-awake switch is *derived* from the server status by its fixed note,
   * never remembered only here: a reload, a second window or a re-login rebuilds
   * the exact same pin, so the toggle can always release a pin it once created.
   */
  const keepAlivePin = useMemo(
    () => browserStatus?.pins?.find((pin) => pin.note === UI_KEEP_ALIVE_NOTE) ?? null,
    [browserStatus],
  );
  /**
   * A released browser has no live page to show, so the panel suspends its frame
   * until a restore confirms an awake browser. The generation makes a slow restore
   * unable to remount a frame after the user already switched away.
   */
  const [suspended, setSuspended] = useState(false);
  const [restoringBrowser, setRestoringBrowser] = useState(false);
  const browserStatusRef = useRef<BrowserLifecycleStateView | null>(null);
  /**
   * Document visibility. A backgrounded console must not keep the browser alive
   * nor keep its iframe/WebSocket stream mounted, so both the lease and the frame
   * follow this flag.
   */
  const [docVisible, setDocVisible] = useState(() =>
    typeof document === "undefined" ? true : document.visibilityState === "visible",
  );

  /**
   * Every frame navigation redeems its own short-lived one-time ticket. Tickets
   * are cheap and single-use, so no shared "bootstrapping" state can leave a tab
   * selected while the frame still shows the previous page, and a stale cookie
   * can never wedge the panel.
   */
  const navigateTo = useCallback(
    async (id: TabId, explicitPath?: string): Promise<void> => {
      const def = TABS.find((t) => t.id === id);
      userNavigatedRef.current = true;
      setTab(id);
      setMinimized(false);
      setFrameError(null);
      // Bump the generation for every navigation, including native tabs: a frame
      // result that is still in flight must not land after the user left the frame.
      const generation = ++navGenRef.current;
      if (!def || def.kind !== "frame" || (!def.path && !explicitPath)) return;
      const path = explicitPath ?? def.path!;
      setFrameStatus("loading");
      try {
        const ticket = await api.ticket(path);
        if (generation !== navGenRef.current) return; // superseded by a newer tap
        setOriginHint(ticket.origin);
        setFrameSrc(ticket.url);
        setFrameKey((k) => k + 1);
      } catch (err) {
        if (generation !== navGenRef.current) return;
        setFrameStatus("timeout");
        setFrameError(err instanceof Error ? err.message : String(err));
        onNotify(t.workspace.sessionFailed(err instanceof Error ? err.message : String(err)), "error");
      }
    },
    [onNotify],
  );

  /** Open a path (or a port) in the preview tab with the same generation guard. */
  const openPreview = useCallback(
    async (input: string): Promise<void> => {
      const path = normalizePreviewTarget(input);
      userNavigatedRef.current = true;
      setTab("preview");
      setFrameError(null);
      const generation = ++navGenRef.current;
      try {
        const ticket = await api.ticket(path);
        if (generation !== navGenRef.current) return;
        setOriginHint(ticket.origin);
        setPreviewSrc(ticket.url);
      } catch (err) {
        if (generation !== navGenRef.current) return;
        setFrameError(err instanceof Error ? err.message : String(err));
        onNotify(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [onNotify],
  );

  /** Verify the companion cookie really works (used for the renewal timer only). */
  const verifyCompanionSession = useCallback(async (base: string): Promise<boolean> => {
    try {
      const res = await fetch(`${base}/api/workspace/session`, { credentials: "include" });
      if (!res.ok) return false;
      const body = (await res.json()) as { authenticated?: boolean };
      return body.authenticated === true;
    } catch {
      return false;
    }
  }, []);

  /** Renew the companion cookie from the control plane (dedicated CORS-enabled endpoint). */
  const renewCompanionSession = useCallback(async (base: string): Promise<void> => {
    try {
      await fetch(`${base}/api/workspace/refresh`, { method: "POST", credentials: "include" });
    } catch {
      /* a failed renew simply means the next navigation bootstraps again */
    }
  }, []);

  const openedRef = useRef(false);

  /**
   * A link the agent rendered was opened as a sandbox browser tab. If the
   * workspace is already showing, reload the browser view (a fresh one-time
   * ticket) so the newly created tab becomes visible; if it is closed, the open
   * effect below already lands on the browser tab, so this must not double-load.
   * Declared before the open effect so `openedRef` is still false on that first
   * render.
   */
  const lastBrowserNonceRef = useRef(browserNonce ?? 0);
  useEffect(() => {
    if (browserNonce === undefined || browserNonce === lastBrowserNonceRef.current) return;
    lastBrowserNonceRef.current = browserNonce;
    if (!open || !openedRef.current) return;
    void navigateTo("browser");
  }, [browserNonce, navigateTo, open]);

  useEffect(() => {
    if (!open) {
      openedRef.current = false;
      userNavigatedRef.current = false;
      navGenRef.current += 1; // invalidate anything still in flight
      setFrameSrc(null);
      setPreviewSrc(null);
      return;
    }
    if (openedRef.current) return;
    openedRef.current = true;

    // Choose the initial tab synchronously so anything the user taps next wins.
    if (initialPath && initialPath.startsWith("/")) {
      setPreviewPath(initialPath);
      void openPreview(initialPath);
    } else {
      void navigateTo("browser");
    }

    // Background session check: it may set the renewal flag but must never move tabs.
    if (origin) {
      void (async () => {
        const valid = await verifyCompanionSession(origin);
        if (!userNavigatedRef.current) setSessionReady(valid);
        else setSessionReady((prev) => prev || valid);
      })();
    }
  }, [initialPath, navigateTo, open, openPreview, origin, verifyCompanionSession]);

  // Renew the companion session periodically and when the tab comes back.
  useEffect(() => {
    if (!open || !origin || !sessionReady) return;
    const timer = window.setInterval(() => void renewCompanionSession(origin), 10 * 60_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") void renewCompanionSession(origin);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [open, origin, renewCompanionSession, sessionReady]);

  // Whether the account has a phone; asked each time the workspace opens, and after a Mac is linked or removed.
  const refreshPhone = useCallback(() => {
    api.phone().then(
      (res) => setPhoneAvailable(res.available),
      () => undefined,
    );
  }, []);
  useEffect(() => {
    if (open) refreshPhone();
  }, [open, refreshPhone]);

  // The load event is authoritative; the timer only covers a frame that never fires it.
  useEffect(() => {
    if (!frameSrc || !docVisible || (tab === "browser" && (suspended || restoringBrowser))) return;
    setFrameStatus("loading");
    const timer = window.setTimeout(
      () =>
        setFrameStatus((prev) => {
          if (prev !== "loading") return prev;
          // Force a fresh one-time ticket on the next attempt.
          setSessionReady(false);
          return "timeout";
        }),
      12000,
    );
    return () => window.clearTimeout(timer);
  }, [frameSrc, frameKey, tab, suspended, restoringBrowser, docVisible]);

  const openExternal = useCallback(
    async (path: string) => {
      try {
        const ticket = await api.ticket(path);
        window.open(ticket.url, "_blank", "noopener,noreferrer");
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [onNotify],
  );

  /**
   * Viewer lease for the sandbox browser.
   *
   * The lease is claimed only while the browser/desktop panel is the visible tab
   * AND the document is visible, and it is released the moment the panel hides,
   * the workspace closes or the window is backgrounded - so nobody has to wait for
   * the server TTL to get their memory back. The controller is per-window, so two
   * open consoles never share an incarnation.
   */
  const viewerRef = useRef<BrowserViewerController | null>(null);
  if (viewerRef.current === null) {
    viewerRef.current = new BrowserViewerController({
      transport: {
        heartbeat: async (id, generation) => {
          try {
            const res = await browserApi.heartbeat(id, generation);
            browserStatusRef.current = res.status;
            setBrowserStatus(res.status);
            return { kind: "ok", generation: res.generation };
          } catch (err) {
            const code = err instanceof ApiError ? err.code : "";
            if (code === "stale_viewer") return { kind: "stale" };
            return { kind: "error", message: err instanceof Error ? err.message : String(err) };
          }
        },
        release: async (id, generation) => {
          try {
            await browserApi.releaseViewer(id, generation);
          } catch {
            // The server expires the lease by TTL; a failed release is not fatal.
          }
        },
      },
      onError: (message) => onNotify(message, "error"),
      // A lost or regained lease (a failed heartbeat, the retry that follows) shows up at once.
      onHeldChange: setWatching,
    });
  }
  const viewer = viewerRef.current;

  /**
   * Someone is at the console. The desktop's socket holds the browser for as long
   * as it is open, so a panel nobody touches is put away like a hidden one.
   */
  const [present, setPresent] = useState(() => attention().attended);
  useEffect(() => attention().subscribe(setPresent), []);
  // Watching a task work in the browser is use even without touching anything; the task holds it anyway.
  const attended = present || (browserStatus?.leases.turns ?? 0) > 0;
  /** The browser/desktop panels are the only ones that need a live Chromium. */
  const holdsBrowser = open && tab === "browser" && !minimized && attended;
  // The overview of every open page belongs to the browser window on screen.
  const [tabsOpen, setTabsOpen] = useState(false);
  useEffect(() => {
    if (!holdsBrowser) setTabsOpen(false);
  }, [holdsBrowser]);

  /**
   * The frame's ticket was spent by its first load, so a frame unmounted while
   * hidden (a backgrounded window, a released browser) must come back on a fresh
   * one, never replay the spent link into "链接已失效".
   */
  const frameShown =
    open &&
    !minimized &&
    docVisible &&
    (tab !== "browser" || attended) &&
    !(holdsBrowser && (suspended || restoringBrowser));
  const frameShownRef = useRef(frameShown);
  useEffect(() => {
    const wasShown = frameShownRef.current;
    frameShownRef.current = frameShown;
    if (wasShown || !frameShown || !frameSrc || TABS.find((t) => t.id === tab)?.kind !== "frame") return;
    setFrameSrc(null);
    void navigateTo(tab);
  }, [frameShown, frameSrc, navigateTo, tab]);

  // Follow document visibility so a hidden console unmounts its frame and stream.
  useEffect(() => {
    const onVisibility = () => setDocVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    onVisibility();
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Poll the read-only status while the workspace is open. This never renews the
  // lease, which is what lets the countdown actually run down in the UI.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await fetchBrowserStatus();
        if (!cancelled) setBrowserStatus(next);
      } catch {
        /* a failed poll leaves the previous status; it must not force a wake */
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open]);

  // Hold the lease exactly while a browser panel is genuinely on screen.
  useEffect(() => {
    if (!holdsBrowser || document.visibilityState !== "visible") {
      void viewer.release();
      setWatching(false);
      return;
    }
    let cancelled = false;
    const join = async () => {
      const generation = await viewer.claim();
      if (cancelled || !generation || !viewer.isCurrent(generation)) return;
      setWatching(true);
      if (!needsRestore(browserStatusRef.current)) {
        setSuspended(false);
        return;
      }
      setSuspended(true);
      setRestoringBrowser(true);
      try {
        const res = await browserApi.wake();
        if (cancelled || !viewer.isCurrent(generation)) return;
        browserStatusRef.current = res.status;
        setBrowserStatus(res.status);
        setSuspended(false);
      } catch (err) {
        // Read the failed transition immediately, instead of leaving the old
        // asleep message visible until the next 15-second status poll.
        try {
          const status = await fetchBrowserStatus();
          if (!cancelled && viewer.isCurrent(generation)) {
            browserStatusRef.current = status;
            setBrowserStatus(status);
          }
        } catch {
          /* retain the last known state if status is unavailable */
        }
        if (!cancelled && viewer.isCurrent(generation))
          onNotify(err instanceof Error ? err.message : String(err), "error");
      } finally {
        if (!cancelled && viewer.isCurrent(generation)) setRestoringBrowser(false);
      }
    };
    void join();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void join();
      else {
        void viewer.release();
        setWatching(false);
        setRestoringBrowser(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      void viewer.release();
      setWatching(false);
      setRestoringBrowser(false);
    };
  }, [holdsBrowser, viewer, onNotify]);

  // Release the lease when the whole page goes away (close/navigate/logout).
  useEffect(() => {
    // Best-effort: the request may be dropped during teardown, in which case the
    // server TTL expires the lease on its own.
    const bye = () => void viewer.release();
    window.addEventListener("pagehide", bye);
    return () => {
      window.removeEventListener("pagehide", bye);
      viewer.dispose();
    };
  }, [viewer]);

  // Suspend the frame while the browser is released, so the panel never shows a
  // dead iframe as if it worked. The proxy rebuilds the browser on the next
  // browser-bound request; this only reflects the state honestly.
  useEffect(() => {
    if (!holdsBrowser) return;
    setSuspended(needsRestore(browserStatus));
  }, [holdsBrowser, browserStatus]);

  const wakeBrowser = useCallback(async () => {
    try {
      const res = await browserApi.wake();
      setBrowserStatus(res.status);
    } catch (err) {
      try {
        setBrowserStatus(await fetchBrowserStatus());
      } catch {
        /* keep the previous status */
      }
      throw err;
    }
  }, []);

  const togglePin = useCallback(() => {
    void (async () => {
      try {
        // Idempotent on the server, and the response carries the authoritative
        // status, so a double click in two windows cannot stack two pins.
        const res = keepAlivePin ? await browserApi.unpinUi() : await browserApi.pinUi();
        setBrowserStatus(res.status);
        onNotify(keepAlivePin ? t.workspace.pin.unpinned : t.workspace.pin.pinned);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), "error");
      }
    })();
  }, [keepAlivePin, onNotify]);

  const currentDef = TABS.find((t) => t.id === tab);
  const apps = TABS.filter((t) => canConfigure || t.id !== "api");
  const externalPath =
    tab === "terminal"
      ? terminalId
        ? `/terminal?session_id=${encodeURIComponent(terminalId)}`
        : undefined
      : currentDef?.path;

  return (
    <PopupPresence>
      {open && (
        <PopupSurface as="section" className={`workspace desktop ${fullscreen ? "fullscreen" : ""}`}>
          <header className="ws-head menubar">
            <span className="menubar-app">{minimized ? t.workspace.menubar.desktop : currentDef?.label}</span>
            {!minimized && externalPath && (
              <button type="button" className="menubar-item" onClick={() => void openExternal(externalPath)}>
                {t.workspace.menubar.newTab}
              </button>
            )}
            {holdsBrowser && (
              <button
                type="button"
                className="menubar-item"
                aria-expanded={tabsOpen}
                onClick={() => setTabsOpen((v) => !v)}
              >
                {t.workspace.menubar.tabs}
              </button>
            )}
            <span className="menubar-spacer" />
            <time className="menubar-clock" dateTime={clock.iso}>
              {clock.label}
            </time>
            <button
              type="button"
              className="menubar-item"
              onClick={onClose}
              aria-label={t.workspace.menubar.close}
              title={t.workspace.menubar.close}
            >
              ✕
            </button>
          </header>

          <div className="desktop-area">
            {minimized ? (
              <div className="desktop-icons">
                {apps.map((t) => (
                  <button key={t.id} type="button" className="desktop-icon" onClick={() => void navigateTo(t.id)}>
                    <AppIcon app={t.id} size={52} />
                    <span>{t.label}</span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="window" role="tabpanel" aria-label={currentDef?.label}>
                <div className="window-titlebar">
                  <div className="traffic-lights">
                    <button
                      type="button"
                      className="light close"
                      aria-label={t.workspace.window.close}
                      title={t.workspace.window.close}
                      onClick={() => {
                        setMinimized(true);
                        setFullscreen(false);
                      }}
                    />
                    <button
                      type="button"
                      className="light minimize"
                      aria-label={t.workspace.window.minimize}
                      title={t.workspace.window.minimize}
                      onClick={() => {
                        setMinimized(true);
                        setFullscreen(false);
                      }}
                    />
                    <button
                      type="button"
                      className="light zoom"
                      aria-label={fullscreen ? t.workspace.window.exitFullscreen : t.workspace.window.fullscreen}
                      title={fullscreen ? t.workspace.window.exitFullscreen : t.workspace.window.fullscreen}
                      onClick={() => setFullscreen((v) => !v)}
                    />
                  </div>
                  <span className="window-title">{currentDef?.label}</span>
                </div>
                <div className="ws-body">
                  {tab === "macTerminal" && (
                    <MacTerminal
                      active={docVisible}
                      onLinkMac={() => {
                        setManagingPhones(true);
                        void navigateTo("phone");
                      }}
                    />
                  )}
                  {tab === "macBrowser" && (
                    <MacBrowser
                      active={docVisible}
                      onNotify={onNotify}
                      onLinkMac={() => {
                        setManagingPhones(true);
                        void navigateTo("phone");
                      }}
                    />
                  )}
                  {tab === "terminal" && (
                    <TerminalSessions
                      active={docVisible}
                      selectedId={terminalId}
                      onSelect={setTerminalId}
                      onNotify={onNotify}
                    />
                  )}
                  {holdsBrowser && (
                    <BrowserStatusBar
                      status={browserStatus}
                      watching={watching}
                      onWake={wakeBrowser}
                      onNotify={onNotify}
                      pinned={keepAlivePin}
                      onPinToggle={togglePin}
                    />
                  )}
                  <PopupPresence>
                    {holdsBrowser && tabsOpen && <BrowserTabs onClose={() => setTabsOpen(false)} onNotify={onNotify} />}
                  </PopupPresence>
                  {tab === "files" && (
                    <FilesTab canConfigure={canConfigure} notify={onNotify} onPreview={setFilePreview} />
                  )}
                  {tab === "preview" && (
                    <div className="preview">
                      <div className="row">
                        <input
                          value={previewPath}
                          onChange={(e) => setPreviewPath(e.target.value)}
                          placeholder={t.workspace.preview.placeholder}
                        />
                        <button type="button" className="primary" onClick={() => void openPreview(previewPath)}>
                          {t.workspace.preview.open}
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => void openExternal(normalizePreviewTarget(previewPath))}
                        >
                          {t.workspace.preview.newTab}
                        </button>
                      </div>
                      <p className="muted tiny">
                        {t.workspace.preview.proxyBefore}
                        <code>/proxy/3000/</code>
                        {t.workspace.preview.proxyAfter}
                      </p>
                      {previewSrc ? (
                        <iframe
                          key={previewSrc}
                          src={previewSrc}
                          title={t.workspace.preview.frameTitle}
                          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
                          onLoad={() => setSessionReady(true)}
                        />
                      ) : (
                        <p className="muted">{t.workspace.preview.empty}</p>
                      )}
                    </div>
                  )}
                  {canConfigure && tab === "api" && <ApiTab notify={onNotify} />}
                  {tab === "phone" &&
                    (phoneAvailable && !managingPhones ? (
                      <div className="phone-app">
                        <div className="phone-link-bar">
                          <button type="button" className="ghost tiny" onClick={() => setManagingPhones(true)}>
                            {t.phone.link.manage}
                          </button>
                        </div>
                        <div className="phone-app-screen">
                          <PhoneScreen active={docVisible} onNotify={onNotify} />
                        </div>
                      </div>
                    ) : (
                      <div className="phone-link-panel">
                        {phoneAvailable && (
                          <div>
                            <button type="button" className="ghost tiny" onClick={() => setManagingPhones(false)}>
                              {t.phone.link.back}
                            </button>
                          </div>
                        )}
                        <MacPhoneLinks onChange={refreshPhone} />
                      </div>
                    ))}
                  {TABS.find((t) => t.id === tab)?.kind === "frame" && (
                    <>
                      {holdsBrowser && (suspended || restoringBrowser) ? (
                        <div className="frame-hint">
                          <p>
                            {restoringBrowser
                              ? t.workspace.released.restoring
                              : browserStatus?.lastErrorCode === "wake_failed"
                                ? t.workspace.released.wakeFailed
                                : t.workspace.released.released}
                            {browserStatus?.restorePending
                              ? t.workspace.released.restorePending
                              : t.workspace.released.end}
                          </p>
                          <p className="muted tiny">{t.workspace.released.restoreNote}</p>
                          <button
                            type="button"
                            className="primary"
                            disabled={restoringBrowser}
                            onClick={() =>
                              void wakeBrowser().catch((err) =>
                                onNotify(err instanceof Error ? err.message : String(err), "error"),
                              )
                            }
                          >
                            {restoringBrowser ? t.workspace.released.retrying : t.workspace.released.retry}
                          </button>
                        </div>
                      ) : !docVisible ? (
                        <p className="muted">{t.workspace.window.background}</p>
                      ) : tab === "browser" && !attended ? (
                        <p className="muted">{t.workspace.window.idle}</p>
                      ) : frameSrc && tab === "browser" ? (
                        <DesktopFrame
                          key={frameKey}
                          src={frameSrc}
                          title={currentDef?.label ?? t.workspace.window.fallbackTitle}
                          onLoad={() => {
                            setFrameStatus("loaded");
                            setSessionReady(true);
                          }}
                        />
                      ) : frameSrc ? (
                        <iframe
                          key={frameKey}
                          src={frameSrc}
                          title={currentDef?.label ?? t.workspace.window.fallbackTitle}
                          allow="clipboard-read; clipboard-write; fullscreen"
                          onLoad={() => {
                            setFrameStatus("loaded");
                            setSessionReady(true);
                          }}
                        />
                      ) : (
                        <p className="muted">{t.workspace.window.connecting}</p>
                      )}
                      {frameError && <div className="frame-hint error">{frameError}</div>}
                      {frameStatus === "timeout" && (
                        <div className="frame-hint">
                          {t.workspace.window.loadTimeout}
                          <button
                            type="button"
                            className="link"
                            onClick={() => currentDef?.path && void openExternal(currentDef.path)}
                          >
                            {t.workspace.window.openInNewTab}
                          </button>
                          <button type="button" className="link" onClick={() => void navigateTo(tab)}>
                            {t.workspace.window.retry}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          <nav className="dock" role="tablist" aria-label={t.workspace.apps.dock}>
            {apps.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-label={t.label}
                aria-selected={tab === t.id && !minimized}
                className={`dock-item ${tab === t.id ? "running" : ""}`}
                title={t.label}
                onClick={() => void navigateTo(t.id)}
              >
                <AppIcon app={t.id} />
                <span className="dock-label">{t.label}</span>
              </button>
            ))}
          </nav>
          <PopupPresence>
            {filePreview && (
              <FilePreview
                path={filePreview}
                onClose={() => setFilePreview(null)}
                onOpenLink={async (url) => {
                  try {
                    await api.openBrowserTab(url);
                    await navigateTo("browser");
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : String(err), "error");
                  }
                }}
                onOpenInBrowser={async (path) => {
                  try {
                    await api.openBrowserFile(path);
                    await navigateTo("browser");
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : String(err), "error");
                  }
                }}
              />
            )}
          </PopupPresence>
        </PopupSurface>
      )}
    </PopupPresence>
  );
}

/** The menu bar clock (周四 01:23), refreshed on the minute. */
function useClock(): { label: string; iso: string } {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  const label = `${new Intl.DateTimeFormat(locale, { weekday: "short" }).format(now)} ${now.toTimeString().slice(0, 5)}`;
  return { label, iso: now.toISOString() };
}

/** Accept a path, a bare port, or `port/path`; ports go through the sandbox proxy entry. */
export function normalizePreviewTarget(input: string): string {
  const value = input.trim();
  if (!value) return "/";
  const bare = value.replace(/^https?:\/\//, "");
  const portMatch = /^(\d{2,5})(\/.*)?$/.exec(bare.startsWith("/") ? "" : bare);
  if (portMatch) return `/proxy/${portMatch[1]}${portMatch[2] ?? "/"}`;
  return value.startsWith("/") ? value : `/${value}`;
}
