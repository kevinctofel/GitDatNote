import { useEffect, useState } from "react";

/**
 * Responsive shell layouts (design-gitdatnote-ui task 2.1).
 *
 * - `desktop` (>= 1024px): persistent 248px sidebar.
 * - `tablet` (640-1023px): icon rail; full navigation in an overlay drawer.
 * - `mobile` (< 640px): compact top bar; full-height drawer.
 */
export type ShellLayout = "desktop" | "tablet" | "mobile";

export function getShellLayout(width: number): ShellLayout {
  if (width >= 1024) return "desktop";
  if (width >= 640) return "tablet";
  return "mobile";
}

/** Tracks the active shell layout against the viewport width. */
export function useShellLayout(): ShellLayout {
  const [layout, setLayout] = useState<ShellLayout>(() =>
    getShellLayout(window.innerWidth),
  );

  useEffect(() => {
    const update = () => setLayout(getShellLayout(window.innerWidth));
    const listeners: { media: MediaQueryList; remove: () => void }[] = [];
    if (typeof window.matchMedia === "function") {
      for (const query of ["(min-width: 640px)", "(min-width: 1024px)"]) {
        const media = window.matchMedia(query);
        if (typeof media.addEventListener === "function") {
          media.addEventListener("change", update);
          listeners.push({
            media,
            remove: () => media.removeEventListener("change", update),
          });
        }
      }
    }
    window.addEventListener("resize", update);
    return () => {
      for (const listener of listeners) listener.remove();
      window.removeEventListener("resize", update);
    };
  }, []);

  return layout;
}
