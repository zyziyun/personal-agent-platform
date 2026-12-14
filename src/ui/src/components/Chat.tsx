import { ComposerIcon, SEND_SHORTCUT, isSendShortcut, useComposerHeight } from "./ComposerControls";
import { PopupPresence } from "./PopupMotion";
import { MessageTime, useDisplayClock } from "./MessageTime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, openEventStream } from "../api";
import { saveFile } from "../saveFile";
import type { AgentEvent, Attachment, Conversation, StatusResponse } from "../types";
import {
  applyEvent,
  buildTimeline,
  childInProgress,
  cloneTimeline,
  emptyTimeline,
  removeBlock,
  segmentIsActive,
  segmentLabel,
  segmentStatusTone,
  type Block,
  type TimelineState,
  type WorkingBlock,
} from "../timeline";
import { Markdown } from "./Markdown";
import { DraftStrip } from "./DraftStrip";
import { FilePreview } from "./FilePreview";
import { FileCard } from "./FileCard";
import { ComposerAttachments, useUploadTray } from "./ComposerAttachments";
import { ShareCard } from "./ShareCard";
import { extractShareLinks } from "../shareLinks";
import { VideoEmbed } from "./VideoEmbed";
import { extractVideoLinks } from "../videoLinks";
import { extractFileRefs, attachmentRefs, embedMediaLinks } from "../fileRefs";
import { dispatchedSupplement, dispatchedTask } from "../dispatchText";
import { isPreviewableKind, isSandboxLink, workspaceFileKind } from "../sandboxLink";
import { openNativeBrowser } from "../deviceBrowser";
import { t } from "../i18n";
import { MAX_ATTACHMENTS } from "../../../common/attachments";
import { InlineLoading } from "./Brand";
import { keepTyping } from "../useKeyboardViewport";

interface Props {
  readOnly?: boolean;
  conversation: Conversation;
  status: StatusResponse | null;
  onConversationChanged: () => void;
  onStatusChanged: () => void;
  onOpenWorkspace: (path?: string) => void;
  /** Route a link to the device browser, or to the sandbox for private IPs. */
  onOpenBrowserLink: (url: string) => void;
  /** Open a workspace HTML page in full in the sandbox browser. */
  onOpenBrowserFile?: (path: string) => void;
}

const APPROVAL_LABELS: Record<string, string> = t.chat.approval.labels;

function newMessageId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `m${Date.now()}${Math.random().toString(36).slice(2)}`;
}

