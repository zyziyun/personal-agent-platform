import type { Jev } from "../../jev.js";
import type { Config } from "../../config.js";
import { formatTimeline, type TimelineEntry } from "../context.js";
import { decideEffort, EFFORT_QUESTION, effortQuestion, type AutoEffort, type EffortDecision } from "../effort.js";

/** Jev's effort question on its own (no routing question to ride along with); never throws. */
export type AskEffort = (
  auto: AutoEffort,
  message: string,
  entries: TimelineEntry[],
  at: number,
) => Promise<EffortDecision>;

/** The effort question for the planner and the schedule runner, asked of this Jev. */
export function effortAsker(cfg: Config, jev: Jev | undefined): AskEffort {
  return async (auto, message, entries, at) => {
    try {
      const r = await jev!.decide(
        {
          now: new Date(at).toISOString(),
          main_session_timeline: formatTimeline(entries, at),
          message: message.slice(0, 2000),
        },
        { [EFFORT_QUESTION]: effortQuestion(auto.levels) },
        { timeoutMs: cfg.jev.dispatchTimeoutMs, optional: [EFFORT_QUESTION] },
      );
      return decideEffort(auto, r.answers[EFFORT_QUESTION]);
    } catch (err) {
      return decideEffort(auto, null, err instanceof Error ? err.message : String(err));
    }
  };
}
