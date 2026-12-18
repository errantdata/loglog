import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getRunColor } from "../lib/colors";
import { defaultSortDirForKey, detectSweepBundles, type SweepBundle } from "../lib/runs";
import type {
  DashboardViewConfig,
  DeselectedRunsDisplay,
  RunMeta,
  RunSortBy,
  RunSortDir,
} from "../lib/types";
import { Icon } from "./Icons";

interface RunSelectorProps {
  /** Sorted, regex-filtered runs currently shown in the selector. */
  matchingRuns: RunMeta[];
  /** Canonical full run list (used for stable color indexing & total counts). */
  allRuns: RunMeta[];
  /** Top-level watched root directories (used to detect nested sweep subdirectories accurately). */
  roots?: string[];
  view: DashboardViewConfig;
  runFilter: string;
  onChangeFilter: (q: string) => void;
  onUpdateView: (
    patch: Partial<DashboardViewConfig> | ((prev: DashboardViewConfig) => DashboardViewConfig)
  ) => void;
  onInspectRun: (runKey: string) => void;
}

function TriCheckbox({
  checked,
  indeterminate,
  title,
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  indeterminate: boolean;
  title: string;
  ariaLabel: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      title={title}
      aria-label={ariaLabel}
      onClick={(e) => e.stopPropagation()}
      onChange={onChange}
    />
  );
}

