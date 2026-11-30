import { useEffect, useState } from "preact/hooks";

export type ThemeSetting = "dark" | "light" | "system";

/**
 * Resolves the theme setting to "dark" | "light", following OS changes while the setting is
 * "system". Components that bake colours into canvases (uPlot) or memoise run colours must
 * depend on this value, not on the raw setting, or an OS light/dark switch is missed.
 */
export function useResolvedTheme(setting: ThemeSetting | undefined): "dark" | "light" {
  const query = typeof window !== "undefined" ? window.matchMedia?.("(prefers-color-scheme: light)") : undefined;
  const [osLight, setOsLight] = useState(() => Boolean(query?.matches));

  useEffect(() => {
    if (!query) return;
    const onChange = (e: MediaQueryListEvent) => setOsLight(e.matches);
    query.addEventListener("change", onChange);
    setOsLight(query.matches);
    return () => query.removeEventListener("change", onChange);
  }, [query]);

  if (setting === "light") return "light";
  if (setting === "system") return osLight ? "light" : "dark";
  return "dark";
}
