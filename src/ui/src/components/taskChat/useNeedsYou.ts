import { useEffect, useRef, useState, type RefObject } from "react";
import type { Task } from "../../types";
import { haptic, type Haptic } from "../../haptics";
import { terminal, turnOf } from "./shared";

/** Tasks waiting for the person: a haptic when one changes, and the bubbles that lead to those off screen. */
export function useNeedsYou({
  tasks,
  scroll,
  stick,
  jumping,
}: {
  tasks: Task[];
  scroll: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
  jumping: RefObject<boolean>;
}) {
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
  return { waiting, bubbles, showWaiting };
}
