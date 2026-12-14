import { FeedbackDialog } from "./Support";
import { BootCover, BrandMark, InlineLoading } from "./Brand";
import { NavIcon, type NavIconName } from "./NavIcon";
import { createPortal } from "react-dom";
import { ComposerIcon, SEND_SHORTCUT, isSendShortcut, useComposerHeight } from "./ComposerControls";
import { PopupPresence } from "./PopupMotion";
import { useDisplayClock } from "./MessageTime";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { track } from "../analytics";
import type { Attachment, Task } from "../types";
import { DispatchLog } from "./DispatchLog";
import { WidgetComposer } from "./WidgetCard";
import { FilePreview } from "./FilePreview";
import { ComposerAttachments, useUploadTray } from "./ComposerAttachments";
import { TurnPills } from "./TurnPills";
import { VoiceButton } from "./VoiceInput";
import { PushNudge } from "./PushSettings";
import { bootStep, reportBoot } from "../bootTiming";
import { QuotaNotice } from "./QuotaNotice";
import type { TaskFeed } from "../taskStatus";
import { t as i18n } from "../i18n";
import { keepTyping } from "../useKeyboardViewport";
import { tapProps } from "../tap";
import { labels, terminal, waitingLabel } from "./taskChat/shared";
import { useFeedScroll } from "./taskChat/useFeedScroll";
import { useLiveDrafts } from "./taskChat/useLiveDrafts";
import { useOutbox } from "./taskChat/useOutbox";
import { useReplies } from "./taskChat/useReplies";
import { useAttachmentPicker } from "./taskChat/useAttachmentPicker";
import { useNeedsYou } from "./taskChat/useNeedsYou";
import { useRatings } from "./taskChat/useRatings";
import { progressRenderer } from "./taskChat/TaskProgress";
import { FeedEntry } from "./taskChat/FeedEntry";
import { OutgoingEntry } from "./taskChat/OutgoingEntry";

