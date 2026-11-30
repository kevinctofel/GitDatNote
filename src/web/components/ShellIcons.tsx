import type { ReactNode } from "react";

/**
 * Line icons for the application shell (design task 2.1).
 *
 * All icons are decorative (`aria-hidden`); the buttons that carry them
 * supply their own accessible names. Strokes follow `currentColor`, so
 * theme token colors apply through the parent's `color`.
 */
export interface ShellIconProps {
  size?: number;
  className?: string;
}

function LineIcon({
  size = 20,
  className,
  children,
}: ShellIconProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {children}
    </svg>
  );
}

/** Brand mark: the pen nib from the approved UI reference (design §2). */
export function PenNibIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M12 2.75C8.9 6.1 6.5 9.2 6.5 12.8a5.5 5.5 0 0 0 11 0c0-3.6-2.4-6.7-5.5-10.05Z" />
      <circle cx="12" cy="14.2" r="1.4" />
      <path d="M12 15.6v2.7" />
    </LineIcon>
  );
}

export function MenuIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M4 6h16" />
      <path d="M4 12h16" />
      <path d="M4 18h16" />
    </LineIcon>
  );
}

export function CloseIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    </LineIcon>
  );
}

/** Articles: a document. */
export function ArticlesIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
      <path d="M9 13h6" />
      <path d="M9 17h4" />
    </LineIcon>
  );
}

/** Drafts: a pencil. */
export function DraftsIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M17 3a2.828 2.828 0 1 1 4 4L7 17l-4 1 1-4Z" />
    </LineIcon>
  );
}

/** Published: a checked document. */
export function PublishedIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="m8.5 12.2 2.4 2.4 4.6-4.8" />
    </LineIcon>
  );
}

/** Sites: a globe. */
export function SitesIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a13.5 13.5 0 0 1 0 18 13.5 13.5 0 0 1 0-18" />
    </LineIcon>
  );
}

/** Help: a question mark. */
export function HelpIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.2 9a3 3 0 0 1 5.8 1c0 1.9-2.8 2.7-2.8 4" />
      <path d="M12 17h.01" />
    </LineIcon>
  );
}

/** Settings: the gear used by the existing Settings hub entry. */
export function GearIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </LineIcon>
  );
}

/** External link: the Connect GitHub action (design task 2.3, §5.1). */
export function ExternalLinkIcon(props: ShellIconProps): JSX.Element {
  return (
    <LineIcon {...props}>
      <path d="M14 4h6v6" />
      <path d="M20 4 10 14" />
      <path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
    </LineIcon>
  );
}
