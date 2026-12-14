import { PopupPresence, PopupSurface } from "./PopupMotion";
import { createContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { NavIcon } from "./NavIcon";
import { isSandboxLink } from "../sandboxLink";
import { useSwipeBack } from "../useSwipeBack";
import { t } from "../i18n";

/** True inside the full-message reading page, where content is shown whole rather than animated in. */
export const ReadingPage = createContext(false);

/** Keep long main-inbox messages compact, with the complete interactive message at hand. */
export function MessagePreview({
  children,
  title,
  user = false,
}: {
  children: ReactNode;
  title: string;
  user?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(false);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const show = () => {
    setReading(true);
    setOpen(true);
  };

  useLayoutEffect(() => {
    const view = viewport.current!,
      body = content.current!;
    // Image loads, feed updates, rotation and keyboard resizing can all change overflow.
    const measure = () => {
      const bottom = view.getBoundingClientRect().bottom;
      const overflow =
        body.getBoundingClientRect().bottom > bottom - parseFloat(getComputedStyle(view).paddingBottom) + 1;
      setClipped(overflow);
      // Controls beyond the excerpt must not steal keyboard focus into hidden text.
      for (const control of body.querySelectorAll<HTMLElement>(
        "a[href], button, input, textarea, select, [tabindex]",
      )) {
        const hidden = overflow && control.getBoundingClientRect().bottom > bottom - 44;
        if (hidden && control.dataset.previewTabindex === undefined) {
          control.dataset.previewTabindex = control.getAttribute("tabindex") ?? "absent";
          control.tabIndex = -1;
        } else if (!hidden && control.dataset.previewTabindex !== undefined) {
          const previous = control.dataset.previewTabindex;
          if (previous === "absent") control.removeAttribute("tabindex");
          else control.setAttribute("tabindex", previous);
          delete control.dataset.previewTabindex;
        }
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    observer.observe(body);
    measure();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (viewport.current) viewport.current.inert = reading;
    if (reading) close.current?.focus();
    else if (wasOpen.current) more.current?.focus({ preventScroll: true });
    wasOpen.current = reading;
  }, [reading]);
  /** On a phone the message is a page with its own history entry, so the back gesture closes it. */
  const entry = useRef<string | null>(null);
  const dismiss = () => {
    if (entry.current && (window.history.state as { message?: string } | null)?.message === entry.current)
      window.history.back();
    else setOpen(false);
  };
  // Same address, one more entry (the state the page had is kept); leaving it any way closes the message.
  useEffect(() => {
    if (!open || !matchMedia("(max-width: 900px)").matches) return;
    const id = (entry.current = Math.random().toString(36).slice(2));
    window.history.pushState({ ...(window.history.state as object | null), message: id }, "");
    const back = () => {
      if ((window.history.state as { message?: string } | null)?.message !== id) setOpen(false);
    };
    window.addEventListener("popstate", back);
    return () => {
      window.removeEventListener("popstate", back);
      entry.current = null;
      if ((window.history.state as { message?: string } | null)?.message === id) window.history.back();
    };
  }, [open]);
  // The page leaves the way it came in on a phone: pushed off from the left edge.
  useSwipeBack({ enabled: open && matchMedia("(max-width: 900px)").matches, page: sheet, onBack: dismiss });
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    // React portal events bubble through the reading page too. A nested image,
    // map or file viewer must handle its own Escape and keyboard focus.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      dismiss();
    }
    if (event.key !== "Tab") return;
    const controls = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(
        "button:not(:disabled), a[href], input, textarea, select, [tabindex='0']",
      ),
    ].filter((n) => n.getClientRects().length);
    const first = controls[0],
      last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };
  return (
    <>
      <div
        ref={viewport}
        className={`bubble message-preview${clipped ? " clipped" : ""}`}
        data-testid="message-preview"
        aria-hidden={reading || undefined}
        onClick={(event) => {
          // Visible links/cards keep their own actions. Tapping the message text opens it.
          if (
            !event.defaultPrevented &&
            clipped &&
            !window.getSelection()?.toString() &&
            !(event.target as HTMLElement).closest("a, button, input, textarea, select, video, audio")
          )
            show();
        }}
      >
        <div ref={content} className="message-preview-content">
          {children}
        </div>
        {clipped && (
          <button
            ref={more}
            type="button"
            className="message-more"
            onClick={show}
            aria-label={t.chat.preview.moreLabel(title)}
          >
            {t.chat.preview.more}
          </button>
        )}
      </div>
      <PopupPresence onExited={() => setReading(false)}>
        {open &&
          createPortal(
            <PopupSurface
              className="full-message-backdrop"
              onClick={(event) => {
                if (event.target === event.currentTarget) dismiss();
              }}
            >
              <div
                ref={sheet}
                className="full-message"
                role="dialog"
                aria-modal="true"
                aria-label={t.chat.preview.fullLabel(title)}
                onKeyDown={keys}
                onClick={(event) => {
                  if (!event.currentTarget.contains(event.target as Node)) return;
                  // An answer picked here is sent: the reading page has done its job, back to the feed.
                  if ((event.target as HTMLElement).closest(".choice-list button.choice:not(:disabled)")) {
                    dismiss();
                    return;
                  }
                  const link = (event.target as HTMLElement).closest("a[href], [data-browser-link]");
                  const url = link?.getAttribute("href") ?? link?.getAttribute("data-browser-link") ?? "";
                  // The sandbox may open its workspace fallback underneath the reading page.
                  if (isSandboxLink(url)) dismiss();
                }}
              >
                <header className="full-message-head">
                  <strong>{title}</strong>
                  <button
                    ref={close}
                    type="button"
                    className="ghost full-message-close"
                    onClick={dismiss}
                    aria-label={t.chat.preview.closeLabel}
                    title={t.chat.preview.closeTitle}
                  >
                    <NavIcon name="back" />
                    <svg
                      className="full-message-close-icon"
                      width="18"
                      height="18"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="M6 6l12 12M18 6L6 18" />
                    </svg>
                  </button>
                </header>
                <div className={`full-message-body${user ? " user" : ""}`}>
                  <article className="full-message-content">
                    <ReadingPage.Provider value={true}>{children}</ReadingPage.Provider>
                  </article>
                </div>
              </div>
            </PopupSurface>,
            document.body,
          )}
      </PopupPresence>
    </>
  );
}
