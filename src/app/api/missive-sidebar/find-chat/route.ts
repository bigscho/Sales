// POST /api/missive-sidebar/find-chat { groupId } — bounded Missive scan to
// link an unmapped conversation (harvesting path #3), then persist the mapping.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { discoverConversationForGroup, missiveEnabled } from "@/lib/missive";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let groupId: unknown;
  try {
    groupId = ((await request.json()) as { groupId?: unknown })?.groupId;
  } catch {
    groupId = null;
  }
  if (typeof groupId !== "string" || !groupId) {
    return sidebarJson({ error: "missing_group_id" }, { status: 400 });
  }
  if (!missiveEnabled()) {
    return sidebarJson({ found: false, reason: "bridge_disabled" });
  }

  try {
    const existing = await prisma.missiveConversation.findUnique({ where: { groupId } });
    if (existing?.missiveConversationId) {
      return sidebarJson({ found: true, conversationId: existing.missiveConversationId });
    }
    const forwarded = await prisma.missiveForwardedMessage.findMany({
      where: { groupId },
      select: { sendblueHandle: true },
      take: 200,
    });
    const conversationId = await discoverConversationForGroup(
      groupId,
      new Set(forwarded.map((f) => f.sendblueHandle))
    );
    if (!conversationId) {
      return sidebarJson({ found: false });
    }
    await prisma.missiveConversation.upsert({
      where: { groupId },
      create: { groupId, missiveConversationId: conversationId },
      update: { missiveConversationId: conversationId },
    });
    return sidebarJson({ found: true, conversationId });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("find-chat failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
