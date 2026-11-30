import type { ComponentChildren } from "preact";
import { Icon } from "./Icons";

interface SidebarSectionProps {
  id: string;
  title: string;
  count?: string | number;
  open: boolean;
  onToggle: (id: string) => void;
  /** Buttons shown at the right of the header (clicks don't toggle the section). */
  actions?: ComponentChildren;
  hint?: string;
  children: ComponentChildren;
}

export function SidebarSection({ id, title, count, open, onToggle, actions, hint, children }: SidebarSectionProps) {
  const bodyId = `sidebar-sec-${id}`;
  return (
    <section class={`sidebar-section ${open ? "" : "closed"}`}>
      <div class="sidebar-section-head">
        <button
          type="button"
          class="sidebar-section-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          title={hint}
          onClick={() => onToggle(id)}
        >
          <Icon name="chevron" size={12} class="sidebar-chevron" />
          <span>{title}</span>
          {count !== undefined && <span class="sidebar-count">{count}</span>}
        </button>
        {open && actions && <div class="sidebar-section-actions">{actions}</div>}
      </div>
      {open && (
        <div class="sidebar-section-body" id={bodyId}>
          {children}
        </div>
      )}
    </section>
  );
}
