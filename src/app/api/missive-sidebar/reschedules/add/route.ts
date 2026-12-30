// POST /api/missive-sidebar/reschedules/add — manual add to today's reschedule
// queue: from a demo card (sourceKey/bookingId), the Current Thread Match card
// (missiveConversationId or email/phone — works for closer EMAIL threads too),
// or the search picker. Falls back to a manual:<uuid> item for unmatched threads.

import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import {
  isMissingTableError,
  upsertRescheduleItem,
} from "@/lib/demo-coordinator/coordinator-items";
import { canonicalSourceKey, normalizePhone10 } from "@/lib/demo-coordinator/keys";
import { preferProspectDisplayName } from "@/lib/demo-coordinator/prospect-name";
import { groupLookupPhones } from "@/lib/demo-coordinator/group-booking";
import { setConversationLabelsBatch } from "@/lib/missive";
import { sameDayRescheduleLabelIds } from "@/lib/demo-coordinator/missive-labels";

export const dynamic = "force-dynamic";

interface AddBody {
  bookingId?: string;
  sourceKey?: string;
  missiveConversationId?: string;
  email?: string;
  phone?: string;
  name?: string;
  source?: string; // text | email | manual (defaults manual)
  reason?: string; // no_show | manual | email
}

type BookingPick = {
  id: string;
  prospectName: string;
  prospectEmail: string | null;
  prospectPhone: string | null;
  listingAddress: string | null;
  demoDate: Date;
  demo: { closer: { name: string } | null } | null;
};

const bookingSelect = {
  id: true,
  prospectName: true,
  prospectEmail: true,
  prospectPhone: true,
  listingAddress: true,
  demoDate: true,
  demo: { select: { closer: { select: { name: true } } } },
} as const;

async function bookingByIdentity(email?: string | null, phone?: string | null) {
  const identity: object[] = [];
  if (email) identity.push({ prospectEmail: { equals: email, mode: "insensitive" } });
  const ten = normalizePhone10(phone);
  if (ten) identity.push({ prospectPhone: { contains: ten } });
  if (identity.length === 0) return null;
  // Nearest upcoming first; else the most recent past demo (a no-show being
  // moved to reschedules is usually in the past).
  const upcoming = await prisma.booking.findFirst({
    where: { OR: identity, supersededAt: null, demoDate: { gte: new Date() } },
    orderBy: { demoDate: "asc" },
    select: bookingSelect,
  });
  if (upcoming) return upcoming;
  return prisma.booking.findFirst({
    where: { OR: identity, supersededAt: null },
    orderBy: { demoDate: "desc" },
    select: bookingSelect,
  });
}

export async function POST(request: NextRequest) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let body: AddBody;
  try {
    body = (await request.json()) as AddBody;
  } catch {
    return sidebarJson({ error: "bad_json" }, { status: 400 });
  }

  try {
    let booking: BookingPick | null = null;
    let groupId: string | null = null;

    if (body.bookingId) {
      booking = await prisma.booking.findUnique({
        where: { id: body.bookingId },
        select: bookingSelect,
      });
    } else if (body.sourceKey?.startsWith("booking:")) {
      booking = await prisma.booking.findUnique({
        where: { id: body.sourceKey.slice("booking:".length) },
        select: bookingSelect,
      });
    }

    if (!booking && body.missiveConversationId) {
      const conv = await prisma.missiveConversation.findFirst({
        where: { missiveConversationId: body.missiveConversationId },
      });
      if (conv) {
        groupId = conv.groupId;
        const group = await prisma.sendblueGroup.findUnique({
          where: { groupId: conv.groupId },
          select: { bookingId: true, prospectPhone: true, participants: true },
        });
        if (group?.bookingId) {
          booking = await prisma.booking.findUnique({
            where: { id: group.bookingId },
            select: bookingSelect,
          });
        }
        if (!booking && group) {
          for (const ten of groupLookupPhones(group)) {
            booking = await bookingByIdentity(null, ten);
            if (booking) break;
          }
        }
      }
    }

    if (!booking && (body.email || body.phone)) {
      booking = await bookingByIdentity(body.email ?? null, body.phone ?? null);
    }

    if (!groupId && booking) {
      const { lookupGroup } = await import("@/lib/confirmations/worklist");
      groupId = await lookupGroup(booking.id, booking.prospectPhone);
    }

    const prospectName = preferProspectDisplayName(
      booking?.prospectName,
      body.name?.trim(),
      body.email
    );
    const source = body.source && ["text", "email", "manual"].includes(body.source)
      ? body.source
      : "manual";
    const reason = body.reason && ["no_show", "manual", "email"].includes(body.reason)
      ? body.reason
      : "manual";

    const item = await upsertRescheduleItem({
      sourceKey: booking
        ? canonicalSourceKey({ bookingId: booking.id })
        : groupId
          ? canonicalSourceKey({ sendblueGroupId: groupId })
          : canonicalSourceKey({ manualUuid: randomUUID() }),
      bookingId: booking?.id ?? null,
      demoDate: booking?.demoDate ?? null,
      prospectName,
      prospectEmail: booking?.prospectEmail ?? body.email ?? null,
      prospectPhone: booking?.prospectPhone ?? body.phone ?? null,
      listingAddress: booking?.listingAddress ?? null,
      closerName: booking?.demo?.closer?.name?.split(/\s+/)[0] ?? null,
      groupId,
      rescheduleReason: reason,
      source,
      addedBy: "sidebar",
    });

    // Same-Day Reschedules + parent Demos now, if the thread is mapped.
    const labels = sameDayRescheduleLabelIds();
    if (labels.length && !item.rebookedAt) {
      const conversationId =
        body.missiveConversationId ||
        (item.groupId
          ? (
              await prisma.missiveConversation.findUnique({
                where: { groupId: item.groupId },
              })
            )?.missiveConversationId
          : null);
      if (conversationId) {
        await setConversationLabelsBatch([{ id: conversationId, addSharedLabels: labels }]);
      }
    }

    return sidebarJson({ ok: true, itemId: item.id, matched: !!booking });
  } catch (err) {
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("sidebar reschedule add failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}
