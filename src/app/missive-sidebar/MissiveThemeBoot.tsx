"use client";

// Marks <html> so missive-sidebar.css can override the dashboard palette, then
// follows Missive's theme. missive.js already writes data-theme and --missive-*
// variables; this bootstraps a fallback before that handshake and covers
// direct opens outside Missive.

import { useEffect } from "react";
import {
  normalizeMissiveTheme,
  themeFromPrefersColorScheme,
} from "@/lib/demo-coordinator/missive-theme";

type MissiveThemeApi = {
  on?: (
    event: string,
    callback: (payload: string) => void,
    options?: { retroactive?: boolean }
  ) => void;
};

function applyTheme(theme: "light" | "dark", fallback: boolean) {
  const html = document.documentElement;
  html.setAttribute("data-theme", theme);
  if (fallback) html.setAttribute("data-theme-fallback", "1");
  else html.removeAttribute("data-theme-fallback");
}

export function MissiveThemeBoot() {
  useEffect(() => {
    const html = document.documentElement;
    html.setAttribute("data-missive-sidebar", "1");

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const applyFallback = () => {
      if (html.getAttribute("data-theme") && !html.hasAttribute("data-theme-fallback")) {
        return;
      }
      applyTheme(themeFromPrefersColorScheme(media.matches), true);
    };
    applyFallback();

    let cancelled = false;
    let tries = 0;
    const bindMissive = () => {
      const missive = (window as unknown as { Missive?: MissiveThemeApi }).Missive;
      if (!missive?.on) return false;
      missive.on(
        "change:theme",
        (theme: string) => {
          applyTheme(normalizeMissiveTheme(theme), false);
        },
        { retroactive: true }
      );
      return true;
    };

    const timer = window.setInterval(() => {
      tries += 1;
      if (cancelled || bindMissive() || tries > 100) window.clearInterval(timer);
    }, 50);
    bindMissive();

    const onMedia = () => applyFallback();
    media.addEventListener("change", onMedia);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      media.removeEventListener("change", onMedia);
      html.removeAttribute("data-missive-sidebar");
      html.removeAttribute("data-theme-fallback");
    };
  }, []);

  return null;
}
