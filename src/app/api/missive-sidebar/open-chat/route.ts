// POST /api/missive-sidebar/open-chat — resolve (or create) the Missive
// conversation for a prospect's SendBlue group so the sidebar can open it
// in one click.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { openChatForSidebar } from "@/lib/demo-coordinator/open-chat-prod";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let body: {
    groupId?: unknown;
    bookingId?: unknown;
    prospectPhone?: unknown;
    sourceKey?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    body = {};
  }

  const groupId = typeof body.groupId === "string" ? body.groupId : null;
  const bookingId = typeof body.bookingId === "string" ? body.bookingId : null;
  const prospectPhone = typeof body.prospectPhone === "string" ? body.prospectPhone : null;
  const sourceKey = typeof body.sourceKey === "string" ? body.sourceKey : null;
  if (!groupId && !bookingId && !prospectPhone && !sourceKey) {
    return sidebarJson({ error: "missing_lookup" }, { status: 400 });
  }

  try {
    const result = await openChatForSidebar({ groupId, bookingId, prospectPhone, sourceKey });
    if (!result.found) {
      const reason = result.reason || "unavailable";
      console.error("open-chat unresolved:", { reason, groupId, bookingId, sourceKey });
      return sidebarJson({
        found: false,
        reason,
      });
    }
    return sidebarJson({
      found: true,
      conversationId: result.conversationId,
      created: !!result.created,
      subject: result.subject ?? null,
    });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("open-chat failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ found: false, reason: "unavailable", error: "unavailable" }, { status: 503 });
  }
}
