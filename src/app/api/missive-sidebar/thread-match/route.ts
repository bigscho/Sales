// GET /api/missive-sidebar/thread-match?conversationId&emails&phones — the
// pinned Current Thread Match card. Works for BOTH SendBlue custom-channel
// threads (via the stored conversation mapping, or by scanning this single
// conversation's messages for our sb-group references — persisting the mapping,
// harvesting path #2) AND closer email threads (participant emails/phones
// against upcoming bookings).

import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { normalizePhone10 } from "@/lib/demo-coordinator/keys";
import { etDateString } from "@/lib/demo-coordinator/et-days";
import { normalizeCallLog } from "@/lib/demo-coordinator/call-log";
import { getConversationMessages, missiveEnabled } from "@/lib/missive";
import { isSolomonOwnedDemo, solomonExperimentEnabled } from "@/lib/demo-coordinator/solomon-experiment";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const bookingSelect = {
  id: true,
  prospectName: true,
  prospectEmail: true,
  prospectPhone: true,
  prospectTimezone: true,
  listingAddress: true,
  demoDate: true,
  demo: { select: { status: true, closer: { select: { name: true } } } },
  setterId: true,
  setter: { select: { id: true, name: true } },
} as const;

async function groupFromConversation(conversationId: string): Promise<string | null> {
  const mapped = await prisma.missiveConversation.findFirst({
    where: { missiveConversationId: conversationId },
  });
  if (mapped) return mapped.groupId;
  if (!missiveEnabled()) return null;
  // Scan just THIS conversation for our references; persist on hit.
  try {
    const messages = await getConversationMessages(conversationId);
    const handles = new Set<string>();
    for (const m of messages) {
      const ext = m.external_id;
      if (ext?.startsWith("sb-msg:")) handles.add(ext.slice("sb-msg:".length));
    }
    for (const m of messages) {
      for (const ref of m.references || []) {
        if (ref.startsWith("sb-group:")) {
          const groupId = ref.slice("sb-group:".length);
          await prisma.missiveConversation.upsert({
            where: { groupId },
            create: { groupId, missiveConversationId: conversationId },
            update: { missiveConversationId: conversationId },
          });
          return groupId;
        }
      }
    }
    if (handles.size > 0) {
      const forwarded = await prisma.missiveForwardedMessage.findFirst({
        where: { sendblueHandle: { in: [...handles] } },
      });
      if (forwarded) {
        await prisma.missiveConversation.upsert({
          where: { groupId: forwarded.groupId },
          create: { groupId: forwarded.groupId, missiveConversationId: conversationId },
          update: { missiveConversationId: conversationId },
        });
        return forwarded.groupId;
      }
    }
  } catch (err) {
    console.error("thread-match scan failed:", err instanceof Error ? err.message : "error");
  }
  return null;
}

export async function GET(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  const params = request.nextUrl.searchParams;
  const conversationId = params.get("conversationId");
  const emails = (params.get("emails") || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
  const phones = (params.get("phones") || "")
    .split(",")
    .map((p) => normalizePhone10(p))
    .filter((p): p is string => !!p);

  try {
    let groupId: string | null = null;
    let booking: Prisma.BookingGetPayload<{ select: typeof bookingSelect }> | null = null;

    if (conversationId) {
      groupId = await groupFromConversation(conversationId);
      if (groupId) {
        const group = await prisma.sendblueGroup.findUnique({
          where: { groupId },
          select: { bookingId: true, prospectPhone: true, internal: true },
        });
        if (group && !group.internal) {
          if (group.bookingId) {
            booking = await prisma.booking.findUnique({
              where: { id: group.bookingId },
              select: bookingSelect,
            });
          }
          if (!booking) {
            const ten = normalizePhone10(group.prospectPhone);
            if (ten) phones.push(ten);
          }
        }
      }
    }

    if (!booking && (emails.length || phones.length)) {
      const identity: object[] = [];
      if (emails.length) identity.push({ prospectEmail: { in: emails, mode: "insensitive" } });
      for (const ten of phones) identity.push({ prospectPhone: { contains: ten } });
      booking =
        (await prisma.booking.findFirst({
          where: { OR: identity, supersededAt: null, demoDate: { gte: new Date() } },
          orderBy: { demoDate: "asc" },
          select: bookingSelect,
        })) ||
        (await prisma.booking.findFirst({
          where: { OR: identity, supersededAt: null },
          orderBy: { demoDate: "desc" },
          select: bookingSelect,
        }));
    }

    if (!groupId && booking) {
      const { lookupGroup } = await import("@/lib/confirmations/worklist");
      groupId = await lookupGroup(booking.id, booking.prospectPhone);
    }

    if (!booking && !groupId) {
      return sidebarJson({ matched: false });
    }

    // Coordinator item (confirm for the demo's ET day, else today's reschedule).
    let item = null;
    if (booking) {
      item = await prisma.demoCoordinatorItem.findFirst({
        where: {
          OR: [
            { kind: "confirm", sourceKey: `booking:${booking.id}` },
            { kind: "reschedule", sourceKey: `booking:${booking.id}`, listDateEt: etDateString(new Date()) },
          ],
        },
        orderBy: { updatedAt: "desc" },
      });
      // Opening the thread clears the unread dot.
      if (item) {
        item = await prisma.demoCoordinatorItem.update({
          where: { id: item.id },
          data: { lastSeenInboundAt: new Date() },
        });
      }
    }

    // Last outbound send status for the red "Last reply NOT sent" banner.
    let lastOutbound: { status: string; failureReason: string | null; at: string } | null = null;
    if (groupId) {
      const row = await prisma.missiveOutboundSend.findFirst({
        where: { groupId },
        orderBy: { createdAt: "desc" },
      });
      if (row) {
        lastOutbound = {
          status: row.status,
          failureReason: row.failureReason,
          at: row.createdAt.toISOString(),
        };
      }
    }

    return sidebarJson({
      matched: !!booking,
      groupId,
      prospect: booking
        ? {
            bookingId: booking.id,
            name: booking.prospectName,
            email: booking.prospectEmail,
            phone: booking.prospectPhone,
            timezone: booking.prospectTimezone,
            listingAddress: booking.listingAddress,
            demoDate: booking.demoDate.toISOString(),
            demoDateEt: etDateString(booking.demoDate),
            demoStatus: booking.demo?.status ?? null,
            closerName: booking.demo?.closer?.name?.split(/\s+/)[0] ?? null,
            setterId: booking.setterId ?? booking.setter?.id ?? null,
            setterName: booking.setter?.name ?? null,
            solomonOwned: isSolomonOwnedDemo({
              setterId: booking.setterId ?? booking.setter?.id ?? null,
              setterName: booking.setter?.name ?? null,
            }),
          }
        : null,
      item: item
        ? {
            id: item.id,
            kind: item.kind,
            listDateEt: item.listDateEt,
            confirmStatus: item.confirmStatus,
            callAttempts: item.callAttempts,
            callLog: normalizeCallLog(item.callLog),
            notes: item.notes,
            rebookedAt: item.rebookedAt?.toISOString() ?? null,
          }
        : null,
      lastOutbound,
      solomonExperiment: solomonExperimentEnabled(),
    });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("thread-match failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
