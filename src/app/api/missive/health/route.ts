// GET /api/missive/health — authenticated (Bearer CRON_SECRET, fail closed)
// boolean-only diagnostics for the bridge + sidebar. Zero secrets, zero PII.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireCronAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { buildHealthReport, type HealthDeps } from "@/lib/demo-coordinator/health";
import { getGoogleAccessToken } from "@/lib/google-auth";
import { missiveEnabled } from "@/lib/missive";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PROBE_TIMEOUT = 6000;

let googleTokenCache: { token: string; at: number } | null = null;

async function googleProbeToken(): Promise<string | null> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const key = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!email || !key) return null;
  if (googleTokenCache && Date.now() - googleTokenCache.at < 50 * 60 * 1000) {
    return googleTokenCache.token;
  }
  try {
    const token = await getGoogleAccessToken(
      email,
      key.replace(/\\n/g, "\n"),
      "https://www.googleapis.com/auth/calendar.readonly"
    );
    googleTokenCache = { token, at: Date.now() };
    return token;
  } catch {
    return null;
  }
}

function prodDeps(): HealthDeps {
  return {
    env: process.env,
    async checkDb() {
      try {
        await prisma.$queryRaw`SELECT 1`;
        return "ok";
      } catch {
        return "error";
      }
    },
    async checkTable(table) {
      try {
        // findFirst throws P2021 when the hand-applied migration is missing.
        const client = prisma as unknown as Record<
          string,
          { findFirst(args: { select: { id?: boolean } }): Promise<unknown> }
        >;
        if (table === "missiveForwardedMessage") {
          await prisma.missiveForwardedMessage.findFirst({ select: { sendblueHandle: true } });
        } else {
          await client[table].findFirst({ select: { id: true } });
        }
        return true;
      } catch {
        return false;
      }
    },
    async checkMissiveApi() {
      if (!missiveEnabled()) return "disabled";
      try {
        const res = await fetch("https://public.missiveapp.com/v1/organizations?limit=1", {
          headers: { Authorization: `Bearer ${process.env.MISSIVE_API_TOKEN}` },
          signal: AbortSignal.timeout(PROBE_TIMEOUT),
        });
        return res.ok ? "ok" : "error";
      } catch {
        return "error";
      }
    },
    async checkCalendly() {
      if (!process.env.CALENDLY_API_TOKEN) return "disabled";
      try {
        const res = await fetch("https://api.calendly.com/users/me", {
          headers: { Authorization: `Bearer ${process.env.CALENDLY_API_TOKEN}` },
          signal: AbortSignal.timeout(PROBE_TIMEOUT),
        });
        return res.ok ? "ok" : "error";
      } catch {
        return "error";
      }
    },
    async checkGoogleCalendar(email) {
      const token = await googleProbeToken();
      if (!token) return "disabled";
      try {
        const res = await fetch(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(email)}/events?maxResults=1`,
          { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(PROBE_TIMEOUT) }
        );
        return res.ok ? "ok" : "error";
      } catch {
        return "error";
      }
    },
    async lastCronRefreshAt() {
      try {
        const row = await prisma.syncLog.findFirst({
          where: { source: "missive", syncType: "sidebar_refresh" },
          orderBy: { startedAt: "desc" },
          select: { completedAt: true, startedAt: true },
        });
        return (row?.completedAt ?? row?.startedAt)?.toISOString() ?? null;
      } catch {
        return null;
      }
    },
  };
}

export async function GET(request: NextRequest) {
  const denied = requireCronAuth(request);
  if (denied) return denied;
  const report = await buildHealthReport(prodDeps());
  return sidebarJson(report);
}
