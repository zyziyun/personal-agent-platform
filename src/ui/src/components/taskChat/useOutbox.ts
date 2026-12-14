import { useEffect, useRef, useState, type RefObject } from "react";
import { api } from "../../api";
import type { Attachment, Task } from "../../types";
import { releasePreviews, type useUploadTray } from "../ComposerAttachments";
import { t as i18n } from "../../i18n";
import { haptic } from "../../haptics";
import type { Outgoing, Reference, SetState } from "./shared";

/** The messages the person sends: shown at once, then delivered in order. */
export function useOutbox({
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
}: {
  tasks: Task[];
  draft: string;
  setDraft: SetState<string>;
  attachments: Attachment[];
  setAttachments: SetState<Attachment[]>;
  reference: Reference;
  setReference: SetState<Reference>;
  tray: ReturnType<typeof useUploadTray>;
  setError: SetState<string | null>;
  scroll: RefObject<HTMLDivElement | null>;
  stick: RefObject<boolean>;
  input: RefObject<HTMLTextAreaElement | null>;
  merge: (fresh: Task[]) => void;
  refresh: () => Promise<void>;
  callbacks: RefObject<{ onExpired: () => void }>;
}) {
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
  return { outbox, sent, adopted, uploads, handed, send, sendStarter, retry, edit };
}
