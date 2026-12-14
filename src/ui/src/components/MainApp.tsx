import { useKeyboardViewport } from "../useKeyboardViewport";
import { useDrawerSwipe } from "../useDrawerSwipe";
import { PopupPresence, PopupSurface } from "./PopupMotion";
import { useCallback, useEffect, useRef, useState } from "react";
import { forgetImages, setImageAccount } from "../imageStore";
import { forgetCachedImages } from "../imageCache";
import { forgetCovers } from "../sharepageCover";
import { api, ApiError } from "../api";
import type { Conversation, Profile, StatusResponse, Task, TaskTab } from "../types";
import { personConsoleTarget, TaskConsole } from "./TaskConsole";
import { homePath, pathUser } from "../userPath";
import { namesPage, OWNER_VIEWS, parseRoute, routePath, type AppRoute } from "../route";

/** Where a task's process was opened from: its back button returns there. */
type DetailFrom = "main" | "tasks" | "files" | "schedules" | "knowledge";
import { BrandMark, LoadingMark, PageLoading } from "./Brand";
import { NavIcon } from "./NavIcon";
import { devicePushEndpoint } from "./PushSettings";
import { Chat } from "./Chat";
import { Login } from "./Login";
import { Settings } from "./Settings";
import { MemberSettings } from "./LanguageSettings";
import { AnalyticsDashboard } from "./AnalyticsDashboard";
import { accountLabel, GadgetHistory } from "./GadgetHistory";
import { useDebugMode } from "../debugMode";
import { Workspace } from "./Workspace";
import { TaskChat } from "./TaskChat";
import { TaskList } from "./TaskList";
import { FileLibrary } from "./FileLibrary";
import { SharepageList } from "./SharepageList";
import { ScheduleList } from "./ScheduleList";
import { VaultList } from "./VaultList";
import { KnowledgeList } from "./KnowledgeList";
import { ProfileOnboarding } from "./ProfileOnboarding";
import { taskStatusLabels, type TaskFeed } from "../taskStatus";
import { isSandboxLink } from "../sandboxLink";
import { openDeviceBrowser } from "../deviceBrowser";
import { syncDeviceToolsAccount } from "../deviceTools";
import { attention } from "../attention";
import { locale, localeChosen, localeSynced, markLocaleSynced, t } from "../i18n";
import { reportCampaign, track, trackOpen } from "../analytics";
import { bootStep } from "../bootTiming";
/** One owner-facing inbox; executor conversations are implementation details. */
/** The site a link goes to, named on the opening card. */
function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** `firstSession`: the session check already under way when the console opens, used by its first look. */
export function MainApp({ firstSession }: { firstSession?: ReturnType<typeof api.session> } = {}) {
  useKeyboardViewport();
  const [mobile, setMobile] = useState(() => matchMedia("(max-width: 900px)").matches);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const scrim = useRef<HTMLElement>(null);
  const closeMenu = useCallback(() => {
    setMenuOpen(false);
  }, []);
  const swipe = useDrawerSwipe({ enabled: mobile, open: menuOpen, setOpen: setMenuOpen, drawer: sidebar, scrim });
  useEffect(() => {
    const query = matchMedia("(max-width: 900px)");
    const change = () => {
      setMobile(query.matches);
      setMenuOpen(false);
    };
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    if (!mobile || !menuOpen) return;
    const controls = () => [
      ...(sidebar.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled), a[href]") ?? []),
    ];
    controls()[0]?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      }
      if (event.key === "Tab") {
        const items = controls(),
          first = items[0],
          last = items.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [mobile, menuOpen, closeMenu]);
  const [role, setRole] = useState<"owner" | "member">("member");
  const [debug] = useDebugMode();
  const [username, setUsername] = useState<string | null>(null);
  const imageAccount = useRef<string | null>(null);
  useEffect(() => {
    setImageAccount(username);
    // Another account (or none) in the same tab: its pictures must not show the previous one's.
    if (imageAccount.current !== null && imageAccount.current !== username) {
      forgetCachedImages();
      forgetCovers();
    }
    imageAccount.current = username;
  }, [username]);
  /** The address names another account than the one signed in. */
  const [foreign, setForeign] = useState<string | null>(null);
  const [auth, setAuth] = useState<boolean | null>(null);
  /** A new account's first step (its profile) is still ahead; the console is already loading behind it. */
  const [onboarding, setOnboarding] = useState(false);
  /** What the profile says to call the person, for the main session's hello. */
  const [greeting, setGreeting] = useState<string | null>(null);
  const greet = useCallback((p: Profile | null) => {
    if (p) setGreeting(p.preferredName || p.nickname || null);
  }, []);
  useEffect(() => {
    if (!auth) {
      setGreeting(null);
      return;
    }
    const controller = new AbortController();
    api.profile(controller.signal).then(
      (s) => greet(s.profile),
      () => undefined,
    );
    return () => controller.abort();
  }, [auth, username, greet]);
  /** The member account the voice gadget speaks for, shown to the owner as its own entry. */
  const [gadgetAccount, setGadgetAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!auth || role !== "owner") {
      setGadgetAccount(null);
      return;
    }
    const controller = new AbortController();
    api.gadgetHistory({ limit: 0 }, controller.signal).then(
      (r) => setGadgetAccount(r.account),
      () => undefined,
    );
    return () => controller.abort();
  }, [auth, role]);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [view, setView] = useState<AppRoute["view"]>("main");
  /** The configuration page open within `/settings`; none: its entries. */
  const [settingsSection, setSettingsSection] = useState<string | undefined>();
  /** A configuration page opened from the entries goes back the way it came, so the entries are not stacked twice. */
  const openedSection = useRef(false);
  const openSettings = (section?: string) => {
    if (section) {
      openedSection.current = true;
      go({ view: "settings", section });
      return;
    }
    if (openedSection.current) {
      openedSection.current = false;
      history.back();
      return;
    }
    go({ view: "settings" }, { replace: true });
  };
  const [taskFeed, setTaskFeed] = useState<TaskFeed>({ tasks: [], nextBefore: null, connected: false });
  const [detailReturn, setDetailReturn] = useState<DetailFrom>("main");
  const [detailTask, setDetailTask] = useState<Task | null>(null);
  const [detail, setDetail] = useState<Conversation | null>(null);
  const detailRequest = useRef(0);
  const [workspace, setWorkspace] = useState(false);
  // Opening the console (again after half an hour away) and each page shown, once signed in.
  useEffect(() => {
    if (!auth) return;
    trackOpen(locale);
    reportCampaign();
    const back = () => {
      if (document.visibilityState === "visible") trackOpen(locale);
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [auth]);
  // A console in its system language tells the account once, so its agents' scheduled runs speak it too;
  // the control plane ignores this after the first time and after any choice on the settings page.
  useEffect(() => {
    if (!auth || localeChosen || localeSynced()) return;
    api.syncAccountLocale(locale).then(markLocaleSynced, () => undefined);
  }, [auth]);
  useEffect(() => {
    if (auth) track("page_view", { view: workspace ? "workspace" : view });
  }, [auth, view, workspace]);
  const [workspacePath, setWorkspacePath] = useState<string | undefined>();
  const [browserNonce, setBrowserNonce] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  // A link opened from a reply: its own tab, operated from the same console as a taken-over task tab.
  const [linkTab, setLinkTab] = useState<TaskTab | null>(null);
  // What is being opened in the sandbox browser, and how to give up on it.
  const [opening, setOpening] = useState<{
    title: string;
    detail: string;
    slow: boolean;
    controller: AbortController;
  } | null>(null);
  const [theme, setTheme] = useState(() => (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"));
  // ---------------------------------------------------------------- routing (see route.ts)
  const feedRef = useRef(taskFeed);
  feedRef.current = taskFeed;
  const shown = useRef<{ view: AppRoute["view"]; task: string | null }>({ view: "main", task: null });
  shown.current = { view, task: detailTask?.id ?? null };
  /** Show a task's process: the task as loaded, or looked up by id for an address that names it. True once shown. */
  const showDetail = useCallback(async (id: string, from: DetailFrom, known?: Task): Promise<boolean> => {
    const request = ++detailRequest.current;
    try {
      const task = known ?? feedRef.current.tasks.find((t) => t.id === id) ?? (await api.task(id)).task;
      const conversation = (await api.conversation(task.conversationId)).conversation;
      if (request !== detailRequest.current) return false;
      setDetail({ ...conversation, title: task.title });
      setDetailTask(task);
      setDetailReturn(from);
      setView("detail");
      setWorkspace(false);
      return true;
    } catch (err) {
      if (request !== detailRequest.current) return false;
      setNotice(known ? (err instanceof Error ? err.message : String(err)) : t.app.detail.taskNotFound);
      return false;
    }
  }, []);
  /** Show what a route names, without touching the address (it already says so, or the caller sets it). */
  const applyRoute = useCallback(
    (route: AppRoute, at: { owner: boolean; username: string; from?: DetailFrom }) => {
      if (route.view === "detail" && route.task) {
        if (shown.current.view === "detail" && shown.current.task === route.task) {
          setWorkspace(false);
          return;
        }
        void showDetail(route.task, at.from ?? "main").then((ok) => {
          if (!ok && location.pathname === routePath(at.username, route)) {
            history.replaceState(null, "", homePath(at.username));
            setView("main");
          }
        });
        return;
      }
      detailRequest.current++;
      // Owner pages are not there for a member: their address leads to the main session.
      if (OWNER_VIEWS.has(route.view) && !at.owner) {
        history.replaceState(null, "", homePath(at.username));
        setView("main");
      } else setView(route.view);
      setSettingsSection(route.view === "settings" ? route.section : undefined);
      if (route.view !== "settings" || !route.section) openedSection.current = false;
      setWorkspace(!!route.workspace);
      if (!route.workspace) setWorkspacePath(undefined);
    },
    [showDetail],
  );
  /** Go somewhere in the console: the address follows, and the browser's back button returns. */
  const go = useCallback(
    (route: AppRoute, opts: { from?: DetailFrom; replace?: boolean } = {}) => {
      if (!username) return;
      const path = routePath(username, route);
      if (location.pathname !== path)
        history[opts.replace ? "replaceState" : "pushState"](
          { pa: true, from: opts.from, workspace: route.workspace },
          "",
          path,
        );
      applyRoute(route, { owner: role === "owner", username, from: opts.from });
    },
    [username, role, applyRoute],
  );
  useEffect(() => {
    if (!auth || !username) return;
    const back = () => {
      if (pathUser() === username)
        applyRoute(parseRoute(location.pathname), {
          owner: role === "owner",
          username,
          from: (history.state as { from?: DetailFrom } | null)?.from ?? "main",
        });
    };
    window.addEventListener("popstate", back);
    return () => window.removeEventListener("popstate", back);
  }, [auth, username, role, applyRoute]);
  const expired = useCallback(() => {
    setAuth(false);
    setMenuOpen(false);
    setNotice(t.auth.sessionExpired);
  }, []);
  const primed = useRef(firstSession);
  const check = useCallback(async () => {
    try {
      // A stuck request falls back to the login screen, which keeps checking and restores the session.
      const first = primed.current;
      primed.current = undefined;
      const session = await (first ?? api.session(AbortSignal.timeout(10000)));
      bootStep("session");
      if (session.authenticated && session.username) {
        const at = pathUser();
        // An address without an account (the root, /login, an old link) becomes your own; one naming a page keeps it.
        if (!at)
          history.replaceState(
            null,
            "",
            homePath(session.username) + (namesPage(location.pathname) ? location.pathname : "") + location.search,
          );
        setForeign(at && at !== session.username ? at : null);
        setUsername(session.username);
        setNotice(null);
        // The page the address names is the one shown, after signing in too.
        if (!at || at === session.username)
          applyRoute(parseRoute(location.pathname), {
            owner: (session.role ?? (session.username === "owner" ? "owner" : "member")) === "owner",
            username: session.username,
            from: (history.state as { from?: DetailFrom } | null)?.from ?? "main",
          });
        else {
          setView("main");
          setWorkspace(false);
        }
      }
      setRole(session.role ?? (session.username === "owner" ? "owner" : "member"));
      setOnboarding(session.authenticated && !!session.onboarding);
      setAuth(session.authenticated);
    } catch {
      setAuth(false);
    }
  }, []);
  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.status());
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) expired();
    }
  }, [expired]);
  useEffect(() => {
    void check();
  }, [check]);
  // The iPhone and Android apps give their abilities only to the account signed in here (deviceTools.ts).
  useEffect(() => {
    if (auth !== null) syncDeviceToolsAccount(auth ? username : null);
  }, [auth, username]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  useEffect(() => {
    if (!auth) return;
    void refreshStatus();
    // A hidden console does not ask; coming back asks at once (see visible below).
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void refreshStatus();
    }, 8000);
    const renew = async () => {
      try {
        await api.refresh();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) expired();
      }
    };
    const timer = setInterval(() => void renew(), 15 * 60000);
    // Only while someone is actually at the console (on screen and touched lately): this is the
    // foreground half of idle detection. It names this device's push subscription (if any), so
    // only this device skips notifications while on screen.
    const present = () => {
      if (attention().attended)
        void devicePushEndpoint()
          .then((endpoint) => api.presence(endpoint))
          .catch(() => undefined);
    };
    present();
    const presence = setInterval(present, 20000);
    // Coming back after a pause starts warming a stopped sandbox at once.
    const unattend = attention().subscribe((attended) => {
      if (attended) present();
    });
    const visible = () => {
      if (document.visibilityState === "visible") {
        present();
        void refreshStatus();
        void renew();
      }
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(poll);
      clearInterval(timer);
      clearInterval(presence);
      unattend();
      document.removeEventListener("visibilitychange", visible);
    };
  }, [auth, expired, refreshStatus]);
  const notify = useCallback((message: string) => setNotice(message), []);
  /** The workspace opens over the page, at its own address; closing it goes back. */
  const showWorkspace = useCallback(() => {
    if (username && !(history.state as { workspace?: boolean } | null)?.workspace)
      history.pushState({ pa: true, workspace: true }, "", routePath(username, { view: "main", workspace: true }));
    setWorkspace(true);
  }, [username]);
  const closeWorkspace = useCallback(() => {
    setWorkspace(false);
    setWorkspacePath(undefined);
    if (!username) return;
    if ((history.state as { pa?: boolean; workspace?: boolean } | null)?.pa && history.state.workspace) history.back();
    else
      history.replaceState(
        null,
        "",
        routePath(
          username,
          shown.current.view === "detail" && shown.current.task
            ? { view: "detail", task: shown.current.task }
            : { view: shown.current.view },
        ),
      );
  }, [username]);
  const revealBrowser = useCallback(() => {
    showWorkspace();
    setBrowserNonce((n) => n + 1);
  }, [showWorkspace]);
  const openTab = useCallback(
    async (title: string, detail: string, open: (signal: AbortSignal) => Promise<{ tab?: TaskTab }>) => {
      // Never a dead end: the person can cancel, and a browser that does not answer gives up on its own.
      const controller = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 60_000);
      const slow = setTimeout(
        () => setOpening((o) => (o?.controller === controller ? { ...o, slow: true } : o)),
        8_000,
      );
      setOpening({ title, detail, slow: false, controller });
      try {
        const opened = await open(controller.signal);
        if (controller.signal.aborted) return;
        // Without the tab server there is no tab of the person's own: show the whole browser instead.
        if (opened.tab) setLinkTab(opened.tab);
        else revealBrowser();
      } catch (err) {
        if (timedOut) notify(t.app.opening.timeout);
        else if (!controller.signal.aborted) notify(err instanceof Error ? err.message : String(err));
      } finally {
        clearTimeout(timeout);
        clearTimeout(slow);
        setOpening((o) => (o?.controller === controller ? null : o));
      }
    },
    [notify, revealBrowser],
  );
  const openLink = useCallback(
    (url: string) => {
      if (!isSandboxLink(url)) {
        openDeviceBrowser(url);
        return;
      }
      return openTab(t.app.opening.link, hostOf(url), (signal) => api.openBrowserTab(url, signal));
    },
    [openTab],
  );
  const openFileInBrowser = useCallback(
    (path: string) =>
      openTab(t.app.opening.page, path.split("/").pop() || path, (signal) => api.openBrowserFile(path, signal)),
    [openTab],
  );
  const closeLink = useCallback((visited: string[]) => {
    setLinkTab(null);
    for (const id of visited) void api.personBrowserClose(id).catch(() => undefined);
  }, []);
  const openWorkspace = useCallback(
    (path?: string) => {
      setMenuOpen(false);
      setWorkspacePath(path);
      showWorkspace();
    },
    [showWorkspace],
  );
  /** Open a task's process from a card or a list: its address once it is on screen. */
  const details = useCallback(
    async (task: Task | string, from: DetailFrom = "main") => {
      const id = typeof task === "string" ? task : task.id;
      if ((await showDetail(id, from, typeof task === "string" ? undefined : task)) && username)
        history.pushState({ pa: true, from }, "", routePath(username, { view: "detail", task: id }));
    },
    [showDetail, username],
  );
  const navigate = (route: AppRoute) => {
    closeMenu();
    go(route);
  };
  // Signing out leaves the account's address; switching to another account keeps its address to name it on the form.
  const logout = async (keepAddress = false) => {
    try {
      await api.logout();
      // Pictures this account kept on the device leave with it.
      void forgetImages(username);
      if (!keepAddress) history.replaceState(null, "", "/login");
      detailRequest.current++;
      setAuth(false);
      setForeign(null);
      setMenuOpen(false);
      setDetail(null);
      setWorkspace(false);
      setView("main");
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err));
    }
  };
  if (auth === null) return <PageLoading label={t.common.loading} />;
  if (!auth) return <Login notice={notice} onSuccess={check} username={pathUser() ?? undefined} />;
  if (foreign && username)
    return (
      <div className="boot foreign-account" role="alert">
        <h2>{t.auth.foreign.title(foreign)}</h2>
        <p>{t.auth.foreign.body(username)}</p>
        <div className="foreign-account-actions">
          <button className="primary" onClick={() => void logout(true)}>
            {t.auth.foreign.switchTo(foreign)}
          </button>
          <button
            className="ghost"
            onClick={() => {
              history.replaceState(null, "", homePath(username));
              setForeign(null);
              applyRoute({ view: "main" }, { owner: role === "owner", username });
            }}
          >
            {t.auth.foreign.backHome}
          </button>
        </div>
      </div>
    );
  // An environment that is starting or waking says nothing: the wait is part of the first request. Only a start that failed is reported.
  const startFailed =
    status && !status.agent.sessionReady && !status.sandbox.idle ? (status.sandbox.setupError ?? null) : null;
  const notices = [
    ...(startFailed ? [{ key: "start", text: t.app.agentNotReady(startFailed), error: true }] : []),
    ...(notice ? [{ key: "notice", text: notice, onClose: () => setNotice(null) }] : []),
  ];
  return (
    <>
      <div className="app main-inbox-app" inert={onboarding}>
        <button
          className="mobile-menu-button ghost"
          ref={menuButton}
          aria-label={t.nav.open}
          aria-expanded={menuOpen}
          aria-controls="main-navigation"
          onClick={() => setMenuOpen(true)}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden
          >
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        <PopupPresence
          animate={mobile}
          onExited={() => {
            if (swipe.exited()) menuButton.current?.focus();
          }}
        >
          {(!mobile || menuOpen || swipe.pulling) && (
            <>
              {mobile && (
                <PopupSurface
                  ref={scrim}
                  className={`mobile-menu-backdrop ${swipe.swiping ? "swiping" : ""}`}
                  onClick={closeMenu}
                  aria-hidden="true"
                />
              )}
              <PopupSurface
                as="aside"
                ref={sidebar}
                id="main-navigation"
                className={`sidebar ${menuOpen || swipe.pulling || swipe.swiping ? "show-mobile" : ""} ${swipe.swiping ? "swiping" : ""}`}
                role={mobile && menuOpen ? "dialog" : undefined}
                aria-modal={mobile && menuOpen ? true : undefined}
                aria-label={t.nav.label}
                aria-hidden={mobile && !menuOpen ? true : undefined}
                inert={mobile && !menuOpen}
              >
                <button className="mobile-menu-close ghost" aria-label={t.nav.close} onClick={closeMenu}>
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    aria-hidden
                  >
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
                <div className="brand">
                  <BrandMark />
                  <div>
                    <strong>{t.app.brand.name}</strong>
                    <span className="muted tiny">{t.app.brand.tagline}</span>
                  </div>
                </div>
                <button
                  className={`ghost block ${view === "main" && !workspace ? "active" : ""}`}
                  aria-current={view === "main" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "main" })}
                >
                  <NavIcon name="chat" />
                  {t.nav.main}
                </button>
                <button
                  className={`ghost block ${view === "tasks" && !workspace ? "active" : ""}`}
                  aria-current={view === "tasks" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "tasks" })}
                >
                  <NavIcon name="tasks" />
                  {t.nav.tasks}
                </button>
                <button
                  className={`ghost block ${view === "files" && !workspace ? "active" : ""}`}
                  aria-current={view === "files" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "files" })}
                >
                  <NavIcon name="files" />
                  {t.library.title}
                </button>
                <button
                  className={`ghost block ${view === "sharepages" && !workspace ? "active" : ""}`}
                  aria-current={view === "sharepages" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "sharepages" })}
                >
                  <NavIcon name="sharepages" />
                  {t.sharepages.title}
                </button>
                <button
                  className={`ghost block ${view === "schedules" && !workspace ? "active" : ""}`}
                  aria-current={view === "schedules" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "schedules" })}
                >
                  <NavIcon name="schedule" />
                  {t.nav.schedules}
                </button>
                <button
                  className={`ghost block ${view === "knowledge" && !workspace ? "active" : ""}`}
                  aria-current={view === "knowledge" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "knowledge" })}
                >
                  <NavIcon name="knowledge" />
                  {t.nav.knowledge}
                </button>
                <button
                  className={`ghost block ${view === "vault" && !workspace ? "active" : ""}`}
                  aria-current={view === "vault" && !workspace ? "page" : undefined}
                  onClick={() => navigate({ view: "vault" })}
                >
                  <NavIcon name="vault" />
                  {t.nav.vault}
                </button>
                {role === "owner" && gadgetAccount && (
                  <button
                    className={`ghost block ${view === "gadget" && !workspace ? "active" : ""}`}
                    aria-current={view === "gadget" && !workspace ? "page" : undefined}
                    onClick={() => navigate({ view: "gadget" })}
                  >
                    <NavIcon name="gadget" />
                    {accountLabel(gadgetAccount)}
                  </button>
                )}
                {role === "owner" && (
                  <button
                    className={`ghost block ${view === "analytics" && !workspace ? "active" : ""}`}
                    aria-current={view === "analytics" && !workspace ? "page" : undefined}
                    onClick={() => navigate({ view: "analytics" })}
                  >
                    <NavIcon name="analytics" />
                    {t.nav.analytics}
                  </button>
                )}
                <div className="sidebar-foot">
                  <span className="sidebar-status muted tiny">
                    <span className={`dot ${!status || startFailed ? "warn" : "ok"}`} />
                    {!status || startFailed ? t.nav.agentConnecting : t.nav.agentOnline}
                  </span>
                  <button className="ghost block" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>
                    <NavIcon name={theme === "dark" ? "sun" : "moon"} />
                    {theme === "dark" ? t.nav.lightMode : t.nav.darkMode}
                  </button>
                  {
                    <button
                      className={`ghost block ${view === "settings" && !workspace ? "active" : ""}`}
                      aria-current={view === "settings" && !workspace ? "page" : undefined}
                      onClick={() => navigate({ view: "settings" })}
                    >
                      <NavIcon name="settings" />
                      {t.nav.settings}
                    </button>
                  }
                </div>
              </PopupSurface>
            </>
          )}
        </PopupPresence>
        <main className="main" inert={mobile && menuOpen}>
          {/* Notices sit at the bottom, where the chat shows its own errors: above its composer, or at the foot of another view. */}
          {(view !== "main" || workspace) && notices.length > 0 && (
            <div className="app-notices">
              {notices.map((n) => (
                <div key={n.key} className={`banner${n.error ? " error" : ""}`} role="alert">
                  {n.text}
                  {n.onClose && <button onClick={n.onClose}>{t.common.close}</button>}
                </div>
              ))}
            </div>
          )}
          <div className="view-slot" hidden={view !== "main"}>
            <TaskChat
              notices={view === "main" && !workspace ? notices : []}
              debug={role === "owner" && debug}
              member={role === "member"}
              greeting={greeting}
              onFeed={setTaskFeed}
              onDetails={(t) => void details(t)}
              onOpenLink={(u) => void openLink(u)}
              onOpenFileInBrowser={(p) => void openFileInBrowser(p)}
              onExpired={expired}
              onRevealBrowser={revealBrowser}
            />
          </div>
          <div className="view-slot" hidden={view !== "tasks"}>
            <TaskList
              feed={taskFeed}
              active={view === "tasks"}
              onDetails={(t) => void details(t, "tasks")}
              onExpired={expired}
            />
          </div>
          <div className="view-slot" hidden={view !== "sharepages"}>
            <SharepageList active={view === "sharepages" && !workspace} onExpired={expired} />
          </div>
          <div className="view-slot" hidden={view !== "files"}>
            <FileLibrary
              active={view === "files" && !workspace}
              onOpenTask={(id) => void details(id, "files")}
              onOpenLink={(u) => void openLink(u)}
              onOpenFileInBrowser={(p) => void openFileInBrowser(p)}
              onExpired={expired}
            />
          </div>
          <div className="view-slot" hidden={view !== "schedules"}>
            <ScheduleList
              active={view === "schedules"}
              onExpired={expired}
              onOpenTask={(id) => void details(id, "schedules")}
            />
          </div>
          <div className="view-slot" hidden={view !== "knowledge"}>
            <KnowledgeList
              active={view === "knowledge" && !workspace}
              onExpired={expired}
              onOpenTask={(id) => void details(id, "knowledge")}
              onOpenLink={(u) => void openLink(u)}
            />
          </div>
          <div className="view-slot" hidden={view !== "vault"}>
            <VaultList active={view === "vault"} onExpired={expired} />
          </div>
          {view === "settings" &&
            (role === "owner" ? (
              <Settings
                section={settingsSection}
                onOpen={openSettings}
                onBack={() => go({ view: "main" })}
                onProfile={greet}
                onLogout={() => void logout()}
              />
            ) : (
              <MemberSettings
                section={settingsSection}
                onOpen={openSettings}
                onBack={() => go({ view: "main" })}
                onProfile={greet}
                onLogout={() => void logout()}
              />
            ))}
          {role === "owner" && view === "analytics" && <AnalyticsDashboard onExpired={expired} />}
          {role === "owner" && view === "gadget" && <GadgetHistory active={!workspace} onExpired={expired} />}
          {view === "detail" && detail && (
            <div className="task-detail">
              <div className="task-detail-bar">
                <button
                  className="ghost"
                  onClick={() => {
                    if ((history.state as { pa?: boolean; from?: DetailFrom } | null)?.from) history.back();
                    else go({ view: detailReturn });
                  }}
                >
                  {detailReturn === "tasks"
                    ? t.nav.backTo.tasks
                    : detailReturn === "files"
                      ? t.library.back
                      : detailReturn === "schedules"
                        ? t.nav.backTo.schedules
                        : detailReturn === "knowledge"
                          ? t.nav.backTo.knowledge
                          : t.nav.backTo.main}
                </button>
                <span className="muted tiny">
                  {taskStatusLabels[
                    (taskFeed.tasks.find((t) => t.id === detailTask?.id) ?? detailTask)?.status ?? ""
                  ] ?? t.app.detail.fallbackStatus}
                </span>
              </div>
              <Chat
                key={detail.id}
                readOnly
                conversation={detail}
                status={status}
                onConversationChanged={() => {}}
                onStatusChanged={() => void refreshStatus()}
                onOpenWorkspace={openWorkspace}
                onOpenBrowserLink={(u) => void openLink(u)}
                onOpenBrowserFile={(p) => void openFileInBrowser(p)}
              />
            </div>
          )}
        </main>
        <PopupPresence>
          {opening && (
            <PopupSurface className="task-console-overlay opening-overlay" role="presentation">
              <div className="opening-card" role="status" aria-live="polite">
                <LoadingMark size={24} />
                <div className="opening-text">
                  <strong>{opening.title}</strong>
                  <span className="opening-detail">{opening.detail}</span>
                  <span className="opening-hint">{opening.slow ? t.app.opening.slow : t.app.opening.loading}</span>
                </div>
                <button type="button" className="ghost" onClick={() => opening.controller.abort()}>
                  {t.common.cancel}
                </button>
              </div>
            </PopupSurface>
          )}
        </PopupPresence>
        <PopupPresence>
          {linkTab && (
            <TaskConsole
              key={linkTab.id}
              target={personConsoleTarget}
              tab={linkTab}
              label={t.app.opening.consoleLabel}
              closeLabel={t.app.opening.closePage}
              onClose={closeLink}
              onReveal={() => {
                setLinkTab(null);
                revealBrowser();
              }}
            />
          )}
        </PopupPresence>
        <Workspace
          canConfigure={role === "owner"}
          open={workspace}
          status={status}
          initialPath={workspacePath}
          browserNonce={browserNonce}
          onClose={closeWorkspace}
          onNotify={notify}
        />
      </div>
      {/* A new account's first page covers the console, which keeps loading underneath, out of reach until it is done. */}
      {onboarding && (
        <ProfileOnboarding
          onDone={(p) => {
            setOnboarding(false);
            greet(p);
          }}
        />
      )}
    </>
  );
}
