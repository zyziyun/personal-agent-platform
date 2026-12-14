import { FeedbackDialog } from "./Support";
import { BootCover, BrandMark, InlineLoading, LoadingMark } from "./Brand";
import { NavIcon, type NavIconName } from "./NavIcon";
import { createPortal } from "react-dom";
import { ComposerIcon, SEND_SHORTCUT, isSendShortcut, useComposerHeight } from "./ComposerControls";
import { PopupPresence } from "./PopupMotion";
import { MessageTime, TaskDuration, useDisplayClock } from "./MessageTime";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, openEventStream } from "../api";
import { track } from "../analytics";
import type { Attachment, Task } from "../types";
import { AttachmentCards, MessageFileCards } from "./Chat";
import { DispatchLog } from "./DispatchLog";
import { Markdown } from "./Markdown";
import { WidgetComposer } from "./WidgetCard";
import { ChoiceList } from "./ChoiceList";
import { FilePreview } from "./FilePreview";
import { TaskBrowser } from "./TaskBrowser";
import { VaultPrompt } from "./VaultPrompt";
import { TaskPhone } from "./TaskPhone";
import { TaskUserBrowser } from "./TaskUserBrowser";
import { MessagePreview } from "./MessagePreview";
import { DraftReply } from "./DraftReply";
import { nextDraft, type Draft } from "../draftText";
import { ComposerAttachments, releasePreviews, useUploadTray, type PendingUpload } from "./ComposerAttachments";
import { TurnPills } from "./TurnPills";
import { FormCard } from "./FormCard";
import { VoiceButton } from "./VoiceInput";
import { PushNudge } from "./PushSettings";
import { bootStep, reportBoot } from "../bootTiming";
import { QuotaNotice } from "./QuotaNotice";
import type { TaskFeed } from "../taskStatus";
import { t as i18n } from "../i18n";
import { MAX_ATTACHMENTS } from "../../../common/attachments";
import { keepTyping } from "../useKeyboardViewport";
import { tapProps } from "../tap";
import { haptic, type Haptic } from "../haptics";

