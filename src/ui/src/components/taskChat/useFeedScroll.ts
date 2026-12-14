import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../api";
import type { Task } from "../../types";
import type { SetState } from "./shared";

/** The feed's scroll: following the latest message, the person's own scrolling, and older tasks loaded near the top. */
export function useFeedScroll({
  tasks,
  scroll,
  stick,
  nextBefore,
  setNextBefore,
  merge,
  callbacks,
}: {
  tasks: Task[];
  scroll: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
  nextBefore: number | null;
  setNextBefore: SetState<number | null>;
  merge: (fresh: Task[]) => void;
  callbacks: RefObject<{ onExpired: () => void }>;
}) {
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
  return { away, jumping, touching, byHand, onFeedScroll, toLatest, olderTop, olderState, loadOlder };
}
