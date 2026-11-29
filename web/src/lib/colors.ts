export const SERIES_PALETTE = [
  "#58a6ff", // :6007 blue
  "#3fb950", // :6007 green
  "#f0b429", // :6007 gold
  "#f78166", // coral
  "#bc8cff", // violet
  "#39c5cf", // cyan
  "#ff7b72", // red
  "#56d364", // bright green
  "#d2a8ff", // lavender
  "#ffa657", // orange
  "#79c0ff", // sky
  "#e3b341", // amber
];

export function getRunColor(
  runKey: string,
  index: number,
  overrides: Record<string, string> = {}
): string {
  if (overrides[runKey]) return overrides[runKey];
  return SERIES_PALETTE[index % SERIES_PALETTE.length];
}
