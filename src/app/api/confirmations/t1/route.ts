import { NextRequest } from "next/server";
import { runT1Cron } from "@/lib/confirmations/t1-cron";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Vercel Cron calls GET. Auth, the 2 PM ET slot, and the send live in runT1Cron.
export async function POST(request: NextRequest) {
  return runT1Cron(request);
}

export async function GET(request: NextRequest) {
  return runT1Cron(request);
}
