// /missive-sidebar — the 320px Demo Coordinator iframe page. AppShell skips its
// nav for this path; auth is the #auth= fragment exchanged client-side (never a
// server-visible URL param), with a session-cookie fallback for direct opens.

import Script from "next/script";
import { SidebarClient } from "./SidebarClient";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Demo Coordinator",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};

export default function MissiveSidebarPage() {
  return (
    <>
      {/* Missive iframe bridge: theme variables + the Missive JS API. */}
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="https://integrations.missiveapp.com/missive.css" />
      <Script src="https://integrations.missiveapp.com/missive.js" strategy="afterInteractive" />
      <SidebarClient />
    </>
  );
}