/** A thumb up, or down: the votes on a reply. */
function ThumbIcon({ down }: { down: boolean }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={down ? { transform: "rotate(180deg)" } : undefined}
    >
      <path d="M7 10v12" />
      <path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />
    </svg>
  );
}
const terminal = new Set(["completed", "failed", "interrupted", "unknown"]);
/** Whose move it is: the person's (amber), the AI's (indigo), or stuck on an error (red). */
function turnOf(t: Task): "you" | "ai" | "err" {
  if (t.approvals || t.browser?.request || t.status === "needs_input" || t.status === "blocked") return "you";
  if (["planning_failed", "merge_failed", "merge_unknown", "failed", "unknown"].includes(t.status)) return "err";
  return "ai";
}
/** What a task waiting for the person wants, in a word or two. */
function waitingLabel(t: Task): string {
  if (t.approvals) return i18n.feed.waiting.approvals;
  if (t.browser?.request) return i18n.feed.waiting.browser;
  return t.status === "blocked" ? i18n.feed.waiting.blocked : i18n.feed.waiting.input;
}
const labels: Record<string, string> = i18n.feed.status;
/** A message shown the moment it is sent, until the server's task takes its place. */
interface Outgoing {
  id: string;
  text: string;
  reference: { id: string; title: string } | null;
  attachments: Attachment[];
  /** Files still uploading when it was sent; their previews show meanwhile. */
  uploads: PendingUpload[];
  state: "sending" | "failed";
  error?: string;
}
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
  useEffect(() => {
    if (scroll.current && stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [tasks]);
  // A phone keyboard, or the composer growing on focus, resizes the feed without scrolling it: keep the
  // latest message in view, or, while older ones are being read, the bottom edge of what was on screen.
  const edge = useRef(0);
  const height = useRef(0);
  // Another view hides the feed (zero height, scroll reset): keep where it was, and put it back on return.
  const hidden = useRef(false);
  const refit = (n: HTMLDivElement) => {
    if (!n.clientHeight) {
      hidden.current = true;
      return;
    }
    if (n.clientHeight === height.current && !hidden.current) return;
    hidden.current = false;
    height.current = n.clientHeight;
    n.scrollTop = stick.current ? n.scrollHeight : edge.current - n.clientHeight;
    edge.current = n.scrollTop + n.clientHeight;
  };
  // More than a screen above the latest message: offer the way back.
  const [away, setAway] = useState(false);
  /** A jump to a card is under way: its first scroll steps are still near the bottom and must not stick the feed there again. */
  const jumping = useRef(false);
  /** The person is scrolling the feed (a finger on it, or a wheel, scrollbar or key just now): what they do wins over following the latest. */
  const touching = useRef(false);
  const scrolledAt = useRef(0);
  const lastTop = useRef(0);
  const byHand = () => {
    scrolledAt.current = Date.now();
  };
  const onFeedScroll = (n: HTMLDivElement) => {
    // WebKit fires the resize's own scroll event before the observer runs: settle the resize first.
    if (!n.clientHeight) return;
    if (height.current || hidden.current) refit(n);
    // Any move up by the person leaves the bottom, however small; back near the bottom it follows again.
    const up = n.scrollTop < lastTop.current && (touching.current || Date.now() - scrolledAt.current < 300);
    lastTop.current = n.scrollTop;
    if (!jumping.current) stick.current = !up && n.scrollHeight - n.scrollTop - n.clientHeight < 80;
    edge.current = n.scrollTop + n.clientHeight;
    setAway(n.scrollHeight - n.scrollTop - n.clientHeight > n.clientHeight);
  };
  const toLatest = () => {
    const n = scroll.current;
    if (!n) return;
    stick.current = true;
    n.scrollTo({
      top: n.scrollHeight,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  useEffect(() => {
    const n = scroll.current;
    if (!n || typeof ResizeObserver !== "function") return;
    height.current = n.clientHeight;
    edge.current = n.scrollTop + n.clientHeight;
    const observer = new ResizeObserver(() => refit(n));
    observer.observe(n);
    return () => observer.disconnect();
  }, []);
  // Older tasks load on their own as the top of the feed comes near, and what was on screen stays put.
  const olderTop = useRef<HTMLDivElement>(null);
  const loadingOlder = useRef(false);
  const [olderState, setOlderState] = useState<"idle" | "loading" | "failed">("idle");
  const anchor = useRef<{ el: Element; top: number } | null>(null);
  /**
   * What is being read: the topmost feed item still on screen, and where it is. Older tasks do not only go in
   * at the very top (an old task that finished late has its reply sorted among newer ones), so it is this item,
   * not the first one, that must stay where it was. Items from before the page being loaded (`frontier`) are
   * left out: unfinished tasks of any age come with the first page and sit at the very top, the older page goes
   * in below them, and held by them the view stayed at the top and loaded page after page.
   */
  const readingAnchor = (n: HTMLDivElement, frontier: number) => {
    const top = n.getBoundingClientRect().top;
    for (const el of n.querySelectorAll<HTMLElement>("[data-task-id]")) {
      if (Number(el.dataset.at) < frontier) continue;
      const box = el.getBoundingClientRect();
      if (box.bottom > top + 1) return { el, top: box.top };
    }
    return null;
  };
  const loadOlder = useCallback(async () => {
    if (!nextBefore || loadingOlder.current) return;
    loadingOlder.current = true;
    setOlderState("loading");
    try {
      const d = await api.main(nextBefore);
      anchor.current = scroll.current ? readingAnchor(scroll.current, nextBefore) : null;
      stick.current = false;
      merge(d.tasks);
      setNextBefore(d.nextBefore);
      setOlderState("idle");
    } catch (err) {
      setOlderState("failed");
      if ((err as { status?: number }).status === 401) callbacks.current.onExpired();
    } finally {
      loadingOlder.current = false;
    }
  }, [nextBefore, merge]);
  useLayoutEffect(() => {
    const n = scroll.current,
      a = anchor.current;
    if (!n || !a) return;
    anchor.current = null;
    if (!a.el.isConnected) return;
    // Zero where the browser already kept it in place (scroll anchoring); otherwise the whole shift.
    const shift = a.el.getBoundingClientRect().top - a.top;
    if (Math.abs(shift) < 1) return;
    // A touch fling carries on over a scrollTop set from script (WebKit) and would land among the older
    // tasks: pausing the scroll for a frame ends the fling so the correction holds. Only where the
    // scrollbar takes no room, so hiding it changes no line widths.
    const overlay = n.offsetWidth === n.clientWidth;
    if (overlay) n.style.overflowY = "hidden";
    n.scrollTop += shift;
    if (overlay)
      requestAnimationFrame(() => {
        n.style.overflowY = "";
      });
  }, [tasks]);
  useEffect(() => {
    const n = scroll.current,
      top = olderTop.current;
    if (!n || !top || !nextBefore || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadOlder();
      },
      { root: n, rootMargin: "300px 0px 0px 0px" },
    );
    observer.observe(top);
    return () => observer.disconnect();
  }, [nextBefore, loadOlder]);
  const runningIds = tasks
    .filter((t) => ["running", "queued"].includes(t.status))
    .map((t) => t.conversationId)
    .sort()
    .join(",");
  /** The final answer each execution conversation is writing, followed on its event stream: the feed shows it as it is written. */
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  useEffect(() => {
    const closes = runningIds
      .split(",")
      .filter(Boolean)
      .map((id) => {
        let live = false;
        // The stream replays from the beginning, which rebuilds the answer in progress.
        setDrafts((old) => {
          if (!(id in old)) return old;
          const next = { ...old };
          delete next[id];
          return next;
        });
        return openEventStream(id, 0, {
          onOpen: () => {
            live = true;
          },
          onError: () => {
            live = false;
          },
          onRevoked: () => callbacks.current.onExpired(),
          onEvent: (event) => {
            if (
              live &&
              ["turn.finished", "turn.failed", "approval.requested", "approval.resolved"].includes(event.type)
            )
              void refresh();
            setDrafts((old) => {
              const draft = nextDraft(old[id] ?? null, event);
              return draft === (old[id] ?? null) ? old : { ...old, [id]: draft };
            });
          },
        });
      });
    return () => closes.forEach((close) => close());
  }, [runningIds, refresh]);
  const quoteTask = (task: Task) => {
    setReference({ id: task.mergedInto ?? task.id, title: task.mergedTitle ?? task.title });
    input.current?.focus();
  };
  /**
   * Sent messages show at once, before the server has them: each waits for its own uploads
   * (attachments still uploading go with it), then is submitted in the order it was sent.
   * Its id is the idempotency key, so a retry never makes a second task. The task that
   * arrives takes its place without rising in again.
   */
  const [outbox, setOutbox] = useState<Outgoing[]>([]);
  const outboxNow = useRef<Outgoing[]>([]);
  const setOutboxNow = (next: (old: Outgoing[]) => Outgoing[]) => {
    outboxNow.current = next(outboxNow.current);
    setOutbox(outboxNow.current);
  };
  const sending = useRef<Promise<unknown>>(Promise.resolve());
  /** Messages that went through on this page: each is a moment to offer phone notifications. */
  const [sent, setSent] = useState(0);
  const adopted = useRef(new Set<string>());
  /** Uploads by tray item: a message sent before they finish waits for them. */
  const uploads = useRef(new Map<string, Promise<Attachment | null>>());
  const handed = useRef(new Set<string>());
  useEffect(
    () => () => {
      for (const o of outboxNow.current) releasePreviews(o.uploads);
    },
    [],
  );
  const deliver = async (id: string) => {
    const o = outboxNow.current.find((x) => x.id === id);
    if (!o) return;
    const results = await Promise.all(
      o.uploads.map((u) =>
        (uploads.current.get(u.id) ?? Promise.resolve(null)).then(
          (a) =>
            a ??
            api.upload(u.file).then(
              (r) => {
                uploads.current.set(u.id, Promise.resolve(r));
                return r;
              },
              () => null,
            ),
        ),
      ),
    );
    const failed = o.uploads.filter((_, i) => !results[i]);
    if (failed.length) {
      setOutboxNow((old) =>
        old.map((x) =>
          x.id === id
            ? {
                ...x,
                state: "failed",
                error: i18n.feed.errors.notUploaded(failed.map((f) => f.name).join(i18n.chat.listSeparator)),
              }
            : x,
        ),
      );
      return;
    }
    try {
      const { task } = await api.submitTask({
        text: o.text,
        attachments: [...o.attachments, ...(results as Attachment[])],
        relatedTaskId: o.reference?.id ?? null,
        clientMessageId: id,
      });
      adopted.current.add(task.id);
      setSent((n) => n + 1);
      stick.current = true;
      merge([task]);
      setOutboxNow((old) => old.filter((x) => x.id !== id));
      releasePreviews(o.uploads);
      for (const u of o.uploads) uploads.current.delete(u.id);
      void refresh();
    } catch (err) {
      if ((err as { status?: number }).status === 401) callbacks.current.onExpired();
      setOutboxNow((old) =>
        old.map((x) =>
          x.id === id ? { ...x, state: "failed", error: err instanceof Error ? err.message : String(err) } : x,
        ),
      );
    }
  };
  const queue = (id: string) => {
    sending.current = sending.current.then(() => deliver(id));
  };
  // A message just sent is the latest one: keep it in view.
  useEffect(() => {
    if (scroll.current && stick.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [outbox]);
  // The poll can bring a sent message's task before its own answer does: it takes the place just the same.
  for (const t of tasks)
    if (t.clientMessageId && outbox.some((o) => o.id === t.clientMessageId)) adopted.current.add(t.id);
  const send = () => {
    const text = draft.trim();
    if (!text && !attachments.length && !tray.pending.length) return;
    const taken = tray.handOff();
    for (const u of taken) handed.current.add(u.id);
    const message: Outgoing = {
      id: crypto.randomUUID(),
      text,
      reference,
      attachments,
      uploads: taken,
      state: "sending",
    };
    setOutboxNow((old) => [...old, message]);
    setDraft("");
    setReference(null);
    setAttachments([]);
    tray.clear();
    setError(null);
    stick.current = true;
    queue(message.id);
    haptic("tap");
    // A computer keeps typing; a phone puts its keyboard away, as before (an open composer that
    // collapses on the next tap would move the feed under the finger).
    if (matchMedia("(pointer: fine)").matches) input.current?.focus();
    else input.current?.blur();
  };
  /** A welcome starter goes out at once as its own message; the composer's draft is left alone. */
  const sendStarter = (text: string) => {
    const message: Outgoing = {
      id: crypto.randomUUID(),
      text,
      reference: null,
      attachments: [],
      uploads: [],
      state: "sending",
    };
    setOutboxNow((old) => [...old, message]);
    setError(null);
    stick.current = true;
    queue(message.id);
  };
  const retry = (id: string) => {
    setOutboxNow((old) => old.map((x) => (x.id === id ? { ...x, state: "sending", error: undefined } : x)));
    queue(id);
  };
  /** Back into the composer to change it: its text, reference and what was uploaded. */
  const edit = (id: string) => {
    const o = outboxNow.current.find((x) => x.id === id);
    if (!o) return;
    setOutboxNow((old) => old.filter((x) => x.id !== id));
    void Promise.all(o.uploads.map((u) => uploads.current.get(u.id) ?? Promise.resolve(null))).then((done) => {
      setAttachments((old) => [...old, ...o.attachments, ...done.filter((a): a is Attachment => !!a)]);
      releasePreviews(o.uploads);
    });
    setDraft((old) => (old ? `${o.text}\n${old}` : o.text));
    if (o.reference) setReference(o.reference);
    input.current?.focus();
  };
  /**
   * A tapped answer: sent as the reply to that task, without touching the draft.
   * The same tap (same task revision and answer) is never sent twice.
   */
  const choose = async (t: Task, option: string) => {
    // Keyed by revision: once the task moves on (or asks again), its old tap no longer counts.
    const key = `${t.id}:${t.revision}`;
    if (choosing[key]) return;
    setChoosing((old) => ({ ...old, [key]: option }));
    setError(null);
    try {
      const { task } = await api.submitTask({
        text: option,
        attachments: [],
        relatedTaskId: t.id,
        clientMessageId: `choice:${key}:${option}`,
      });
      stick.current = true;
      merge([task]);
      void refresh();
    } catch (err) {
      setChoosing((old) => {
        const next = { ...old };
        delete next[key];
        return next;
      });
      setError(i18n.feed.errors.retry(err instanceof Error ? err.message : String(err)));
    }
  };
  /**
   * Retry a failed task: the same request and attachments again, as a follow-up of the failed
   * one so it carries on from where it stopped. One tap per task revision makes one task.
   */
  const retryTask = async (t: Task) => {
    const key = `${t.id}:${t.revision}`;
    if (choosing[key]) return;
    setChoosing((old) => ({ ...old, [key]: t.text }));
    setError(null);
    try {
      const { task } = await api.submitTask({
        text: t.text,
        attachments: t.attachments,
        relatedTaskId: t.id,
        clientMessageId: `retry:${key}`,
      });
      stick.current = true;
      merge([task]);
      void refresh();
    } catch (err) {
      setChoosing((old) => {
        const next = { ...old };
        delete next[key];
        return next;
      });
      if ((err as { status?: number }).status === 401) callbacks.current.onExpired();
      setError(i18n.feed.errors.retry(err instanceof Error ? err.message : String(err)));
    }
  };
  /** The reply a finished task got after it asked, if any: its answers are then closed. */
  const replyTo = (t: Task) =>
    tasks.find(
      (x) =>
        x.id !== t.id &&
        (x.relatedTaskId === t.id || x.mergedInto === t.id) &&
        x.createdAt >= (t.completedAt ?? t.createdAt),
    );
  /** Uploads one after another; a file still uploading when its message is sent goes with that message. */
  const uploadChain = useRef<Promise<unknown>>(Promise.resolve());
  const pick = (files: FileList | null) => {
    if (!files) return;
    setError(null);
    // More than a message can carry: the first ones go in, and the person is told the rest did not.
    const taken = [...files].slice(0, Math.max(0, MAX_ATTACHMENTS - attachments.length - tray.pending.length));
    if (taken.length < files.length) setError(i18n.feed.errors.tooManyFiles(MAX_ATTACHMENTS, taken.length));
    for (const item of tray.begin(taken)) {
      // One left in the composer is an ordinary attachment from here on; only one a message took is waited for.
      const done = uploadChain.current
        .then(() => api.upload(item.file))
        .then(
          (a) => {
            if (!handed.current.has(item.id)) {
              setAttachments((old) => [...old, a]);
              uploads.current.delete(item.id);
            }
            tray.settle(item, a);
            return a as Attachment | null;
          },
          (err) => {
            tray.settle(item, null);
            if (!handed.current.has(item.id)) {
              setError(
                i18n.feed.errors.upload(item.name, err instanceof Error ? err.message : i18n.feed.errors.uploadFailed),
              );
              uploads.current.delete(item.id);
            }
            return null;
          },
        );
      uploadChain.current = done;
      uploads.current.set(item.id, done);
    }
  };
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
  // Tasks waiting for the person whose card is not on screen: a bubble above the composer leads to each.
  const needsYou = tasks.filter((t) => !t.mergedInto && !terminal.has(t.status) && turnOf(t) === "you");
  const needsKey = needsYou.map((t) => t.id).join(",");
  // Something important changed on screen: a reply done, one that went wrong, a task that now waits for you.
  const outcomes = useRef<Map<string, string> | null>(null);
  useEffect(() => {
    const now = new Map(tasks.map((t) => [t.id, terminal.has(t.status) ? t.status : turnOf(t)] as const));
    const before = outcomes.current;
    outcomes.current = now;
    if (!before) return;
    let felt: Haptic | null = null;
    const rank: Haptic[] = ["success", "warning", "error"];
    for (const [id, state] of now) {
      const was = before.get(id);
      if (!was || was === state || terminal.has(was)) continue;
      const kind: Haptic | null =
        state === "completed"
          ? "success"
          : state === "failed" || state === "interrupted" || state === "err"
            ? "error"
            : state === "unknown" || state === "you"
              ? "warning"
              : null;
      if (kind && (!felt || rank.indexOf(kind) > rank.indexOf(felt))) felt = kind;
    }
    if (felt) haptic(felt);
  }, [tasks]);
  const [onScreen, setOnScreen] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    const root = scroll.current;
    if (!root || !needsKey || typeof IntersectionObserver !== "function") {
      setOnScreen(new Set());
      return;
    }
    const observer = new IntersectionObserver(
      (entries) =>
        setOnScreen((old) => {
          const next = new Set(old);
          for (const e of entries) {
            const id = (e.target as HTMLElement).dataset.progressFor!;
            // Most of the card, or (a card taller than the feed, such as one with a long draft) most of the feed.
            const seen =
              e.isIntersecting &&
              (e.intersectionRatio >= 0.6 ||
                (!!e.rootBounds && e.intersectionRect.height >= e.rootBounds.height * 0.6));
            if (seen) next.add(id);
            else next.delete(id);
          }
          return next;
        }),
      { root, threshold: [0, 0.2, 0.4, 0.6, 0.8, 1] },
    );
    for (const id of needsKey.split(",")) {
      const card = root.querySelector(`[data-progress-for="${CSS.escape(id)}"]`);
      if (card) observer.observe(card);
    }
    return () => observer.disconnect();
  }, [needsKey, tasks.length]);
  const waiting = needsYou.filter((t) => !onScreen.has(t.id));
  // The bubbles take room at the bottom of the feed: the latest message stays above them.
  const bubbles = waiting.length > 0;
  useEffect(() => {
    const n = scroll.current;
    if (n && stick.current) n.scrollTop = n.scrollHeight;
  }, [bubbles]);
  const showWaiting = (id: string) => {
    const card = scroll.current?.querySelector<HTMLElement>(`[data-progress-for="${CSS.escape(id)}"]`);
    if (!card) return;
    // Leaving the latest message on purpose: a feed update during the smooth scroll must not pull it back down.
    stick.current = false;
    jumping.current = true;
    const landed = () => {
      jumping.current = false;
    };
    scroll.current!.addEventListener("scrollend", landed, { once: true });
    window.setTimeout(landed, 1200);
    card.scrollIntoView({
      block: "center",
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
    card.classList.remove("attention");
    void card.offsetWidth;
    card.classList.add("attention");
    window.setTimeout(() => card.classList.remove("attention"), 1800);
  };
  const renderProgress = (t: Task) => {
    // Its answer is being written below it: the card steps back to its title, time and actions.
    const writing = draftOf(t) !== null;
    return (
      <div
        data-progress-for={t.id}
        className={`task-progress turn-${turnOf(t)} ${t.status === "running" || t.status === "planning" ? "active" : ""} ${t.status === "needs_input" ? "needs-input" : ""}${writing ? " writing" : ""}`}
      >
        {(() => {
          const summary = (
            <>
              <span className={`dot ${t.approvals || t.browser?.request ? "warn" : ""}`} />
              <span className="task-progress-label">
                {t.approvals
                  ? i18n.feed.progress.needsConfirm
                  : t.browser?.request && t.status === "running"
                    ? i18n.feed.progress.needsBrowser
                    : (t.waitReason?.label ?? labels[t.status] ?? t.status)}
              </span>
              <span className="task-progress-title">{t.title}</span>
            </>
          );
          // Still being dispatched (or dispatch failed): nothing has run yet, so there are no details to open.
          return t.status === "planning" || t.status === "planning_failed" ? (
            <div className="task-summary">{summary}</div>
          ) : (
            <button
              className="task-summary"
              onClick={() => onDetails(t)}
              aria-label={i18n.feed.progress.expand(t.title)}
            >
              {summary}
              <span aria-hidden>›</span>
            </button>
          );
        })()}
        {t.waitReason && <p className="task-intro task-wait-reason">{t.waitReason.message}</p>}
        {/* What the executor wrote before its question (a draft to review, what it found so far): the question is about it. */}
        {t.status === "needs_input" && t.result && (
          <div className="task-question-context">
            <MessagePreview title={t.title}>
              <Markdown source={t.result} onOpenLink={onOpenLink} onOpenFile={setPreview} />
              <MessageFileCards text={t.result} onOpen={setPreview} onOpenLink={onOpenLink} />
            </MessagePreview>
          </div>
        )}
        {t.status === "needs_input" && t.clarification && (
          <div className="task-question" role="status" aria-label={i18n.feed.question.label}>
            <div className="task-question-heading">
              <span aria-hidden="true">?</span>
              <strong>{i18n.feed.question.label}</strong>
            </div>
            <p>{t.clarification}</p>
            {t.form ? (
              <FormCard
                spec={t.form}
                embedded
                sent={choosing[`${t.id}:${t.revision}`] ?? null}
                onSubmit={(text) => void choose(t, text)}
              />
            ) : t.options?.length ? (
              <ChoiceList
                options={t.options}
                chosen={choosing[`${t.id}:${t.revision}`] ?? null}
                onChoose={(option) => void choose(t, option)}
              />
            ) : null}
            <span className="task-question-hint">
              {t.form
                ? i18n.feed.question.hintForm
                : t.options?.length
                  ? i18n.feed.question.hintOptions
                  : i18n.feed.question.hintText}
            </span>
          </div>
        )}
        {/* Only what the executor said last: each new word replaces the one before, in place. */}
        {!!t.messages?.length && ["running", "stopping"].includes(t.status) && !writing && (
          <div className="task-intro task-messages">
            <Markdown
              key={t.messages.length}
              source={t.messages.at(-1)!}
              onOpenLink={onOpenLink}
              onOpenFile={setPreview}
            />
          </div>
        )}
        {ownsBrowser(t) && (
          <>
            <VaultPrompt task={t} />
            <TaskBrowser task={t} onReveal={onRevealBrowser} />
          </>
        )}
        {t.userBrowser && !t.mergedInto && !terminal.has(t.status) && <TaskUserBrowser task={t} />}
        {t.phone && !t.mergedInto && ["needs_input", "queued", "running", "stopping"].includes(t.status) && (
          <TaskPhone task={t} onDone={() => void choose(t, i18n.feed.phoneDone)} />
        )}
        <TaskDuration task={t} now={now} />
        {t.error && <p className="tiny">{t.error}</p>}
        <div className="task-actions">
          <button
            className="ghost tiny"
            onClick={() => quoteTask(t)}
            aria-label={i18n.feed.actions.quoteLabel(t.title)}
          >
            {i18n.feed.actions.quote}
          </button>
          {t.status === "planning_failed" ? (
            <button className="ghost tiny" onClick={() => void act(() => api.retryTaskPlanning(t.id))}>
              {i18n.feed.actions.retryPlanning}
            </button>
          ) : t.status === "blocked" ? null : (
            <button
              className="ghost tiny"
              disabled={t.status === "stopping"}
              onClick={() => void act(() => api.stopTask(t.id))}
            >
              {i18n.feed.actions.stop}
            </button>
          )}
        </div>
      </div>
    );
  };
  /** 👍 / 👎 the person gave each reply (src/control/feedback.ts); a 👎 asks what was wrong, and offers to report it. */
  const [ratings, setRatings] = useState<Record<string, "up" | "down">>({});
  const [dislikedTask, setDislikedTask] = useState<string | null>(null);
  useEffect(() => {
    api.feedback().then(
      (r) => setRatings(r.ratings),
      () => undefined,
    );
  }, []);
  const vote = (task: Task, rating: "up" | "down") => {
    const before = ratings[task.id];
    const next = before === rating ? null : rating;
    setRatings((old) => {
      const out = { ...old };
      if (next) out[task.id] = next;
      else delete out[task.id];
      return out;
    });
    if (next === "down") setDislikedTask(task.id);
    void api.setFeedback(task.id, next).catch((err) => {
      setRatings((old) => {
        const out = { ...old };
        if (before) out[task.id] = before;
        else delete out[task.id];
        return out;
      });
      setError(err instanceof Error ? err.message : String(err));
    });
  };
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
          {feed.map(({ task: t, report, at }, i) => {
            // Right under its own progress card (the card is the last thing in its entry): one block, so the title is not said twice.
            const follows =
              report &&
              !terminal.has(t.status) &&
              i > 0 &&
              !feed[i - 1].report &&
              progressAt.get(feed[i - 1].task.id)?.id === t.id;
            return report && !terminal.has(t.status) ? (
              <article
                className={`msg assistant task-report drafting${follows ? " follows-progress" : ""}`}
                key={`${t.id}:report`}
                data-task-id={t.id}
                data-at={at}
                aria-busy="true"
              >
                <div className="task-report-heading">
                  {!follows && <span className="task-report-title">{t.title}</span>}
                  {t.schedule && <span className="schedule-badge">{i18n.feed.report.schedule(t.schedule.rule)}</span>}
                  <span className="muted tiny">{i18n.feed.report.writing}</span>
                </div>
                <MessagePreview title={t.title}>
                  <DraftReply text={draftOf(t)!} onGrow={keepLatest} onOpenLink={onOpenLink} onOpenFile={setPreview} />
                </MessagePreview>
              </article>
            ) : report ? (
              <article
                className={`msg assistant task-report ${t.status}`}
                key={`${t.id}:report`}
                data-task-id={t.id}
                data-at={at}
              >
                <div className="task-report-heading">
                  <span className="task-report-title">{t.title}</span>
                  {t.schedule && <span className="schedule-badge">{i18n.feed.report.schedule(t.schedule.rule)}</span>}
                  {t.support && <span className="schedule-badge">{i18n.feed.report.support}</span>}
                  <span className="muted tiny">{labels[t.status]}</span>
                </div>
                <MessagePreview title={t.title}>
                  <Markdown
                    source={
                      t.result ||
                      (t.status === "completed" ? i18n.feed.report.noResult : t.error || labels[t.status] || t.status)
                    }
                    onOpenLink={onOpenLink}
                    onOpenFile={setPreview}
                    choices={{
                      onChoose: (option) => void choose(t, option),
                      chosen: choosing[`${t.id}:${t.revision}`] ?? replyTo(t)?.text ?? null,
                    }}
                  />
                  {t.result && <MessageFileCards text={t.result} onOpen={setPreview} onOpenLink={onOpenLink} />}
                  {t.error && t.result && <p className="error">{t.error}</p>}
                  {t.schedule?.autoPaused && (
                    <p className="schedule-paused-note" role="note">
                      {i18n.feed.schedulePaused(t.schedule.autoPaused)}
                    </p>
                  )}
                </MessagePreview>
                {ownsBrowser(t) && (
                  <>
                    <VaultPrompt task={t} />
                    <TaskBrowser task={t} onReveal={onRevealBrowser} />
                  </>
                )}
                {t.userBrowser && !t.mergedInto && <TaskUserBrowser task={t} />}
                <div className="message-meta">
                  <MessageTime at={t.completedAt} now={now} />
                  <TaskDuration task={t} now={now} />
                </div>
                <div className="task-actions">
                  {/* Until something follows it up: a retry (or any reply) then carries the task on. */}
                  {t.status === "failed" && !replyTo(t) && (
                    <button
                      className="ghost tiny task-retry"
                      disabled={!!choosing[`${t.id}:${t.revision}`]}
                      onClick={() => void retryTask(t)}
                      aria-label={i18n.feed.actions.retryLabel(t.title)}
                    >
                      {i18n.feed.actions.retry}
                    </button>
                  )}
                  <button
                    className="ghost tiny"
                    onClick={() => quoteTask(t)}
                    aria-label={i18n.feed.actions.quoteLabel(t.title)}
                  >
                    {i18n.feed.actions.quote}
                  </button>
                  <button className="ghost tiny" onClick={() => onDetails(t)}>
                    {i18n.feed.actions.details}
                  </button>
                  {/* Out of the way at the end of the row; 👎 also leads to reporting the reply, if the person wants. */}
                  {t.result && !t.support && (
                    <span className="message-feedback">
                      <button
                        className="feedback-button"
                        aria-pressed={ratings[t.id] === "up"}
                        aria-label={i18n.feed.actions.helpful}
                        title={i18n.feed.actions.helpful}
                        onClick={() => vote(t, "up")}
                      >
                        <ThumbIcon down={false} />
                      </button>
                      <button
                        className="feedback-button"
                        aria-pressed={ratings[t.id] === "down"}
                        aria-label={i18n.feed.actions.notHelpful}
                        title={i18n.feed.actions.notHelpful}
                        onClick={() => vote(t, "down")}
                      >
                        <ThumbIcon down />
                      </button>
                    </span>
                  )}
                </div>
              </article>
            ) : (
              <div
                className={`task-entry${adopted.current.has(t.id) ? " adopted" : ""}`}
                key={t.id}
                data-task-id={t.id}
                data-at={at}
              >
                {t.schedule ? (
                  <div className="schedule-run-note" role="note">
                    {i18n.feed.scheduleRun(t.schedule.title, t.schedule.rule)}
                    <MessageTime at={t.createdAt} now={now} />
                  </div>
                ) : t.support ? (
                  <div className="schedule-run-note" role="note">
                    {i18n.feed.supportNote}
                    <MessageTime at={t.createdAt} now={now} />
                  </div>
                ) : t.handBack ? (
                  <div className="schedule-run-note" role="note">
                    {i18n.feed.handBackNote}
                    <MessageTime at={t.createdAt} now={now} />
                  </div>
                ) : (
                  <article className="msg user">
                    <MessagePreview title={i18n.feed.userMessage} user>
                      {t.relatedTaskId && (
                        <small className="muted">
                          {i18n.feed.quoted(
                            t.relatedTaskTitle ??
                              tasks.find((task) => task.id === t.relatedTaskId)?.title ??
                              i18n.feed.earlierTask,
                          )}
                        </small>
                      )}
                      <p>{t.text}</p>
                      {t.attachments.length > 0 && <AttachmentCards attachments={t.attachments} onOpen={setPreview} />}
                      <div className="message-meta">
                        <MessageTime at={t.createdAt} now={now} />
                      </div>
                    </MessagePreview>
                  </article>
                )}
                {t.mergedInto && (
                  <div className="task-supplement">
                    <button className="ghost tiny" onClick={() => onDetails(t)}>
                      {(t.status === "merged"
                        ? i18n.feed.supplement.merged
                        : t.status === "merging" || t.status === "steering"
                          ? i18n.feed.supplement.merging
                          : t.status === "interrupted"
                            ? i18n.feed.supplement.cancelled
                            : i18n.feed.supplement.check)(t.mergedTitle ?? "")}
                    </button>
                    {t.waitReason && <p className="tiny">{t.waitReason.message}</p>}
                    {t.error && <p className="tiny error">{t.error}</p>}
                  </div>
                )}
                {debug && (
                  <div className="task-actions debug-actions">
                    <button
                      className="ghost tiny"
                      onClick={() => setDispatchLogFor(t.id)}
                      aria-label={i18n.feed.actions.dispatchLogLabel(t.title)}
                    >
                      {i18n.feed.actions.dispatchLog}
                    </button>
                  </div>
                )}
                {progressAt.get(t.id) && renderProgress(progressAt.get(t.id)!)}
              </div>
            );
          })}
          {outbox
            .filter((o) => !tasks.some((t) => t.clientMessageId === o.id))
            .map((o) => (
              <div className="task-entry outgoing" key={o.id} data-outgoing={o.state}>
                <article className="msg user">
                  <MessagePreview title={i18n.feed.userMessage} user>
                    {o.reference && <small className="muted">{i18n.feed.quoted(o.reference.title)}</small>}
                    {o.text && <p>{o.text}</p>}
                    {o.attachments.length > 0 && <AttachmentCards attachments={o.attachments} onOpen={setPreview} />}
                    {o.uploads.length > 0 && (
                      <div className="outgoing-uploads" aria-label={i18n.feed.outgoing.uploading}>
                        {o.uploads.map((u) =>
                          u.preview ? (
                            <span className="outgoing-upload image" key={u.id}>
                              <img src={u.preview} alt="" />
                              {o.state === "sending" && (
                                <span className="tray-spinner" aria-hidden="true">
                                  <LoadingMark size={20} />
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="outgoing-upload file" key={u.id}>
                              {u.name}
                              {o.state === "sending" && (
                                <span className="tray-spinner" aria-hidden="true">
                                  <LoadingMark size={20} />
                                </span>
                              )}
                            </span>
                          ),
                        )}
                      </div>
                    )}
                    <div className="message-meta">
                      {o.state === "sending" ? (
                        <span className="outgoing-state">{i18n.feed.outgoing.sending}</span>
                      ) : (
                        <span className="outgoing-state failed">{i18n.feed.outgoing.unsent}</span>
                      )}
                    </div>
                  </MessagePreview>
                </article>
                {o.state === "failed" ? (
                  <div className="outgoing-failed" role="alert">
                    <span>{o.error ?? i18n.feed.outgoing.failed}</span>
                    <button type="button" className="ghost tiny" onClick={() => retry(o.id)}>
                      {i18n.feed.outgoing.retry}
                    </button>
                    <button type="button" className="ghost tiny" onClick={() => edit(o.id)}>
                      {i18n.feed.outgoing.edit}
                    </button>
                  </div>
                ) : (
                  <div className="task-progress turn-ai active">
                    <div className="task-summary">
                      <span className="dot" />
                      <span className="task-progress-label">{labels.running}</span>
                    </div>
                  </div>
                )}
              </div>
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
