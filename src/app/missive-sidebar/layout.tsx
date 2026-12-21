import Script from "next/script";
import { MissiveThemeBoot } from "./MissiveThemeBoot";
import "./missive-sidebar.css";

export default function MissiveSidebarLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      {/* Apply the sidebar scope before first paint so the dashboard cream
          background never flashes inside Missive's iframe. */}
      <script
        dangerouslySetInnerHTML={{
          __html: `document.documentElement.setAttribute("data-missive-sidebar","1");`,
        }}
      />
      {/* Missive iframe bridge: theme variables + the Missive JS API. */}
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="https://integrations.missiveapp.com/missive.css" />
      <Script src="https://integrations.missiveapp.com/missive.js" strategy="afterInteractive" />
      <MissiveThemeBoot />
      {children}
    </>
  );
}
