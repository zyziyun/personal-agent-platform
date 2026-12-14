import { useEffect, useState, type RefObject } from "react";
import { openEventStream } from "../../api";
import type { Task } from "../../types";
import { nextDraft, type Draft } from "../../draftText";

/** Follows each running task's event stream, for the answer it is writing. */
export function useLiveDrafts({
  tasks,
  refresh,
  callbacks,
}: {
  tasks: Task[];
  refresh: () => Promise<void>;
  callbacks: RefObject<{ onExpired: () => void }>;
}) {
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
  return drafts;
}
