// /missive-sidebar — the 320px Demo Coordinator iframe page. AppShell skips its
// nav for this path; auth is the #auth= fragment exchanged client-side (never a
// server-visible URL param), with a session-cookie fallback for direct opens.
// Theme CSS/JS live on the layout so error/loading states match Missive too.

import { SidebarClient } from "./SidebarClient";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Demo Coordinator",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};

export default function MissiveSidebarPage() {
  return <SidebarClient />;
}