export function RunSelector({
  matchingRuns,
  allRuns,
  roots = [],
  view,
  runFilter,
  onChangeFilter,
  onUpdateView,
  onInspectRun,
}: RunSelectorProps) {
  const [expandedBundles, setExpandedBundles] = useState<Record<string, boolean>>({});

  const sortBy: RunSortBy = view.runSortBy || "updated";
  const sortDir: RunSortDir = view.runSortDir || defaultSortDirForKey(sortBy);
  const deselectedDisplay: DeselectedRunsDisplay = view.deselectedRunsDisplay || "hide";
  const bundleSweeps = view.bundleSweeps ?? true;

  const hiddenSet = useMemo(() => new Set(view.hiddenRuns), [view.hiddenRuns]);
  const colorIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    allRuns.forEach((r, idx) => m.set(r.run_key, idx));
    return m;
  }, [allRuns]);

  const { items, bundles } = useMemo(
    () => detectSweepBundles(matchingRuns, view.runAliases, roots),
    [matchingRuns, view.runAliases, roots]
  );

  // Collect numeric summary metrics for "Sort by metric" dropdown (KPI slots first, then others)
  const sortableMetrics = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const slot of view.kpiSlots || []) {
      if (!slot.metric || slot.metric.startsWith("$") || seen.has(slot.metric)) continue;
      if (allRuns.some((r) => typeof r.summary?.[slot.metric] === "number")) {
        seen.add(slot.metric);
        out.push(slot.metric);
      }
    }
    const extra: string[] = [];
    for (const r of allRuns) {
      for (const [k, v] of Object.entries(r.summary || {})) {
        if (typeof v === "number" && Number.isFinite(v) && !seen.has(k)) {
          seen.add(k);
          extra.push(k);
        }
      }
    }
    extra.sort((a, b) => a.localeCompare(b));
    return [...out, ...extra].slice(0, 28);
  }, [allRuns, view.kpiSlots]);

  const allSweepKeys = useMemo(() => {
    const s = new Set<string>();
    for (const b of bundles) {
      for (const r of b.runs) s.add(r.run_key);
    }
    return s;
  }, [bundles]);

  const anySweepSelected = useMemo(() => {
    for (const rk of allSweepKeys) {
      if (!hiddenSet.has(rk)) return true;
    }
    return false;
  }, [allSweepKeys, hiddenSet]);

  const toggleRun = (runKey: string) => {
    onUpdateView((prev) => {
      const exists = prev.hiddenRuns.includes(runKey);
      return {
        ...prev,
        hiddenRuns: exists
          ? prev.hiddenRuns.filter((x) => x !== runKey)
          : [...prev.hiddenRuns, runKey],
      };
    });
  };

  const setKeysVisibility = (keys: string[], show: boolean) => {
    const keySet = new Set(keys);
    onUpdateView((prev) => {
      if (show) {
        return { ...prev, hiddenRuns: prev.hiddenRuns.filter((rk) => !keySet.has(rk)) };
      }
      const next = new Set(prev.hiddenRuns);
      for (const rk of keys) next.add(rk);
      return { ...prev, hiddenRuns: Array.from(next) };
    });
  };

  const toggleBundleSelection = (bundle: SweepBundle) => {
    const keys = bundle.runs.map((r) => r.run_key);
    const anyVisible = keys.some((k) => !hiddenSet.has(k));
    setKeysVisibility(keys, !anyVisible);
  };

  const toggleAllSweeps = () => {
    setKeysVisibility(Array.from(allSweepKeys), !anySweepSelected);
  };

  const isBundleExpanded = (bundle: SweepBundle): boolean => {
    if (bundle.id in expandedBundles) return expandedBundles[bundle.id];
    // Collapse sweep bundles with 4+ runs by default so main runs stay clean and scannable
    return bundle.runs.length <= 3;
  };

  const renderRunRow = (r: RunMeta, nested = false) => {
    const idx = colorIndexMap.get(r.run_key) ?? 0;
    const color = getRunColor(r.run_key, idx, view.runColors);
    const isHidden = hiddenSet.has(r.run_key);
    const isPinned = allRuns.length >= 2 && view.baselineRunKey === r.run_key;
    const label = view.runAliases[r.run_key] || r.name;
    return (
      <div
        key={r.run_key}
        class={`sidebar-run-row ${isHidden ? "hidden-run" : ""} ${nested ? "nested" : ""}`}
      >
        <input
          type="checkbox"
          checked={!isHidden}
          title={isHidden ? "Select run" : "Deselect run"}
          aria-label={isHidden ? `Select ${label}` : `Deselect ${label}`}
          onChange={() => toggleRun(r.run_key)}
        />
        <label title="Change run color" class="color-swatch-wrap">
          <span class="color-swatch" style={{ background: color }} />
          <input
            type="color"
            value={color}
            onInput={(e) =>
              onUpdateView((prev) => ({
                ...prev,
                runColors: { ...prev.runColors, [r.run_key]: (e.target as HTMLInputElement).value },
              }))
            }
          />
        </label>
        <button
          type="button"
          class="sidebar-run-name"
          title={`${label} (step ${r.last_step}) — click to inspect`}
          onClick={() => onInspectRun(r.run_key)}
        >
          {label}
        </button>
        {allRuns.length >= 2 && (
          <button
            type="button"
            class={`btn xs ${isPinned ? "active" : "ghost"}`}
            title={isPinned ? "Baseline for delta (Δ) panels" : "Set as baseline for delta (Δ) panels"}
            aria-label={isPinned ? `${label} is the baseline` : `Set ${label} as baseline`}
            aria-pressed={isPinned}
            onClick={() => onUpdateView({ baselineRunKey: r.run_key })}
          >
            <Icon name={isPinned ? "starFilled" : "star"} size={13} />
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      {allRuns.length > 1 && (
        <div class="sidebar-run-controls">
          <div class="sidebar-filter-wrap">
            <input
              class="input full"
              placeholder="Filter runs (regex)…"
              value={runFilter}
              onInput={(e) => onChangeFilter((e.target as HTMLInputElement).value)}
            />
            {runFilter && (
              <button
                type="button"
                class="sidebar-filter-clear"
                title="Clear filter"
                aria-label="Clear run filter"
                onClick={() => onChangeFilter("")}
              >
                ×
              </button>
            )}
          </div>

          <div class="sidebar-run-sort">
            <select
              class="select full"
              aria-label="Sort runs by"
              title="Sort runs in selector, KPIs, and chart legends"
              value={sortBy}
              onChange={(e) => {
                const next = (e.target as HTMLSelectElement).value as RunSortBy;
                onUpdateView({ runSortBy: next, runSortDir: defaultSortDirForKey(next) });
              }}
            >
              <option value="updated">Sort: Recently updated</option>
              <option value="created">Sort: Created time</option>
              <option value="name">Sort: Name</option>
              <option value="steps">Sort: Steps</option>
              {sortableMetrics.length > 0 && (
                <optgroup label="By metric">
                  {sortableMetrics.map((m) => (
                    <option key={m} value={`metric:${m}`}>
                      Sort: {m}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <button
              type="button"
              class="btn icon"
              title={sortDir === "asc" ? "Ascending (click to flip)" : "Descending (click to flip)"}
              aria-label={`Sort direction: ${sortDir === "asc" ? "ascending" : "descending"}`}
              onClick={() => onUpdateView({ runSortDir: sortDir === "asc" ? "desc" : "asc" })}
            >
              <Icon name={sortDir === "asc" ? "arrowUp" : "arrowDown"} size={13} />
            </button>
          </div>

          <div class="sidebar-row sidebar-run-pref">
            <span class="sidebar-label" title="How deselected runs appear in KPI cards and charts">
              Off runs
            </span>
            <div class="pill-group full" role="group" aria-label="Deselected runs display">
              <button
                type="button"
                class={`btn ${deselectedDisplay === "hide" ? "active" : ""}`}
                aria-pressed={deselectedDisplay === "hide"}
                title="Hide deselected runs completely from KPIs and plots"
                onClick={() => onUpdateView({ deselectedRunsDisplay: "hide" })}
              >
                Hide
              </button>
              <button
                type="button"
                class={`btn ${deselectedDisplay === "dim" ? "active" : ""}`}
                aria-pressed={deselectedDisplay === "dim"}
                title="Show deselected runs greyed out in KPIs and dimmed on plots"
                onClick={() => onUpdateView({ deselectedRunsDisplay: "dim" })}
              >
                Grey out
              </button>
            </div>
          </div>

          {bundles.length > 0 && (
            <div class="sidebar-sweep-bar">
              <label
                class="sidebar-check"
                title="Intelligently bundle runs detected as part of a hyperparameter, folder, or group sweep"
              >
                <input
                  type="checkbox"
                  checked={bundleSweeps}
                  onChange={(e) =>
                    onUpdateView({ bundleSweeps: (e.target as HTMLInputElement).checked })
                  }
                />
                <span>
                  Bundle sweeps ({bundles.length})
                </span>
              </label>
              <button
                type="button"
                class="btn sm"
                title={
                  anySweepSelected
                    ? "Deselect all runs inside detected sweep bundles"
                    : "Re-select all runs inside detected sweep bundles"
                }
                onClick={toggleAllSweeps}
              >
                {anySweepSelected ? "Exclude sweeps" : "Include sweeps"}
              </button>
            </div>
          )}
        </div>
      )}

      <div class="sidebar-run-list">
        {matchingRuns.length === 0 ? (
          <div class="sidebar-empty">
            {runFilter.trim() ? `No runs match “${runFilter}”` : "No runs found yet."}
          </div>
        ) : bundleSweeps && bundles.length > 0 ? (
          items.map((item) => {
            if (item.kind === "run") return renderRunRow(item.run, false);
            const { bundle } = item;
            const visibleCount = bundle.runs.filter((r) => !hiddenSet.has(r.run_key)).length;
            const allChecked = visibleCount === bundle.runs.length;
            const someChecked = visibleCount > 0 && !allChecked;
            const expanded = isBundleExpanded(bundle);
            const previewColors = bundle.runs.slice(0, 3).map((r) => {
              const idx = colorIndexMap.get(r.run_key) ?? 0;
              return getRunColor(r.run_key, idx, view.runColors);
            });

            return (
              <div
                key={bundle.id}
                class={`sidebar-sweep-bundle ${visibleCount === 0 ? "all-hidden" : ""}`}
              >
                <div
                  class="sidebar-sweep-head"
                  role="button"
                  tabIndex={0}
                  aria-expanded={expanded}
                  title={`${bundle.label} (${bundle.runs.length} runs · ${bundle.reason}) — click to ${expanded ? "collapse" : "expand"}`}
                  onClick={() =>
                    setExpandedBundles((prev) => ({ ...prev, [bundle.id]: !expanded }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setExpandedBundles((prev) => ({ ...prev, [bundle.id]: !expanded }));
                    }
                  }}
                >
                  <TriCheckbox
                    checked={allChecked}
                    indeterminate={someChecked}
                    title={visibleCount > 0 ? `Exclude all ${bundle.runs.length} runs in ${bundle.label}` : `Include all ${bundle.runs.length} runs in ${bundle.label}`}
                    ariaLabel={visibleCount > 0 ? `Exclude sweep ${bundle.label}` : `Include sweep ${bundle.label}`}
                    onChange={() => toggleBundleSelection(bundle)}
                  />
                  <Icon
                    name="chevron"
                    size={11}
                    class={`sidebar-sweep-chevron ${expanded ? "open" : ""}`}
                  />
                  <span class="sidebar-sweep-dots" aria-hidden="true">
                    {previewColors.map((c, i) => (
                      <span key={i} class="sidebar-sweep-dot" style={{ background: c }} />
                    ))}
                  </span>
                  <div class="sidebar-sweep-info">
                    <span class="sidebar-sweep-title">{bundle.label}</span>
                    <span class="sidebar-sweep-meta">{bundle.reason}</span>
                  </div>
                  <span class="sidebar-count" title={`${visibleCount} of ${bundle.runs.length} selected`}>
                    {visibleCount === bundle.runs.length
                      ? bundle.runs.length
                      : `${visibleCount}/${bundle.runs.length}`}
                  </span>
                </div>
                {expanded && (
                  <div class="sidebar-sweep-body">
                    {bundle.runs.map((r) => renderRunRow(r, true))}
                  </div>
                )}
              </div>
            );
          })
        ) : (
          matchingRuns.map((r) => renderRunRow(r, false))
        )}
      </div>
    </>
  );
}
