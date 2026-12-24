import type { Metadata } from "next";
import { BotIdClient } from "botid/client";
import { AppShell } from "@/components/app-shell";
import "./globals.css";

const protectedRoutes = [
  { path: "/api/auth", method: "*" },
  { path: "/api/admin/*", method: "*" },
  { path: "/api/agents", method: "*" },
  { path: "/api/agents/*", method: "*" },
  { path: "/api/blasts", method: "*" },
  { path: "/api/blasts/*", method: "*" },
  { path: "/api/ceo/*", method: "*" },
  { path: "/api/closer/*", method: "*" },
  { path: "/api/confirmations", method: "*" },
  { path: "/api/confirmations/send", method: "POST" },
  { path: "/api/credits", method: "*" },
  { path: "/api/deals", method: "*" },
  { path: "/api/demos", method: "*" },
  { path: "/api/demos/*", method: "*" },
  { path: "/api/economics", method: "GET" },
  { path: "/api/expenses", method: "*" },
  { path: "/api/ghl/*", method: "*" },
  { path: "/api/import", method: "POST" },
  { path: "/api/kpis", method: "GET" },
  { path: "/api/payments", method: "POST" },
  { path: "/api/payroll", method: "*" },
  { path: "/api/reconcile", method: "POST" },
  { path: "/api/scoreboard", method: "GET" },
  { path: "/api/settings", method: "*" },
  { path: "/api/smartlead/*", method: "POST" },
  { path: "/api/team", method: "*" },
  { path: "/api/verify", method: "*" },
  { path: "/api/verify/*", method: "*" },
  { path: "/api/weeks", method: "*" },
];

export const metadata: Metadata = {
  title: "Grassfed Sales Tracker",
  description: "Weekly KPIs, Payroll & P&L Dashboard",
  icons: { icon: "/logos/g-icon.png" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <head>
        <BotIdClient protect={protectedRoutes} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet" />
      </head>
      <body className="antialiased">
        <AppShell>{children}</AppShell>
      </body>
    </html>
  );
}
