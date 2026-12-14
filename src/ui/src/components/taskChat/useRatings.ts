import { useEffect, useState } from "react";
import { api } from "../../api";
import type { Task } from "../../types";
import type { SetState } from "./shared";

export function useRatings({ setError }: { setError: SetState<string | null> }) {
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
  return { ratings, dislikedTask, setDislikedTask, vote };
}
