// Theme helpers for the Missive Demo Coordinator iframe. Missive's JS bridge
// sets html[data-theme] to the first segment of the active theme name
// ("dark", "light", "light-dark-sidebar" → "light") and writes --missive-*
// CSS variables onto the document element.

export type MissiveSidebarTheme = "light" | "dark";

/** Missive sends names like "dark", "light", or "light-dark-sidebar". */
export function normalizeMissiveTheme(theme: string | null | undefined): MissiveSidebarTheme {
  const head = String(theme ?? "")
    .trim()
    .toLowerCase()
    .split("-")[0];
  return head === "dark" ? "dark" : "light";
}

/** Direct-open fallback when Missive has not reported a theme yet. */
export function themeFromPrefersColorScheme(prefersDark: boolean): MissiveSidebarTheme {
  return prefersDark ? "dark" : "light";
}