export function TaskChat({
  onDetails,
  onOpenLink,
  onOpenFileInBrowser,
  onExpired,
  onFeed,
  onRevealBrowser,
  notices = [],
  debug = false,
  member = false,
  greeting = null,
}: {
  /** What the person's profile says to call them: the hello on an empty main session uses it. */
  greeting?: string | null;
  /** The console's own notices (MainApp), shown where this chat shows its errors: just above the composer. */
  notices?: { key: string; text: string; error?: boolean; onClose?: () => void }[];
  /** Owner debug mode: each message offers its dispatch log. */
  debug?: boolean;
  /** A member account: it has a daily limit, and is told above the composer when it nears it. */
  member?: boolean;
  onDetails: (task: Task) => void;
  /** Open the workspace on the browser, where a taken-over task tab is in front. */
  onRevealBrowser: () => void;
  onOpenLink: (url: string) => void;
  /** Open a workspace HTML page in full in the sandbox browser. */
  onOpenFileInBrowser?: (path: string) => void;
  onExpired: () => void;
  onFeed?: (feed: TaskFeed) => void;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [dispatchLogFor, setDispatchLogFor] = useState<string | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [reference, setReference] = useState<{ id: string; title: string } | null>(null);
  /** Answers tapped, by the task (and its revision) they answer. */
  const [choosing, setChoosing] = useState<Record<string, string>>({});
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const tray = useUploadTray();
  const uploading = tray.pending.length > 0;
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  /** "loading" until the feed first arrives: the loading screen stays over the console, never the empty state. */
  const [arrival, setArrival] = useState<"loading" | "ready">("loading");
  /** The loading screen is lifted once the feed is here and its drawing has finished, so the conversation shows at once. */
  const [covered, setCovered] = useState(true);
  /** A feed that does not come still gives the console back after a while, loading in place. */
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaited(true), 8000);
    return () => clearTimeout(timer);
  }, []);
  /** Messages already there when the cover lifts do not play their entrance; new ones after it do. */
  const [quiet, setQuiet] = useState(true);
  useEffect(() => {
    if (covered) return;
    const timer = window.setTimeout(() => setQuiet(false), 400);
    return () => clearTimeout(timer);
  }, [covered]);
  useEffect(() => {
    onFeed?.({ tasks, nextBefore, connected });
  }, [tasks, nextBefore, connected, onFeed]);
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  useComposerHeight(input, draft);
  /** A widget's `send`: its text goes into the composer, after what is already there, for the person to send. */
  const fillComposer = useCallback((text: string) => {
    setDraft((old) => (old.trim() ? `${old.replace(/\s+$/, "")}\n${text}` : text));
    input.current?.focus();
  }, []);
  const pageLoaded = useRef(false);
  const callbacks = useRef({ onExpired });
  callbacks.current = { onExpired };
  const merge = useCallback(
    (fresh: Task[]) =>
      setTasks((old) => {
        const map = new Map(old.map((t) => [t.id, t]));
        for (const t of fresh) if (!map.has(t.id) || t.revision >= map.get(t.id)!.revision) map.set(t.id, t);
        return [...map.values()].sort((a, b) => a.createdAt - b.createdAt);
      }),
    [],
  );
  /** The feed version on screen: an unchanged feed is not downloaded again. */
  const version = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    try {
      const data = await api.mainSince(version.current);
      setConnected(true);
      if (data.unchanged) return;
      version.current = data.version;
      merge(data.tasks);
      if (!pageLoaded.current) {
        setNextBefore(data.nextBefore);
        pageLoaded.current = true;
        setArrival("ready");
        bootStep("feed");
      }
    } catch (err) {
      setConnected(false);
      if (
        (
          err as {
            status?: number;
          }
        ).status === 401
      )
        callbacks.current.onExpired();
    }
  }, [merge]);
  // Each poll costs the sandbox a tab listing: a hidden console waits, and asks at once when shown again.
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 2500);
    const shown = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [refresh]);
  const { away, jumping, touching, byHand, onFeedScroll, toLatest, olderTop, olderState, loadOlder } = useFeedScroll({
    tasks,
    scroll,
    stick,
    nextBefore,
    setNextBefore,
    merge,
    callbacks,
  });
  const drafts = useLiveDrafts({ tasks, refresh, callbacks });
  const quoteTask = (task: Task) => {
    setReference({ id: task.mergedInto ?? task.id, title: task.mergedTitle ?? task.title });
    input.current?.focus();
  };
  const { outbox, sent, adopted, uploads, handed, send, sendStarter, retry, edit } = useOutbox({
    tasks,
    draft,
    setDraft,
    attachments,
    setAttachments,
    reference,
    setReference,
    tray,
    setError,
    scroll,
    stick,
    input,
    merge,
    refresh,
    callbacks,
  });
  const { choose, retryTask, replyTo } = useReplies({
    tasks,
    choosing,
    setChoosing,
    setError,
    stick,
    merge,
    refresh,
    callbacks,
  });
  const pick = useAttachmentPicker({ attachments, setAttachments, tray, setError, handed, uploads });
  const act = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const active = tasks.filter(
    (t) =>
      !t.mergedInto && !terminal.has(t.status) && !["planning_failed", "blocked", "needs_input"].includes(t.status),
  );
  const now = useDisplayClock(tasks.some((t) => ["running", "stopping"].includes(t.status)));
  const awaiting = tasks.filter((t) => !t.mergedInto && t.status === "needs_input");
  const browserAsks = tasks.filter((t) => !t.mergedInto && !terminal.has(t.status) && t.browser?.request);
  // Keep messages chronological; anchor each live card to its latest accepted
  // supplement. Its controls and duration always use the original task.
  const progressAt = new Map<string, Task>();
  for (const task of tasks) {
    if (task.mergedInto || terminal.has(task.status)) continue;
    const anchor = tasks
      .filter((t) => t.mergedInto === task.id && ["merged", "merging", "steering"].includes(t.status))
      .reduce((latest, t) => (t.createdAt >= latest.createdAt ? t : latest), task);
    progressAt.set(anchor.id, task);
  }
  // Tasks that continue one execution session share its browser: only the latest of them shows it.
  const browserShownBy = new Map<string, string>();
  for (const t of tasks) {
    if (t.mergedInto) continue;
    const shown = tasks.find((x) => x.id === browserShownBy.get(t.conversationId));
    if (!shown || t.createdAt >= shown.createdAt) browserShownBy.set(t.conversationId, t.id);
  }
  const ownsBrowser = (t: Task) => browserShownBy.get(t.conversationId) === t.id;
  const { waiting, bubbles, showWaiting } = useNeedsYou({ tasks, scroll, stick, jumping });
  const { ratings, dislikedTask, setDislikedTask, vote } = useRatings({ setError });
  /** The answer a running task is writing, shown where its reply will be until the reply itself arrives. */
  const draftOf = (t: Task) =>
    !t.mergedInto && ["running", "stopping"].includes(t.status) ? drafts[t.conversationId]?.text || null : null;
  /** A reply being written keeps the latest in view only when it has grown, and never under the person's finger (a scroll each keystroke would fight their scrolling). */
  const followed = useRef(0);
  const keepLatest = useCallback(() => {
    const n = scroll.current;
    if (!n || !stick.current || touching.current || n.scrollHeight === followed.current) return;
    followed.current = n.scrollHeight;
    n.scrollTop = n.scrollHeight;
  }, []);
  // A scheduled check that found nothing to tell leaves no trace here; the schedule's own page still leads to it.
  const feed = tasks
    .filter((t) => !t.quiet)
    .flatMap((t) => [
      { task: t, report: false, at: t.createdAt },
      ...(!t.mergedInto && terminal.has(t.status)
        ? [{ task: t, report: true, at: t.completedAt ?? t.createdAt }]
        : draftOf(t)
          ? [{ task: t, report: true, at: Number.MAX_SAFE_INTEGER }]
          : []),
    ])
    .sort((a, b) => a.at - b.at || Number(a.report) - Number(b.report) || a.task.id.localeCompare(b.task.id));
  const renderProgress = progressRenderer({
    draftOf,
    onDetails,
    onOpenLink,
    setPreview,
    choosing,
    choose,
    ownsBrowser,
    onRevealBrowser,
    now,
    quoteTask,
    act,
  });
  return (
    <WidgetComposer.Provider value={fillComposer}>
      <section className="chat task-chat">
        {dislikedTask && <FeedbackDialog taskId={dislikedTask} onClose={() => setDislikedTask(null)} />}
        <header className="chat-head">
          <div className="chat-title">
            <h2>{i18n.feed.head.title}</h2>
            <span className={`dot ${connected ? "ok" : "warn"}`} />
            <span className="chat-sub">
              {active.length || awaiting.length ? (
                <TurnPills
                  onJump={showWaiting}
                  groups={[
                    {
                      key: "input",
                      tone: "you",
                      label: i18n.feed.head.awaitingInput(awaiting.length),
                      tasks: awaiting,
                      state: waitingLabel,
                    },
                    {
                      key: "browser",
                      tone: "you",
                      label: i18n.feed.head.awaitingBrowser(browserAsks.length),
                      tasks: browserAsks,
                      state: waitingLabel,
                    },
                    {
                      key: "ai",
                      tone: "ai",
                      label: i18n.feed.head.active(active.length - browserAsks.length),
                      tasks: active.filter((t) => !browserAsks.includes(t)),
                      state: (t) => labels[t.status] ?? t.status,
                    },
                  ]}
                />
              ) : connected ? (
                i18n.feed.head.idle
              ) : (
                i18n.feed.head.connecting
              )}
            </span>
          </div>
        </header>
        <div
          className={`chat-scroll task-feed${bubbles ? " has-needs-you" : ""}${quiet ? " quiet" : ""}`}
          ref={scroll}
          onScroll={(e) => onFeedScroll(e.currentTarget)}
          onWheel={byHand}
          onPointerDown={byHand}
          onKeyDown={byHand}
          onTouchStart={() => {
            touching.current = true;
            byHand();
          }}
          onTouchMove={byHand}
          onTouchEnd={() => {
            touching.current = false;
            byHand();
          }}
          onTouchCancel={() => {
            touching.current = false;
          }}
          aria-busy={arrival === "loading" || undefined}
        >
          {covered &&
            createPortal(
              <BootCover
                ready={arrival === "ready" || waited}
                label={i18n.common.loading}
                onDone={() => {
                  setCovered(false);
                  reportBoot();
                }}
              />,
              document.body,
            )}
          {arrival === "loading" && !covered && (
            <div className="feed-loading">
              <InlineLoading label={i18n.common.loading} />
            </div>
          )}
          {nextBefore && (
            <div className="feed-older" ref={olderTop}>
              {olderState === "failed" ? (
                <button className="ghost tiny" onClick={() => void loadOlder()}>
                  {i18n.feed.older.retry}
                </button>
              ) : (
                <span className="muted tiny">
                  {olderState === "loading" && <InlineLoading label={i18n.feed.older.loading} />}
                </span>
              )}
            </div>
          )}
          {/* Nothing here yet (a new account): the agent says hello, and a starter is sent with one tap. */}
          {!tasks.length && !outbox.length && arrival !== "loading" && (
            <div className="feed-welcome">
              <article className="msg assistant welcome-msg">
                <div className="bubble">
                  <div className="welcome-head">
                    <BrandMark size={24} />
                    <strong>{greeting ? i18n.feed.empty.titleFor(greeting) : i18n.feed.empty.title}</strong>
                  </div>
                  <p className="welcome-beta">{i18n.feed.empty.beta}</p>
                  <p>{i18n.feed.empty.body}</p>
                </div>
              </article>
              <p className="welcome-hint muted tiny">{i18n.feed.empty.hint}</p>
              {/* What it can do, one tap each: the tap sends a first task that shows it. */}
              <div className="welcome-features">
                {i18n.feed.empty.features.map((f) => (
                  <button
                    type="button"
                    key={f.title}
                    className="welcome-feature"
                    onClick={() => {
                      track("welcome_card", { kind: "feature", card: f.icon });
                      sendStarter(f.prompt);
                    }}
                  >
                    <span className="welcome-feature-icon" aria-hidden="true">
                      <NavIcon name={f.icon as NavIconName} />
                    </span>
                    <span className="welcome-feature-text">
                      <strong>{f.title}</strong>
                      <span>{f.body}</span>
                    </span>
                  </button>
                ))}
              </div>
              <div className="welcome-starters">
                {i18n.feed.empty.starters.map((s, i) => (
                  <button
                    type="button"
                    key={s.label}
                    onClick={() => {
                      track("welcome_card", { kind: "starter", card: i });
                      sendStarter(s.prompt);
                    }}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}
          {/* Same key as the reply it becomes: the finished reply takes its place without coming in again. */}
          {feed.map((entry, i) => (
            <FeedEntry
              key={entry.report ? `${entry.task.id}:report` : entry.task.id}
              entry={entry}
              i={i}
              feed={feed}
              progressAt={progressAt}
              renderProgress={renderProgress}
              draftOf={draftOf}
              keepLatest={keepLatest}
              onOpenLink={onOpenLink}
              setPreview={setPreview}
              choose={choose}
              choosing={choosing}
              replyTo={replyTo}
              ownsBrowser={ownsBrowser}
              onRevealBrowser={onRevealBrowser}
              now={now}
              retryTask={retryTask}
              quoteTask={quoteTask}
              onDetails={onDetails}
              ratings={ratings}
              vote={vote}
              adopted={adopted}
              tasks={tasks}
              debug={debug}
              setDispatchLogFor={setDispatchLogFor}
            />
          ))}
          {outbox
            .filter((o) => !tasks.some((t) => t.clientMessageId === o.id))
            .map((o) => (
              <OutgoingEntry key={o.id} o={o} setPreview={setPreview} retry={retry} edit={edit} />
            ))}
        </div>
        <div className="feed-latest-anchor">
          {waiting.length > 0 && (
            <div className="needs-you" role="group" aria-label={i18n.feed.needsYou.label}>
              {waiting.map((t) => (
                <button
                  type="button"
                  key={t.id}
                  className="needs-you-bubble"
                  onClick={() => showWaiting(t.id)}
                  aria-label={i18n.feed.needsYou.bubble(waitingLabel(t), t.title)}
                >
                  <span className="needs-you-dot" aria-hidden="true" />
                  <span className="needs-you-kind">{waitingLabel(t)}</span>
                  <span className="needs-you-title">{t.title}</span>
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className={`feed-latest${away ? " show" : ""}`}
            aria-label={i18n.feed.toLatest}
            title={i18n.feed.toLatest}
            aria-hidden={!away}
            tabIndex={away ? 0 : -1}
            onClick={toLatest}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 5v14M6 13l6 6 6-6" />
            </svg>
          </button>
        </div>
        {sent > 0 && <PushNudge key={sent} />}
        {member && (
          <QuotaNotice checkKey={String(tasks.reduce((latest, t) => Math.max(latest, t.completedAt ?? 0), 0))} />
        )}
        {notices.map((n) => (
          <div key={n.key} className={`banner${n.error ? " error" : ""}`} role="alert">
            {n.text}
            {n.onClose && <button onClick={n.onClose}>{i18n.chat.close}</button>}
          </div>
        ))}
        {error && (
          <div className="banner error" role="alert">
            {error}
            <button onClick={() => setError(null)}>{i18n.chat.close}</button>
          </div>
        )}
        <div className={`composer${draft || attachments.length || reference || uploading ? " has-content" : ""}`}>
          {reference && (
            <div className="task-reference" role="status">
              <div>
                <span className="muted tiny">{i18n.feed.reference.label}</span>
                <strong title={reference.title}>{reference.title}</strong>
              </div>
              <button
                type="button"
                className="ghost"
                aria-label={i18n.feed.reference.cancel}
                onClick={() => {
                  setReference(null);
                  input.current?.focus();
                }}
              >
                <ComposerIcon kind="close" />
              </button>
            </div>
          )}
          <ComposerAttachments
            items={attachments}
            pending={tray.pending}
            previews={tray.previews}
            onRemove={(path) => {
              setAttachments((old) => old.filter((x) => x.path !== path));
              tray.drop(path);
            }}
          />
          <textarea
            ref={input}
            rows={2}
            value={draft}
            aria-label={i18n.chat.composer.message}
            placeholder={reference ? i18n.feed.composer.placeholderReference : i18n.feed.composer.placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isSendShortcut(e)) {
                e.preventDefault();
                send();
              }
            }}
          />
          <div className="composer-row">
            <label className="file-button" onPointerDown={keepTyping} onMouseDown={keepTyping}>
              <ComposerIcon kind={uploading ? "busy" : "attach"} />
              <span className="composer-button-label">
                {uploading ? i18n.chat.composer.uploading : i18n.chat.composer.attach}
              </span>
              <input
                type="file"
                multiple
                className="file-input"
                aria-label={i18n.chat.composer.addAttachment}
                data-testid="attachment-input"
                onChange={(e) => {
                  pick(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <VoiceButton
              disabled={false}
              onError={setError}
              onText={(heard) => {
                setDraft((old) => old + (/[A-Za-z0-9]$/.test(old) && /^[A-Za-z0-9]/.test(heard) ? " " : "") + heard);
                input.current?.focus();
              }}
            />
            <span className="spacer" />
            <button
              className="primary"
              disabled={!draft.trim() && !attachments.length && !uploading}
              {...tapProps(send)}
              aria-label={i18n.chat.composer.send}
              title={`${i18n.chat.composer.send} (${SEND_SHORTCUT})`}
            >
              <ComposerIcon kind="send" />
              <span className="composer-button-label">{i18n.chat.composer.send}</span>
            </button>
          </div>
        </div>
        <PopupPresence>
          {preview && (
            <FilePreview
              path={preview}
              onClose={() => setPreview(null)}
              onOpenLink={onOpenLink}
              onOpenInBrowser={onOpenFileInBrowser}
            />
          )}
        </PopupPresence>
        <PopupPresence>
          {debug && dispatchLogFor && <DispatchLog taskId={dispatchLogFor} onClose={() => setDispatchLogFor(null)} />}
        </PopupPresence>
      </section>
    </WidgetComposer.Provider>
  );
}
