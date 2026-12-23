import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { validateInsertImageUrl } from "../image-insertion";

interface InsertImageDialogProps {
  /** Whether the dialog is open. The parent owns this (toolbar button). */
  open: boolean;
  /** Cancel or Escape: close without touching the draft (task 6.1). */
  onCancel: () => void;
  /**
   * A validated URL plus the raw alt text. The parent performs the guarded
   * insertion into the unsaved draft; the dialog itself never writes, saves,
   * or calls an API (task 6.1: insertion updates the draft only).
   */
  onInsert: (url: string, alt: string) => void;
}

/**
 * The Insert Image dialog (task 6.1, design §8).
 *
 * Three source options — Upload, From repository, From URL — with the two
 * upload-dependent options rendered as visibly unavailable tabs
 * (`aria-disabled="true"` plus a textual "Unavailable" note, so the state is
 * announced to assistive technology and not conveyed by color alone). The
 * dialog opens on From URL; the unavailable tabs are inert: no click handler,
 * no API request, no success implication (the image-management API does not
 * exist yet — design §8).
 *
 * From URL validates against the preview pipeline's exact http(s) acceptance
 * set (`validateInsertImageUrl`) and gives specific, actionable error text
 * (design §9.6). Insert calls `onInsert` with the validated URL; the parent
 * splices `![alt](url)` into the draft at the saved cursor/selection.
 *
 * Accessibility (design §9): dialog semantics with a focus trap, Escape and
 * Cancel both close, the opening element regains focus (the parent restores
 * it after close), the URL input is focused on open, errors are announced
 * via `role="alert"` and linked with `aria-describedby`, and the panel fits
 * narrow viewports (max-width bounded by the viewport, internal scrolling).
 */
export function InsertImageDialog({
  open,
  onCancel,
  onInsert,
}: InsertImageDialogProps) {
  const titleId = useId();
  const urlTabId = useId();
  const panelId = useId();
  const urlInputId = useId();
  const altInputId = useId();
  const errorId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState("");
  const [alt, setAlt] = useState("");
  const [error, setError] = useState<string | null>(null);

  // A fresh form on every open: prior input is never retained, and focus
  // moves into the dialog (the URL field — the dialog opens on From URL).
  useEffect(() => {
    if (!open) return;
    setUrl("");
    setAlt("");
    setError(null);
    urlInputRef.current?.focus();
  }, [open]);

  const handleInsert = useCallback(() => {
    const validation = validateInsertImageUrl(url);
    if (!validation.ok) {
      setError(validation.error);
      urlInputRef.current?.focus();
      return;
    }
    onInsert(validation.url, alt.trim());
  }, [url, alt, onInsert]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
        return;
      }
      if (event.key !== "Tab") return;
      // Focus containment: Tab cycles within the dialog. The unavailable
      // tabs use aria-disabled (not the disabled attribute), so they stay
      // focusable and their unavailable state stays discoverable.
      const panel = panelRef.current;
      if (panel === null) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(
          "button, input, textarea, select, [tabindex]",
        ),
      ).filter(
        (el) =>
          !el.hasAttribute("disabled") && el.getAttribute("tabindex") !== "-1",
      );
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    },
    [onCancel],
  );

  if (!open) return null;

  return (
    <>
      {/* Pointer blocker only — dismissal stays on the panel's Escape and
       * Cancel controls (consistent with the editor's conflict dialog). */}
      <div className="insert-image-backdrop" aria-hidden="true" />
      <div
        ref={panelRef}
        className="insert-image-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
      >
        <h2 className="insert-image-title" id={titleId}>
          Insert Image
        </h2>
        <div className="insert-image-tabs" role="tablist" aria-label="Image source">
          {/* Upload and From repository await the image-management API
           * (design §8): visibly unavailable, inert, never implying an
           * upload. No API request can originate from this dialog. */}
          <button
            type="button"
            role="tab"
            className="insert-image-tab insert-image-tab--unavailable"
            aria-disabled="true"
            aria-selected="false"
          >
            Upload{" "}
            <span className="insert-image-tab-note">Unavailable</span>
          </button>
          <button
            type="button"
            role="tab"
            className="insert-image-tab insert-image-tab--unavailable"
            aria-disabled="true"
            aria-selected="false"
          >
            From repository{" "}
            <span className="insert-image-tab-note">Unavailable</span>
          </button>
          <button
            type="button"
            role="tab"
            className="insert-image-tab"
            id={urlTabId}
            aria-selected="true"
            aria-controls={panelId}
          >
            From URL
          </button>
        </div>
        <div
          className="insert-image-panel"
          role="tabpanel"
          id={panelId}
          aria-labelledby={urlTabId}
        >
          <div className="insert-image-field">
            <label htmlFor={urlInputId}>Image URL</label>
            <input
              ref={urlInputRef}
              id={urlInputId}
              className="insert-image-input"
              type="text"
              inputMode="url"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                if (error !== null) setError(null);
              }}
              aria-invalid={error !== null}
              aria-describedby={error !== null ? errorId : undefined}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="insert-image-field">
            <label htmlFor={altInputId}>Alt text</label>
            <input
              id={altInputId}
              className="insert-image-input"
              type="text"
              value={alt}
              onChange={(event) => setAlt(event.target.value)}
              autoComplete="off"
            />
          </div>
          {error !== null && (
            <p className="insert-image-error" id={errorId} role="alert">
              {error}
            </p>
          )}
          <div className="insert-image-actions">
            <button
              type="button"
              className="insert-image-cancel"
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="button"
              className="insert-image-insert"
              onClick={handleInsert}
            >
              Insert
            </button>
          </div>
        </div>
      </div>
    </>
  );
}