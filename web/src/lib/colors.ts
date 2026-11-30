/**
 * Categorical run / series colours.
 *
 * Eight hues in a fixed order, each stepped separately for the light and dark chart
 * surfaces (#ffffff / #161b22). The set passes the dataviz palette validator in both
 * modes: lightness band, chroma floor, adjacent colour-blind separation (ΔE ≥ 10),
 * normal-vision floor (ΔE ≥ 20) and, in dark mode, 3:1 contrast. Four light-mode steps sit
 * under 3:1 on white, which is why every chart keeps a named legend and a Stats table.
 *
 * None of these hues is the UI accent (indigo), so "selected" never looks like "run 1".
 */
export const SERIES_PALETTE_LIGHT = [
  "#257de0", // blue
  "#f47230", // orange
  "#00b894", // aqua
  "#f2a600", // yellow
  "#ee7fac", // magenta
  "#008a17", // green
  "#6a4ce2", // violet
  "#ec4647", // red
];

export const SERIES_PALETTE_DARK = [
  "#338ced", // blue
  "#e76624", // orange
  "#00a888", // aqua
  "#d28e05", // yellow
  "#e24d8b", // magenta
  "#0aac23", // green
  "#9887ef", // violet
  "#eb6263", // red
];

/** Whether the dashboard is currently rendering its dark theme (explicit or via "system"). */
export function isDarkTheme(): boolean {
  if (typeof document === "undefined") return true;
  const t = document.documentElement.getAttribute("data-theme") || "dark";
  if (t === "system") return !window.matchMedia?.("(prefers-color-scheme: light)").matches;
  return t !== "light";
}

export function seriesPalette(): string[] {
  return isDarkTheme() ? SERIES_PALETTE_DARK : SERIES_PALETTE_LIGHT;
}

/**
 * Colour follows the entity: a run keeps its slot (its index among all runs) no matter
 * which other runs are hidden or filtered. Past eight runs the hues repeat, and
 * `getRunDash` adds a dash pattern so repeated hues stay distinguishable.
 */
export function getRunColor(runKey: string, index: number, overrides: Record<string, string> = {}): string {
  if (overrides[runKey]) return overrides[runKey];
  const palette = seriesPalette();
  return palette[((index % palette.length) + palette.length) % palette.length];
}

const OVERFLOW_DASHES: number[][] = [[7, 4], [2, 3], [9, 3, 2, 3]];

/** Secondary encoding for runs 9+ (which reuse a hue): solid for the first eight. */
export function getRunDash(index: number): number[] | undefined {
  const cycle = Math.floor(index / SERIES_PALETTE_DARK.length);
  return cycle === 0 ? undefined : OVERFLOW_DASHES[(cycle - 1) % OVERFLOW_DASHES.length];
}

/**
 * Map a theme-stepped palette colour to its light-surface step. Used by exporters that
 * always draw on white (publication SVG) so the output doesn't depend on the UI theme.
 * User-picked colours pass through unchanged.
 */
export function toLightSeriesColor(color: string): string {
  const i = SERIES_PALETTE_DARK.indexOf(color.toLowerCase());
  return i >= 0 ? SERIES_PALETTE_LIGHT[i] : color;
}
