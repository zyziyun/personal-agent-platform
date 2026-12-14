import type { RefObject } from "react";
import { api } from "../../api";
import type { Task } from "../../types";
import { t as i18n } from "../../i18n";
import type { SetState } from "./shared";

/** Answers tapped on a task, retries of a failed one, and the reply a task got. */
export function useReplies({
  tasks,
  choosing,
  setChoosing,
  setError,
  stick,
  merge,
  refresh,
  callbacks,
}: {
  tasks: Task[];
  choosing: Record<string, string>;
  setChoosing: SetState<Record<string, string>>;
  setError: SetState<string | null>;
  stick: RefObject<boolean>;
  merge: (fresh: Task[]) => void;
  refresh: () => Promise<void>;
  callbacks: RefObject<{ onExpired: () => void }>;
}) {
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
  return { choose, retryTask, replyTo };
}
