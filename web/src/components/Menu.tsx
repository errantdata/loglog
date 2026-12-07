import type { ComponentChildren } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "./Icons";

interface MenuProps {
  /** Visible trigger text. Name the menu after what is inside it ("Export", "Axes"), never "More". */
  label: ComponentChildren;
  icon?: IconName;
  /** Tooltip listing the menu's contents, so the trigger is self-explanatory before opening. */
  title: string;
  /** Accent dot: this panel overrides something the menu controls. */
  indicator?: boolean;
  align?: "left" | "right";
  width?: number;
  children: (close: () => void) => ComponentChildren;
}

/** Small labelled dropdown used to keep panel headers minimal. Closes on outside click / Escape. */
export function Menu({ label, icon, title, indicator, align = "right", width = 220, children }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [shiftX, setShiftX] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  // Keep popover strictly inside the viewport horizontally (crucial on narrow mobile screens).
  useLayoutEffect(() => {
    if (!open || !popRef.current) {
      setShiftX(0);
      return;
    }
    const rect = popRef.current.getBoundingClientRect();
    const pad = 10;
    let dx = 0;
    if (rect.left < pad) {
      dx = pad - rect.left;
    } else if (rect.right > window.innerWidth - pad) {
      dx = window.innerWidth - pad - rect.right;
    }
    setShiftX(Math.round(dx));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    const first = wrapRef.current?.querySelector<HTMLElement>(
      ".menu-pop button:not(:disabled), .menu-pop select, .menu-pop input"
    );
    first?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };

  return (
    <div class="menu" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        class={`btn menu-trigger ${open ? "open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        title={title}
        onClick={() => setOpen((o) => !o)}
      >
        {icon && <Icon name={icon} size={13} />}
        <span>{label}</span>
        {indicator && <span class="menu-dot" title="Customized for this panel" />}
        <Icon name="caret" size={11} class="menu-caret" />
      </button>
      {open && (
        <div
          ref={popRef}
          id={popId}
          class={`menu-pop ${align}`}
          role="dialog"
          aria-label={typeof label === "string" ? label : title}
          style={{
            width: `${width}px`,
            transform: shiftX ? `translateX(${shiftX}px)` : undefined,
          }}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

export function MenuLabel({ children }: { children: ComponentChildren }) {
  return <div class="menu-label">{children}</div>;
}

export function MenuSep() {
  return <div class="menu-sep" role="separator" />;
}

export function MenuItem({
  onClick,
  children,
  hint,
  danger,
  disabled,
  icon,
}: {
  onClick: () => void;
  children: ComponentChildren;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  icon?: IconName;
}) {
  return (
    <button type="button" class={`menu-item ${danger ? "danger" : ""}`} disabled={disabled} onClick={onClick}>
      {icon && <Icon name={icon} size={14} />}
      <span class="menu-item-text">{children}</span>
      {hint && <span class="menu-item-hint">{hint}</span>}
    </button>
  );
}

/** Label-left / segmented-control-right row (e.g. "Y scale  [Linear|Log]"). */
export function MenuSegment<T extends string | number | boolean>({
  label,
  value,
  options,
  onChange,
  disabled,
  title,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <div class="menu-row" title={title}>
      <span class="menu-row-label">{label}</span>
      <div class="pill-group full" role="group" aria-label={label}>
        {options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            class={`btn ${o.value === value ? "active" : ""}`}
            aria-pressed={o.value === value}
            disabled={disabled}
            onClick={() => o.value !== value && onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
