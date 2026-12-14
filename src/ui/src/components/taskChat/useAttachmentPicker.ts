import { useRef, type RefObject } from "react";
import { api } from "../../api";
import type { Attachment } from "../../types";
import type { useUploadTray } from "../ComposerAttachments";
import { t as i18n } from "../../i18n";
import { MAX_ATTACHMENTS } from "../../../../common/attachments";
import type { SetState } from "./shared";

/** Files picked in the composer, uploaded one after another. */
export function useAttachmentPicker({
  attachments,
  setAttachments,
  tray,
  setError,
  handed,
  uploads,
}: {
  attachments: Attachment[];
  setAttachments: SetState<Attachment[]>;
  tray: ReturnType<typeof useUploadTray>;
  setError: SetState<string | null>;
  handed: RefObject<Set<string>>;
  uploads: RefObject<Map<string, Promise<Attachment | null>>>;
}) {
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
  return pick;
}
