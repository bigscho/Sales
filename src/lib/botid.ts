import { NextResponse } from "next/server";
import { checkBotId } from "botid/server";

/**
 * Verifies the incoming request via Vercel BotID and returns a 403 response if
 * it is flagged as a bot, or null if the request should proceed.
 */
export async function rejectBot(): Promise<NextResponse | null> {
  const { isBot } = await checkBotId();
  if (isBot) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  return null;
}
