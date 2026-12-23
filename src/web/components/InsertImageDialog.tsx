import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { validateInsertImageUrl } from "../image-insertion";

/** The announced reason shown when the alt field is blank (whitespace-only
 * counts as blank) and the image is not marked decorative — task 6.2
 * correction: every inserted image is either described or explicitly
 * decorative. */
const REQUIRED_ALT_ERROR =
  "Enter alt text describing the image, or check Decorative image if it is purely decorative.";

interface InsertImageDialogProps {
  /** Whether the dialog is open. The parent owns this (toolbar button). */
  open: boolean;
  /** Cancel or Escape: close without touching the draft (task 6.1). */
  onCancel: () => void;
  /**
   * A validated URL plus the alt text to insert — empty for a decorative
   * image (design §8: an explicit decorative option produces empty alt and
   * is distinguishable from an omitted one). The parent performs the guarded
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
 * Task 6.2 adds the metadata & accessibility controls of design §8: an
 * accessible Decorative image checkbox and the caption / filename /
 * dimensions / size / preview controls. The checkbox state — not a blank
 * text field — is what marks an image as explicitly decorative (empty
 * alt), distinguishable from an omitted one: with Decorative checked the
 * alt input is disabled and insertion passes empty alt even when
 * informative text was typed earlier — that text is kept in state and
 * restored when Decorative is toggled off. Alt text is required unless
 * Decorative is checked (whitespace-only counts as blank): without either,
 * insertion is rejected with an announced error associated with the alt
 * field; the hint under the field explains both choices. The caption /
 * filename / dimensions / size /
 * preview controls stay inert until the image-management API exists
 * (task 6.2): real `disabled` state, the dashed unavailable treatment of
 * the deferred tabs, and the textual "Unavailable" note — no control
 * implies success, and no request can originate from them.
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
  const altHintId = useId();
  const metadataLabelId = useId();
  const captionInputId = useId();
  const filenameInputId = useId();
  const dimensionsInputId = useId();
  const sizeInputId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const altInputRef = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState("");
  const [alt, setAlt] = useState("");
  const [decorative, setDecorative] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which field the current error belongs to, so the announced message is
  // associated with — and the invalid mark set on — the right input.
  const [errorField, setErrorField] = useState<"url" | "alt">("url");

  // A fresh form on every open: prior input is never retained, and focus
  // moves into the dialog (the URL field — the dialog opens on From URL).
  useEffect(() => {
    if (!open) return;
    setUrl("");
    setAlt("");
    setDecorative(false);
    setError(null);
    setErrorField("url");
    urlInputRef.current?.focus();
  }, [open]);

  const handleInsert = useCallback(() => {
    const validation = validateInsertImageUrl(url);
    if (!validation.ok) {
      setError(validation.error);
      setErrorField("url");
      urlInputRef.current?.focus();
      return;
    }
    // Task 6.2 correction: an image is either described — nonblank alt,
    // whitespace-only counts as blank — or explicitly decorative. Without
    // either, the dialog stays open, the announced message is associated
    // with the alt field, and focus moves there; the draft is untouched.
    if (!decorative && alt.trim() === "") {
      setError(REQUIRED_ALT_ERROR);
      setErrorField("alt");
      altInputRef.current?.focus();
      return;
    }
    // A decorative image is explicitly inserted with empty alt; informative
    // text typed earlier is kept in state (restored when Decorative is
    // toggled off) but deliberately not used while decorative is checked.
    onInsert(validation.url, decorative ? "" : alt.trim());
  }, [url, alt, decorative, onInsert]);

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
              aria-invalid={error !== null && errorField === "url"}
              aria-describedby={
                error !== null && errorField === "url" ? errorId : undefined
              }
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          {/* Task 6.2 (design §8): the explicit decorative option. The
              checkbox state — not a blank text field — is what marks an
              image as explicitly decorative (empty alt), distinguishable
              from an omitted alt. Toggling never clears the informative
              text: the value stays in state and the field re-enables with
              the user's text intact. */}
          <label className="insert-image-checkbox">
            <input
              type="checkbox"
              checked={decorative}
              onChange={(event) => {
                const next = event.target.checked;
                setDecorative(next);
                // Checking Decorative resolves the alt requirement: clear an
                // outstanding alt-field error (and its invalid state) right
                // away. A URL error is a different problem and is preserved,
                // and any informative text stays in state for restoration.
                if (next && errorField === "alt") setError(null);
              }}
              aria-describedby={altHintId}
            />
            Decorative image
          </label>
          <div className="insert-image-field">
            <label htmlFor={altInputId}>Alt text</label>
            <input
              id={altInputId}
              ref={altInputRef}
              className="insert-image-input"
              type="text"
              value={alt}
              onChange={(event) => {
                setAlt(event.target.value);
                if (error !== null) setError(null);
              }}
              disabled={decorative}
              aria-invalid={error !== null && errorField === "alt"}
              aria-describedby={
                error !== null && errorField === "alt"
                  ? `${altHintId} ${errorId}`
                  : altHintId
              }
              autoComplete="off"
            />
          </div>
          {/* The hint explains the two choices: required descriptive alt
              text, or the explicit decorative option (empty alt). */}
          <p className="insert-image-hint" id={altHintId}>
            {decorative
              ? "Decorative images are inserted as ![](url) with an empty alt attribute, so screen readers skip them. Alt text you typed is kept — turning Decorative off restores it."
              : "Alt text describes the image for screen readers and is required — a blank field cannot be inserted. If the image is purely decorative, check Decorative image to insert it with an empty alt attribute instead."}
          </p>
          {error !== null && (
            <p className="insert-image-error" id={errorId} role="alert">
              {error}
            </p>
          )}
          {/* Task 6.2: caption, filename, dimensions, and size describe the
              stored image, so they stay inert until the image-management
              API exists (design §8: a clearly disabled control marked
              "unavailable" — never a control that implies success). Real
              `disabled` state: no input possible, no request, and the
              focus trap's disabled filter excludes them. */}
          <div
            className="insert-image-metadata"
            role="group"
            aria-labelledby={metadataLabelId}
          >
            <p className="insert-image-metadata-label" id={metadataLabelId}>
              Image details
            </p>
            <p className="insert-image-metadata-note">
              Unavailable — caption, filename, dimensions, and file size
              appear when the image API is available.
            </p>
            <div className="insert-image-field">
              <label htmlFor={captionInputId}>Caption</label>
              <input
                id={captionInputId}
                className="insert-image-metadata-input"
                type="text"
                disabled
              />
            </div>
            <div className="insert-image-field">
              <label htmlFor={filenameInputId}>Filename</label>
              <input
                id={filenameInputId}
                className="insert-image-metadata-input"
                type="text"
                disabled
              />
            </div>
            <div className="insert-image-field">
              <label htmlFor={dimensionsInputId}>Dimensions</label>
              <input
                id={dimensionsInputId}
                className="insert-image-metadata-input"
                type="text"
                disabled
              />
            </div>
            <div className="insert-image-field">
              <label htmlFor={sizeInputId}>Size</label>
              <input
                id={sizeInputId}
                className="insert-image-metadata-input"
                type="text"
                disabled
              />
            </div>
          </div>
          {/* Preview stays inert for the same reason: rendering it would
              mean loading the image through a path the API does not exist
              for yet — no request may originate from the dialog (design
              §8). The post-insertion preview renders in the article
              preview pane (task 6.3's pipeline), not here. */}
          <div className="insert-image-field">
            <p className="insert-image-metadata-label">Preview</p>
            <div className="insert-image-preview">
              Unavailable — the image preview appears when the image API is
              available.
            </div>
          </div>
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