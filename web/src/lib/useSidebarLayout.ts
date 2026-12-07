import { useCallback, useEffect, useRef, useState } from "preact/hooks";

/**
 * The sidebar is laid out at this fixed design width and then *scaled* (CSS `zoom`) to
 * whatever width the user drags it to, so widening it enlarges text and controls
 * proportionally instead of stretching buttons sideways.
 */
export const SIDEBAR_BASE_W = 300;
export const SIDEBAR_DEFAULT_W = 330; // 110%
export const SIDEBAR_MIN_W = Math.round(SIDEBAR_BASE_W * 0.85);
export const SIDEBAR_MAX_W = Math.round(SIDEBAR_BASE_W * 1.75);
export const SIDEBAR_RAIL_W = 52;
export const MOBILE_BREAKPOINT = 820;
/** Dragging the handle left of this x-position snaps the sidebar to the icon rail. */
const SNAP_COLLAPSE_X = 150;
const STORAGE_KEY = "loglog.sidebar.v2";
/** v1 stored a stretch width; keep the user's collapse/section state but not that width. */
const LEGACY_STORAGE_KEY = "loglog.sidebar.v1";

interface Persisted {
  width: number;
  collapsed: boolean;
  closedSections: string[];
}

function load(): Persisted {
  const fallback: Persisted = { width: SIDEBAR_DEFAULT_W, collapsed: false, closedSections: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const legacy = raw ? null : localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw && !legacy) return fallback;
    const p = JSON.parse((raw || legacy) as string) as Partial<Persisted>;
    return {
      width: raw && typeof p.width === "number" ? p.width : fallback.width,
      collapsed: !!p.collapsed,
      closedSections: Array.isArray(p.closedSections) ? p.closedSections : [],
    };
  } catch {
    return fallback;
  }
}

function maxWidth() {
  // Always leave a usable chart canvas next to the sidebar.
  return Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, window.innerWidth - 420));
}

function clampWidth(w: number) {
  return Math.round(Math.min(maxWidth(), Math.max(SIDEBAR_MIN_W, w)));
}

/**
 * Width / collapse / per-section open state for the left sidebar, persisted per browser.
 * Returns pointer + keyboard handlers for a `role="separator"` drag handle.
 */
export function useSidebarLayout() {
  const initial = useRef(load()).current;
  /**
   * The user's *preferred* width (what gets persisted). The rendered width is this clamped to
   * the current window, so briefly narrowing the window never overwrites the preference.
   */
  const [preferredWidth, setWidth] = useState(() =>
    Math.min(SIDEBAR_MAX_W, Math.max(SIDEBAR_MIN_W, initial.width))
  );
  const [viewportW, setViewportW] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280
  );
  const isMobile = viewportW <= MOBILE_BREAKPOINT;
  const width = clampWidth(preferredWidth);
  const [collapsed, setCollapsed] = useState(initial.collapsed);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [closedSections, setClosedSections] = useState<string[]>(initial.closedSections);
  const [resizing, setResizing] = useState(false);
  const preferredRef = useRef(preferredWidth);
  preferredRef.current = preferredWidth;

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ width: preferredWidth, collapsed, closedSections }));
    } catch {
      // storage unavailable (private window) — layout still works, just not remembered
    }
  }, [preferredWidth, collapsed, closedSections]);

  // Re-render on window resize so the rendered width re-clamps (the preference is untouched).
  useEffect(() => {
    const onResize = () => {
      const w = window.innerWidth;
      setViewportW(w);
      if (w > MOBILE_BREAKPOINT) setMobileOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Lock background scroll and allow Escape to dismiss when mobile drawer is open.
  useEffect(() => {
    if (!isMobile || !mobileOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener("keydown", onKey);
    };
  }, [isMobile, mobileOpen]);

  const onPointerDown = useCallback((e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    setResizing(true);
    // If the drag ends in a collapse, expanding again should restore this width,
    // not whatever clamped minimum the pointer passed through on the way.
    const startWidth = preferredRef.current;

    const onMove = (ev: PointerEvent) => {
      if (ev.clientX < SNAP_COLLAPSE_X) {
        setCollapsed(true);
        setWidth(startWidth);
      } else {
        setCollapsed(false);
        setWidth(clampWidth(ev.clientX));
      }
    };
    const onUp = (ev: PointerEvent) => {
      handle.releasePointerCapture(ev.pointerId);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      setResizing(false);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  }, []);

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      const step = e.shiftKey ? 48 : 16;
      let handled = true;
      if (e.key === "ArrowLeft") {
        if (collapsed) handled = false;
        else if (width - step < SIDEBAR_MIN_W) setCollapsed(true);
        else setWidth(clampWidth(width - step));
      } else if (e.key === "ArrowRight") {
        if (collapsed) setCollapsed(false);
        else setWidth(clampWidth(width + step));
      } else if (e.key === "Home") {
        setCollapsed(false);
        setWidth(SIDEBAR_MIN_W);
      } else if (e.key === "End") {
        setCollapsed(false);
        setWidth(maxWidth());
      } else if (e.key === "Enter" || e.key === " ") {
        setCollapsed(!collapsed);
      } else {
        handled = false;
      }
      if (handled) e.preventDefault();
    },
    [collapsed, width]
  );

  const resetWidth = useCallback(() => {
    setCollapsed(false);
    setWidth(SIDEBAR_DEFAULT_W);
  }, []);

  const toggleSection = useCallback((id: string) => {
    setClosedSections((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }, []);

  return {
    width,
    /** Rendered width ÷ design width — the zoom factor applied to the sidebar contents. */
    scale: isMobile ? 1 : width / SIDEBAR_BASE_W,
    isMobile,
    mobileOpen,
    setMobileOpen,
    collapsed,
    setCollapsed,
    effectiveWidth: isMobile ? 0 : collapsed ? SIDEBAR_RAIL_W : width,
    resizing,
    isSectionOpen: (id: string) => !closedSections.includes(id),
    toggleSection,
    handleProps: { onPointerDown, onKeyDown, onDblClick: resetWidth },
    maxWidth,
  };
}
