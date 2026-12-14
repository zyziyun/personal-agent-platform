import { t as i18n } from "../../i18n";
import { LoadingMark } from "../Brand";
import { AttachmentCards } from "../Chat";
import { MessagePreview } from "../MessagePreview";
import { labels, type Outgoing } from "./shared";

/** A message sent and not yet a task: sending, or failed with a retry and an edit. */
export function OutgoingEntry({
  o,
  setPreview,
  retry,
  edit,
}: {
  o: Outgoing;
  setPreview: (path: string) => void;
  retry: (id: string) => void;
  edit: (id: string) => void;
}) {
  return (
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
  );
}