export function Chat({
  readOnly = false,
  conversation,
  status,
  onConversationChanged,
  onStatusChanged,
  onOpenWorkspace,
  onOpenBrowserLink,
  onOpenBrowserFile,
}: Props) {
  const [timeline, setTimeline] = useState<TimelineState>(() => emptyTimeline());
  const now = useDisplayClock();
  const [connected, setConnected] = useState(false);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const tray = useUploadTray();
  const [error, setError] = useState<string | null>(null);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  /**
   * Which activity segments the user has opened, keyed by *segment id* (not turn
   * id): a turn can own several segments now, so each one expands independently
   * and an incremental SSE update can never reset a segment the user opened.
   * History starts collapsed and only an explicit click opens one.
   */
  const [openSegments, setOpenSegments] = useState<ReadonlySet<string>>(() => new Set());
  const lastIdRef = useRef(0);
  const pendingRef = useRef<{
    clientMessageId: string;
    signature: string;
    snapshot: { text: string; attachments: Attachment[] };
  } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const stateRef = useRef<TimelineState>(timeline);
  stateRef.current = timeline;
  useComposerHeight(draftRef, draft);
  // Stream handlers must not re-run the effect (the SSE connection would drop).
  const onChangedRef = useRef(onConversationChanged);
  onChangedRef.current = onConversationChanged;
  const onStatusRef = useRef(onStatusChanged);
  onStatusRef.current = onStatusChanged;
  /** The server events behind the timeline, in order: older turns go in front and the timeline is built again. */
  const eventsRef = useRef<AgentEvent[]>([]);
  /** The first event shown while earlier ones remain to be read; null once the start is on screen. */
  const [olderBefore, setOlderBefore] = useState<number | null>(null);
  /** Until the first history arrives, the pane says it is loading instead of showing an empty conversation. */
  const [loaded, setLoaded] = useState(false);
  const conversationRef = useRef(conversation.id);
  conversationRef.current = conversation.id;
  // Load the latest turns in one go, then stream from them. Reconnects resume from the last seen event id.
  useEffect(() => {
    let disposed = false;
    let close: (() => void) | null = null;
    let retry: number | null = null;
    const controller = new AbortController();
    setTimeline(emptyTimeline());
    setConnected(false);
    setLoaded(false);
    setOlderBefore(null);
    lastIdRef.current = 0;
    eventsRef.current = [];

    const start = async () => {
      try {
        const page = await api.eventsTail(conversation.id, undefined, controller.signal);
        if (disposed) return;
        // A control plane without paging answers otherwise; the stream then replays everything.
        if (Array.isArray(page.events)) {
          eventsRef.current = page.events;
          lastIdRef.current = page.events.at(-1)?.id ?? 0;
          setTimeline(buildTimeline(page.events));
          setOlderBefore(page.more && page.events.length ? page.events[0]!.id : null);
          setLoaded(true);
        }
      } catch {
        /* the stream below replays the whole history instead */
      }
      if (!disposed) connect();
    };

    const connect = () => {
      close = openEventStream(conversation.id, lastIdRef.current, {
        onEvent: (event: AgentEvent) => {
          if (event.id <= lastIdRef.current) return;
          lastIdRef.current = event.id;
          eventsRef.current.push(event);
          setTimeline((prev) => {
            const next = cloneTimeline(prev);
            applyEvent(next, event);
            return next;
          });
          if (event.type === "turn.finished" || event.type === "turn.failed" || event.type === "turn.reconciled") {
            onChangedRef.current();
            onStatusRef.current();
          }
          // An automatic title lands as its own event; refresh the sidebar (and
          // this header) immediately instead of waiting for the next poll.
          if (event.type === "conversation.title_updated") onChangedRef.current();
        },
        onOpen: () => {
          setConnected(true);
          setLoaded(true);
        },
        onError: () => {
          setConnected(false);
          close?.();
          if (!disposed && retry === null) {
            retry = window.setTimeout(() => {
              retry = null;
              if (!disposed) connect();
            }, 2000);
          }
        },
        onRevoked: () => {
          setError(t.chat.errors.sessionExpired);
          close?.();
        },
      });
    };

    void start();
    return () => {
      disposed = true;
      controller.abort();
      if (retry !== null) window.clearTimeout(retry);
      close?.();
    };
  }, [conversation.id]);

  // Earlier turns load by themselves as the top comes near, and what was on screen stays put.
  // (Only a control plane that pages reaches this, and there the pane is read-only: no optimistic message to keep.)
  const olderTop = useRef<HTMLDivElement | null>(null);
  const loadingOlder = useRef(false);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "failed">("idle");
  /** Distance from the bottom to keep while older turns are put in front. */
  const anchorRef = useRef<number | null>(null);
  const loadOlder = useCallback(async () => {
    if (olderBefore === null || loadingOlder.current) return;
    const id = conversation.id;
    loadingOlder.current = true;
    setOlderState("loading");
    try {
      const page = await api.eventsTail(id, olderBefore);
      if (conversationRef.current !== id || !Array.isArray(page.events)) return;
      const node = scrollRef.current;
      anchorRef.current = node ? node.scrollHeight - node.scrollTop : null;
      stickRef.current = false;
      eventsRef.current = [...page.events, ...eventsRef.current];
      setTimeline(buildTimeline([...eventsRef.current]));
      setOlderBefore(page.more && page.events.length ? page.events[0]!.id : null);
      setOlderState("idle");
    } catch {
      if (conversationRef.current === id) setOlderState("failed");
    } finally {
      loadingOlder.current = false;
    }
  }, [conversation.id, olderBefore]);
  useEffect(() => {
    const node = scrollRef.current,
      top = olderTop.current;
    if (!node || !top || olderBefore === null || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadOlder();
      },
      { root: node, rootMargin: "300px 0px 0px 0px" },
    );
    observer.observe(top);
    return () => observer.disconnect();
  }, [olderBefore, loadOlder]);

  // Keep the view pinned to the newest content unless the user scrolled up; before the paint, so it never shows the top first.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    if (anchorRef.current !== null) {
      node.scrollTop = node.scrollHeight - anchorRef.current;
      anchorRef.current = null;
      return;
    }
    if (stickRef.current) node.scrollTop = node.scrollHeight;
  }, [timeline]);

  const activeTurns = status?.agent.activeTurns ?? [];
  const capacity = status?.agent.capacity ?? 1;
  const activeHere = activeTurns.length
    ? activeTurns.some((t) => t.conversationId === conversation.id)
    : status?.agent.activeConversationId === conversation.id;
  const running = activeHere || conversation.status === "running";
  const atCapacity = activeTurns.length >= capacity;
  // This conversation has nothing running, but sending now would wait: the
  // sandbox is at capacity, or a stale "running" flag has not cleared yet.
  const willQueue = !activeHere && (atCapacity || conversation.status === "running");

  const send = useCallback(async () => {
    if (busy) return;
    const text = draft.trim();
    if (!text && attachments.length === 0) return;
    setBusy(true);
    setError(null);
    // Reuse the pending id when retrying the exact same payload so a failed
    // request can never start two runs for one message.
    const signature = `${text}\u0000${attachments.map((a) => a.path).join(",")}`;
    const clientMessageId =
      pendingRef.current && pendingRef.current.signature === signature
        ? pendingRef.current.clientMessageId
        : newMessageId();
    pendingRef.current = { clientMessageId, signature, snapshot: { text, attachments } };
    try {
      // Optimistic echo so the message appears instantly.
      const optimistic: AgentEvent = {
        id: -1,
        type: "local.pending",
        turnId: null,
        createdAt: Date.now(),
        payload: { clientMessageId, text, attachments },
      };
      setTimeline((prev) => {
        const next = cloneTimeline(prev);
        applyEvent(next, optimistic);
        return next;
      });
      stickRef.current = true;
      await api.submitTurn(conversation.id, {
        text,
        clientMessageId,
        attachments,
      });
      // Only clear the composer once the server has accepted the turn.
      setDraft("");
      setAttachments([]);
      tray.clear();
      pendingRef.current = null;
      onChangedRef.current();
      onStatusRef.current();
    } catch (err) {
      // Roll the optimistic bubble back and keep the draft + identical id so the
      // user can retry safely (no duplicate execution).
      setTimeline((prev) => removeBlock(prev, `user:pending:${clientMessageId}`));
      setDraft(text);
      setAttachments(attachments);
      setError(t.chat.errors.sendFailed(err instanceof Error ? err.message : String(err)));
    } finally {
      setBusy(false);
    }
  }, [attachments, busy, conversation.id, draft]);

  const stop = useCallback(async () => {
    try {
      const result = await api.interrupt(conversation.id);
      if (!result.ok) setError(result.message);
      onStatusRef.current();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [conversation.id]);

  const respond = useCallback(async (requestId: string, decision: string, extra?: unknown) => {
    try {
      await api.respond(requestId, decision, extra);
      onStatusRef.current();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const openSandboxFile = useCallback((path: string) => {
    // Everything the console can render opens in the unified preview; only a
    // format nothing can preview falls back to a straight download.
    if (isPreviewableKind(workspaceFileKind(path)) || workspaceFileKind(path) === "text") {
      setPreviewPath(path);
      return;
    }
    const name = path.slice(path.lastIndexOf("/") + 1) || "download";
    if (saveFile(api.downloadUrl(path), name)) return;
    const anchor = document.createElement("a");
    anchor.href = api.downloadUrl(path);
    anchor.download = name;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  }, []);

  const onPickFiles = useCallback(async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const picked = Array.from(files).slice(0, MAX_ATTACHMENTS);
    setUploading(true);
    setError(picked.length < files.length ? t.chat.errors.tooManyFiles(MAX_ATTACHMENTS, picked.length) : null);
    // Upload one by one and keep every success even if a later file fails, so a
    // partial failure never discards attachments that already made it.
    const uploaded: Attachment[] = [];
    const failures: string[] = [];
    for (const item of tray.begin(picked)) {
      try {
        const stored = await api.upload(item.file);
        uploaded.push(stored);
        // Each upload joins the tray as it lands, in place of its in-progress tile.
        setAttachments((prev) => [...prev, stored]);
        tray.settle(item, stored);
      } catch (err) {
        tray.settle(item, null);
        failures.push(t.chat.errors.uploadItem(item.name, err instanceof Error ? err.message : String(err)));
      }
    }
    if (uploaded.length) pendingRef.current = null;
    if (failures.length) {
      setError(t.chat.errors.uploadFailed(failures, uploaded.length > 0));
    }
    setUploading(false);
  }, []);

  const blocks = timeline.blocks;
  const pendingApprovals = useMemo(
    () => blocks.filter((b) => b.kind === "approval" && b.status === "pending").length,
    [blocks],
  );

  return (
    <section className={`chat ${running ? "running" : ""}`}>
      <header className="chat-head">
        <div className="chat-title">
          <h2 title={conversation.title}>{conversation.title}</h2>
          <span className={`dot ${connected ? "ok" : "warn"}`} aria-hidden />
          <span className="chat-sub">
            {running ? t.chat.head.working : connected ? t.chat.head.connected : t.chat.head.reconnecting}
          </span>
        </div>
        <div className="chat-head-actions">
          {pendingApprovals > 0 && <span className="pill warn">{t.chat.head.pendingApprovals(pendingApprovals)}</span>}
          {!readOnly && (
            <button type="button" className="ghost" onClick={() => onOpenWorkspace()}>
              {t.chat.head.workspace}
            </button>
          )}
        </div>
      </header>

      <div
        className="chat-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {!loaded && blocks.length === 0 && (
          <div className="feed-loading">
            <InlineLoading label={t.common.loading} />
          </div>
        )}
        {olderBefore !== null && (
          <div className="feed-older" ref={olderTop}>
            {olderState === "failed" ? (
              <button type="button" className="ghost tiny" onClick={() => void loadOlder()}>
                {t.chat.older.retry}
              </button>
            ) : (
              <span className="muted tiny">
                {olderState === "loading" && <InlineLoading label={t.chat.older.loading} />}
              </span>
            )}
          </div>
        )}
        {loaded && blocks.length === 0 && (
          <div className="empty">
            <h3>{t.chat.empty.title}</h3>
            <p>{t.chat.empty.body}</p>
            <div className="hints">
              <button type="button" onClick={() => setDraft(t.chat.empty.hints.browser.prompt)}>
                {t.chat.empty.hints.browser.label}
              </button>
              <button type="button" onClick={() => setDraft(t.chat.empty.hints.code.prompt)}>
                {t.chat.empty.hints.code.label}
              </button>
              <button type="button" onClick={() => setDraft(t.chat.empty.hints.files.prompt)}>
                {t.chat.empty.hints.files.label}
              </button>
            </div>
          </div>
        )}

        {blocks.map((block) => (
          <BlockView
            key={block.id}
            block={block}
            now={now}
            openSegments={openSegments}
            onToggleSegment={(segmentId) =>
              setOpenSegments((prev) => {
                const next = new Set(prev);
                if (next.has(segmentId)) next.delete(segmentId);
                else next.add(segmentId);
                return next;
              })
            }
            onRespond={(requestId, decision, extra) => void respond(requestId, decision, extra)}
            onOpenWorkspace={onOpenWorkspace}
            onOpenBrowserLink={onOpenBrowserLink}
            onOpenFile={openSandboxFile}
          />
        ))}
      </div>

      {error && (
        <div className="banner error" role="alert">
          {error}
          <button type="button" onClick={() => setError(null)}>
            {t.chat.close}
          </button>
        </div>
      )}

      {!readOnly && (
        <div className={`composer${draft || attachments.length || uploading ? " has-content" : ""}`}>
          <ComposerAttachments
            items={attachments}
            pending={tray.pending}
            previews={tray.previews}
            onRemove={(path) => {
              setAttachments((prev) => prev.filter((x) => x.path !== path));
              tray.drop(path);
            }}
          />
          <textarea
            ref={draftRef}
            aria-label={t.chat.composer.message}
            value={draft}
            placeholder={t.chat.composer.placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isSendShortcut(e)) {
                e.preventDefault();
                void send();
              }
            }}
            rows={2}
          />
          <div className="composer-row">
            {/* A real <label> wrapping a visually-hidden input: clicking the label
              opens the native picker in every browser, including ones that
              refuse a programmatic click on a display:none input. The control is
              disabled while an upload or a send is in flight so picking a file
              can never race the composer being cleared on send. */}
            <label
              className={`file-button ${uploading || busy ? "disabled" : ""}`}
              aria-disabled={uploading || busy}
              onPointerDown={keepTyping}
              onMouseDown={keepTyping}
            >
              <ComposerIcon kind={uploading ? "busy" : "attach"} />
              <span className="composer-button-label">
                {uploading ? t.chat.composer.uploading : t.chat.composer.attach}
              </span>
              <input
                type="file"
                multiple
                className="file-input"
                aria-label={t.chat.composer.addAttachment}
                data-testid="attachment-input"
                disabled={uploading || busy}
                onChange={(e) => {
                  void onPickFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
            <span className="spacer" />
            {running && activeHere ? (
              <button
                type="button"
                className="danger"
                onClick={() => void stop()}
                aria-label={t.chat.composer.stop}
                title={t.chat.composer.stop}
              >
                <ComposerIcon kind="stop" />
                <span className="composer-button-label">{t.chat.composer.stop}</span>
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                aria-label={willQueue ? t.chat.composer.queueSend : t.chat.composer.send}
                title={`${willQueue ? t.chat.composer.queueSend : t.chat.composer.send} (${SEND_SHORTCUT})`}
                onClick={() => void send()}
                disabled={busy || uploading || (!draft.trim() && attachments.length === 0)}
              >
                <ComposerIcon kind={busy ? "busy" : "send"} />
                <span className="composer-button-label">
                  {willQueue ? t.chat.composer.queueSend : t.chat.composer.send}
                </span>
              </button>
            )}
          </div>
          {willQueue && <div className="queue-hint">{t.chat.composer.queueHint(capacity)}</div>}
        </div>
      )}
      <PopupPresence>
        {previewPath && (
          <FilePreview
            path={previewPath}
            onClose={() => setPreviewPath(null)}
            onOpenLink={onOpenBrowserLink}
            onOpenInBrowser={onOpenBrowserFile}
          />
        )}
      </PopupPresence>
    </section>
  );
}

/**
 * Cards for the workspace files one agent message points at, the share pages it
 * links to, and players for the YouTube and Bilibili videos it links to.
 *
 * Extraction is memoised on the message text: an incremental `stream.delta`
 * appends text, so React reconciles the existing cards (keyed by path) instead of
 * rebuilding the list — the cards never flicker or reset mid-stream. Extraction
 * itself is pure, so a delta that adds no new reference produces the same array.
 */
export function MessageFileCards({
  text,
  onOpen,
  onOpenLink,
}: {
  text: string;
  onOpen: (path: string) => void;
  onOpenLink?: (url: string) => void;
}) {
  // Embedded images, videos and audio already show inside the message; everything else gets a card.
  const refs = useMemo(
    () =>
      extractFileRefs(embedMediaLinks(text)).filter(
        (ref) => !(ref.image && (ref.kind === "image" || ref.kind === "video" || ref.kind === "audio")),
      ),
    [text],
  );
  const shares = useMemo(() => extractShareLinks(text), [text]);
  const videos = useMemo(() => extractVideoLinks(text), [text]);
  if (refs.length === 0 && shares.length === 0 && videos.length === 0) return null;
  return (
    <>
      {videos.length > 0 && (
        <div className="video-embeds" data-testid="message-videos">
          {videos.map((video) => (
            <VideoEmbed key={video.key} video={video} />
          ))}
        </div>
      )}
      {shares.length > 0 && (
        <div className="share-cards" data-testid="message-share-cards">
          {shares.map((link) => (
            <ShareCard key={link.url} link={link} onOpenLink={onOpenLink} />
          ))}
        </div>
      )}
      {refs.length > 0 && (
        <div className="file-cards" data-testid="message-file-cards">
          {refs.map((ref) => (
            <FileCard
              key={ref.path}
              path={ref.path}
              name={ref.name}
              title={ref.title}
              kind={ref.kind}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** Cards for the files attached to a user turn (uploaded or pasted paths). */
export function AttachmentCards({
  attachments,
  onOpen,
}: {
  attachments: ReadonlyArray<{ path?: string; name?: string; kind?: string }>;
  onOpen: (path: string) => void;
}) {
  const refs = useMemo(() => attachmentRefs(attachments), [attachments]);
  if (refs.length === 0) return null;
  // What the person sent reads like a chat app: pictures as pictures, other files as cards below them.
  const images = refs.filter((ref) => ref.kind === "image"),
    files = refs.filter((ref) => ref.kind !== "image");
  return (
    <div className="file-cards sent" data-testid="message-attachment-cards">
      {images.length > 0 && (
        <div className="sent-media" data-count={Math.min(images.length, 4)}>
          {images.map((ref) => (
            <FileCard
              key={ref.path}
              path={ref.path}
              name={ref.name}
              title={ref.title}
              kind={ref.kind}
              onOpen={onOpen}
              media
            />
          ))}
        </div>
      )}
      {files.map((ref) => (
        <FileCard key={ref.path} path={ref.path} name={ref.name} title={ref.title} kind={ref.kind} onOpen={onOpen} />
      ))}
    </div>
  );
}

/**
 * A user message. One the main session dispatched to an execution session shows
 * the task the person wrote, and a supplement steered into a running turn shows
 * what they added; the executor's full brief opens on request.
 */
function UserText({ text }: { text: string }) {
  const task = useMemo(() => dispatchedTask(text), [text]);
  const supplement = useMemo(() => (task ? null : dispatchedSupplement(text)), [task, text]);
  const [full, setFull] = useState(false);
  const shown = task ?? supplement;
  if (!shown) return <div className="plain">{text}</div>;
  return (
    <div className="dispatch-text">
      <span className="dispatch-label">{supplement ? t.chat.userText.supplementLabel : t.chat.userText.label}</span>
      <div className="plain">{full ? text : shown}</div>
      <button
        type="button"
        className="link tiny dispatch-toggle"
        aria-expanded={full}
        onClick={() => setFull((v) => !v)}
      >
        {full
          ? supplement
            ? t.chat.userText.supplementCollapse
            : t.chat.userText.collapse
          : t.chat.userText.expand(text.length)}
      </button>
    </div>
  );
}

function BlockView({
  block,
  now,
  openSegments,
  onToggleSegment,
  onRespond,
  onOpenWorkspace,
  onOpenBrowserLink,
  onOpenFile,
}: {
  block: Block;
  now: number;
  openSegments: ReadonlySet<string>;
  onToggleSegment: (segmentId: string) => void;
  onRespond: (requestId: string, decision: string, extra?: unknown) => void;
  onOpenWorkspace: (path?: string) => void;
  onOpenBrowserLink: (url: string) => void;
  onOpenFile: (path: string) => void;
}) {
  if (block.kind === "user") {
    return (
      <article className="msg user">
        <div className="bubble">
          {block.text && <UserText text={block.text} />}
          {block.attachments.length > 0 && <AttachmentCards attachments={block.attachments} onOpen={onOpenFile} />}
          <div className="message-meta">
            <MessageTime at={block.createdAt} now={now} />
          </div>
        </div>
      </article>
    );
  }

  if (block.kind === "drafts") return <DraftStrip paths={block.paths} onOpen={onOpenFile} />;

  if (block.kind === "assistant") {
    // Defensive fallback for stored or abnormal history: an assistant block
    // with no text at all would render an empty bubble, and a zero-width
    // streaming caret would wrongly steal the bottom slot from the live
    // activity row. The reducer never creates such a block (creation is lazy);
    // this only keeps a blank bubble or bare caret off screen if one ever
    // reaches the view.
    if (!block.text.trim()) return null;
    return (
      <article className="msg assistant">
        <div className="bubble">
          <Markdown source={block.text} onOpenLink={onOpenBrowserLink} onOpenFile={onOpenFile} />
          <MessageFileCards text={block.text} onOpen={onOpenFile} onOpenLink={onOpenBrowserLink} />
          {block.streaming && <span className="caret" aria-hidden />}
          <div className="message-meta">
            <MessageTime at={block.createdAt} now={now} />
          </div>
        </div>
      </article>
    );
  }

  if (block.kind === "reasoning") {
    return (
      <details className="reasoning">
        <summary>
          {t.chat.reasoning.summary}
          {block.streaming ? t.chat.reasoning.inProgress : ""}
        </summary>
        <pre>{block.text}</pre>
      </details>
    );
  }

  if (block.kind === "tool") {
    return <ToolCard block={block} />;
  }

  if (block.kind === "working") {
    return <WorkingGroup block={block} open={openSegments.has(block.id)} onToggle={() => onToggleSegment(block.id)} />;
  }

  if (block.kind === "approval") {
    return <ApprovalCard block={block} onRespond={onRespond} onOpenLink={onOpenBrowserLink} />;
  }

  const status = block as Extract<Block, { kind: "status" }>;
  return (
    <div className={`status-line ${status.level}`}>
      {status.text}
      {(status.browser || status.text.includes("浏览器")) && ( // i18n-exempt: older notices and executor/server text not yet carrying a code
        <button type="button" className="link" onClick={() => onOpenWorkspace()}>
          {t.chat.openWorkspace}
        </button>
      )}
    </div>
  );
}
/**
 * One tool call inside a Working group: the existing compact tool summary.
 * `inProgress` comes from the owning turn's lifecycle, so a tool left without an
 * `item/completed` stops looking active once the turn ends; its real recorded
 * status and output are untouched.
 */
function ToolCard({ block, inProgress }: { block: Extract<Block, { kind: "tool" }>; inProgress?: boolean }) {
  const running = block.status === "running" && inProgress !== false;
  const shown = running ? "running" : block.status === "running" ? "done" : block.status;
  return (
    <details className={`tool ${shown}`} open={running}>
      <summary>
        <span className={`dot ${running ? "warn" : block.status === "error" ? "error" : "ok"}`} aria-hidden />
        <span className="tool-title">{block.title}</span>
        {block.detail && <span className="tool-detail">{block.detail}</span>}
      </summary>
      {block.output ? <pre>{block.output}</pre> : <pre className="muted">{t.chat.tool.noOutput}</pre>}
    </details>
  );
}

/**
 * One continuous run of activity inside a turn. Tools and reasoning summaries
 * live inside; the header states the run's own status and
 * animates only while this run is the turn's live one — a run closed by later
 * prose keeps its place and never animates again. It is a real button, so it is
 * reachable and toggleable from the keyboard, with `aria-expanded` reflecting the
 * state of *this* segment only.
 */
function WorkingGroup({ block, open, onToggle }: { block: WorkingBlock; open: boolean; onToggle: () => void }) {
  const toolCount = block.children.filter((c) => c.kind === "tool").length;
  const reasoningCount = block.children.length - toolCount;
  const label = segmentLabel(block, toolCount);
  const active = segmentIsActive(block);
  const tone = segmentStatusTone(block);
  const emptyHint =
    block.status === "running"
      ? t.chat.working.running
      : block.status === "stopping"
        ? t.chat.working.stopping
        : block.status === "queued"
          ? t.chat.working.queued
          : t.chat.working.nothing;
  // The label already counts the tools ("执行了 3 项操作"), and a summary-only
  // history row already says "思考摘要". So the meta only adds what the label
  // leaves out: the summary count beside a tool count, or the live row's own
  // hint before anything has arrived. Nothing is shown when the label already
  // says everything there is to say — never a duplicated count.
  const meta =
    toolCount > 0 && reasoningCount > 0
      ? t.chat.working.summaryCount(reasoningCount)
      : active && block.children.length === 0
        ? t.chat.working.toolsAndSummaries
        : "";
  // History rows read as neutral marks, not the amber in-progress dot; a real
  // error still flags loudly.
  const dotClass = tone === "active" ? "warn" : tone === "error" ? "error" : "idle";
  // Stable per segment, so two segments in one turn never share a body id.
  const bodyId = `working-body-${block.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
  return (
    <article className={`working ${block.status}${active ? " active" : ""}${block.closed ? " closed" : ""}`}>
      <button type="button" className="working-head" aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
        {active && <span className="working-sweep" aria-hidden />}
        <span className={`dot ${dotClass}`} aria-hidden />
        <span className="working-label">{label}</span>
        {meta && <span className="working-meta">{meta}</span>}
        <span className="working-caret" aria-hidden>
          {open ? "⌃" : "⌄"}
        </span>
      </button>
      {open && (
        <div className="working-body" id={bodyId}>
          {/* A run that has started but has no tool or summary yet still gets an
              honest, content-free line — never a fabricated summary. */}
          {block.children.length === 0 && <div className="working-empty">{emptyHint}</div>}
          {block.children.map((child) => {
            const inProgress = childInProgress(block, child);
            return child.kind === "tool" ? (
              <ToolCard key={child.id} block={child} inProgress={inProgress} />
            ) : (
              <details className="reasoning" key={child.id}>
                <summary>
                  {t.chat.reasoning.summary}
                  {inProgress ? t.chat.reasoning.inProgress : ""}
                </summary>
                <pre>{child.text}</pre>
              </details>
            );
          })}
        </div>
      )}
    </article>
  );
}

interface QuestionOption {
  label?: string;
  description?: string;
}

interface Question {
  id: string;
  header?: string;
  question?: string;
  options?: QuestionOption[] | null;
  isOther?: boolean;
  isSecret?: boolean;
}

function ApprovalCard({
  block,
  onRespond,
  onOpenLink,
}: {
  block: Extract<Block, { kind: "approval" }>;
  onRespond: (requestId: string, decision: string, extra?: unknown) => void;
  onOpenLink: (url: string) => void;
}) {
  const params = block.payload as Record<string, unknown>;
  const resolved = block.status === "resolved";
  const decisionLabel =
    block.decision === "expired" ? t.chat.approval.expired : t.chat.approval.handled(String(block.decision));

  // ---- request_user_input: render the questions and send an answers map ----
  const questions = Array.isArray(params.questions) ? (params.questions as Question[]) : [];
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});

  // ---- MCP elicitation (form mode): render the requested JSON schema ----
  const elicitationSchema = (params.requestedSchema ?? null) as {
    properties?: Record<
      string,
      { type?: string; title?: string; description?: string; enum?: string[]; items?: { enum?: string[] } }
    >;
    required?: string[];
  } | null;
  const [form, setForm] = useState<Record<string, unknown>>({});
  const elicitationUrl = typeof params.url === "string" ? params.url : null;

  const permissions = (params.permissions ?? null) as Record<string, unknown> | null;
  const command = typeof params.command === "string" ? params.command : null;
  const reason = typeof params.reason === "string" ? params.reason : null;
  const changedPaths = Array.isArray(params.changes)
    ? (params.changes as Array<Record<string, unknown>>).map((c) => String(c.path ?? c.kind ?? "")).filter(Boolean)
    : [];

  const submitAnswers = () => {
    const payload: Record<string, { answers: string[] }> = {};
    for (const question of questions) {
      const selected = answers[question.id] ?? [];
      const extra = freeText[question.id]?.trim();
      payload[question.id] = { answers: extra ? [...selected, extra] : selected };
    }
    onRespond(block.requestId, "accept", { answers: payload });
  };

  return (
    <div className={`approval ${block.status}`}>
      <div className="approval-head">
        <strong>{APPROVAL_LABELS[block.method] ?? block.method}</strong>
        {resolved && <span className="pill">{decisionLabel}</span>}
      </div>

      {command && <pre>{command}</pre>}
      {changedPaths.length > 0 && (
        <ul className="paths">
          {changedPaths.map((p) => (
            <li key={p}>
              <code>{p}</code>
            </li>
          ))}
        </ul>
      )}
      {reason && <p className="muted">{reason}</p>}

      {!resolved && questions.length > 0 && (
        <div className="question-list">
          {questions.map((question) => (
            <fieldset key={question.id}>
              <legend>{question.header || question.question}</legend>
              {question.header && question.question && <p className="muted">{question.question}</p>}
              {(question.options ?? []).map((option) => {
                const label = option.label ?? "";
                const selected = (answers[question.id] ?? []).includes(label);
                return (
                  <label key={label} className="option">
                    <input
                      type="checkbox"
                      checked={selected}
                      onChange={(e) => {
                        const current = answers[question.id] ?? [];
                        const next = e.target.checked ? [...current, label] : current.filter((v) => v !== label);
                        setAnswers({ ...answers, [question.id]: next });
                      }}
                    />
                    <span>
                      {label}
                      {option.description && <span className="muted"> · {option.description}</span>}
                    </span>
                  </label>
                );
              })}
              {(question.isOther || !question.options || question.options.length === 0) && (
                <input
                  type={question.isSecret ? "password" : "text"}
                  placeholder={t.chat.approval.manualInput}
                  value={freeText[question.id] ?? ""}
                  onChange={(e) => setFreeText({ ...freeText, [question.id]: e.target.value })}
                />
              )}
            </fieldset>
          ))}
          <div className="approval-actions">
            <button type="button" className="primary" onClick={submitAnswers}>
              {t.chat.approval.submit}
            </button>
            <button type="button" className="danger" onClick={() => onRespond(block.requestId, "cancel")}>
              {t.chat.approval.cancel}
            </button>
          </div>
        </div>
      )}

      {!resolved && questions.length === 0 && elicitationSchema && (
        <div className="question-list">
          {typeof params.message === "string" && <p>{params.message}</p>}
          {Object.entries(elicitationSchema.properties ?? {}).map(([key, prop]) => {
            const label = prop.title ?? key;
            const value = form[key];
            if (Array.isArray(prop.enum)) {
              return (
                <label key={key} className="field">
                  <span>{label}</span>
                  <select value={String(value ?? "")} onChange={(e) => setForm({ ...form, [key]: e.target.value })}>
                    <option value="">{t.chat.approval.choose}</option>
                    {prop.enum.map((option) => (
                      <option key={option} value={option}>
                        {option}
                      </option>
                    ))}
                  </select>
                  {prop.description && <span className="muted tiny">{prop.description}</span>}
                </label>
              );
            }
            if (prop.type === "boolean") {
              return (
                <label key={key} className="option">
                  <input
                    type="checkbox"
                    checked={Boolean(value)}
                    onChange={(e) => setForm({ ...form, [key]: e.target.checked })}
                  />
                  <span>{label}</span>
                </label>
              );
            }
            return (
              <label key={key} className="field">
                <span>{label}</span>
                <input
                  type={prop.type === "number" || prop.type === "integer" ? "number" : "text"}
                  value={String(value ?? "")}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      [key]:
                        prop.type === "number" || prop.type === "integer" ? Number(e.target.value) : e.target.value,
                    })
                  }
                />
                {prop.description && <span className="muted tiny">{prop.description}</span>}
              </label>
            );
          })}
          <div className="approval-actions">
            <button
              type="button"
              className="primary"
              onClick={() => onRespond(block.requestId, "accept", { content: form })}
            >
              {t.chat.approval.submit}
            </button>
            <button type="button" className="ghost" onClick={() => onRespond(block.requestId, "decline")}>
              {t.chat.approval.decline}
            </button>
          </div>
        </div>
      )}

      {!resolved && elicitationUrl && (
        <div className="approval-actions">
          <a
            className="link"
            href={elicitationUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (isSandboxLink(elicitationUrl)) {
                event.preventDefault();
                onOpenLink(elicitationUrl);
              } else if (openNativeBrowser(elicitationUrl)) event.preventDefault();
            }}
          >
            {t.chat.approval.openAuthPage}
          </a>
          <button type="button" className="primary" onClick={() => onRespond(block.requestId, "accept")}>
            {t.chat.approval.authDone}
          </button>
          <button type="button" className="ghost" onClick={() => onRespond(block.requestId, "decline")}>
            {t.chat.approval.decline}
          </button>
        </div>
      )}

      {!resolved && permissions && questions.length === 0 && !elicitationSchema && !elicitationUrl && (
        <div className="question-list">
          <p className="muted">{t.chat.approval.permissionsIntro}</p>
          <pre>{JSON.stringify(permissions, null, 2)}</pre>
          <div className="approval-actions">
            <button
              type="button"
              className="primary"
              onClick={() => onRespond(block.requestId, "accept", { permissions })}
            >
              {t.chat.approval.allowTurn}
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => onRespond(block.requestId, "acceptForSession", { permissions })}
            >
              {t.chat.approval.allowSession}
            </button>
            <button type="button" className="ghost" onClick={() => onRespond(block.requestId, "decline")}>
              {t.chat.approval.decline}
            </button>
          </div>
        </div>
      )}

      {!resolved && questions.length === 0 && !elicitationSchema && !elicitationUrl && !permissions && (
        <div className="approval-actions">
          <button type="button" className="primary" onClick={() => onRespond(block.requestId, "accept")}>
            {t.chat.approval.allow}
          </button>
          <button type="button" className="ghost" onClick={() => onRespond(block.requestId, "acceptForSession")}>
            {t.chat.approval.allowSession}
          </button>
          <button type="button" className="ghost" onClick={() => onRespond(block.requestId, "decline")}>
            {t.chat.approval.decline}
          </button>
          <button type="button" className="danger" onClick={() => onRespond(block.requestId, "cancel")}>
            {t.chat.approval.abortTurn}
          </button>
        </div>
      )}
    </div>
  );
}
