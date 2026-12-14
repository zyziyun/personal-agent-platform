import type { Dispatch, SetStateAction } from "react";
import type { Attachment, Task } from "../../types";
import type { PendingUpload } from "../ComposerAttachments";
import { t as i18n } from "../../i18n";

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
/** A task the reply quotes: the composer's reference. */
type Reference = { id: string; title: string } | null;
/** One entry of the feed: a task's message, or its report. */
interface FeedItem {
  task: Task;
  report: boolean;
  at: number;
}
type SetState<T> = Dispatch<SetStateAction<T>>;
export {
  ThumbIcon,
  terminal,
  turnOf,
  waitingLabel,
  labels,
  type Outgoing,
  type Reference,
  type FeedItem,
  type SetState,
};
