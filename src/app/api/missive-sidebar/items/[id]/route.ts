// PATCH /api/missive-sidebar/items/[id] — coordinator state on one item:
// outcome-gated call log (max 3, atomic), status, notes, rebooked toggle, and
// the unread-dot stamp. callAttempts is always recomputed from the log inside
// the transaction so concurrent taps can never exceed 3.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import {
  applyCallAction,
  isCallOutcome,
  normalizeCallLog,
  outcomeToConfirmStatus,
  type CallLogAction,
  type CallOutcome,
} from "@/lib/demo-coordinator/call-log";
import {
  isMissingTableError,
  upsertRescheduleItem,
} from "@/lib/demo-coordinator/coordinator-items";
import { canApplyConfirmStatusPatch } from "@/lib/demo-coordinator/confirm-status";
import { setConversationLabelsBatch } from "@/lib/missive";
import { sameDayRescheduleLabelIds } from "@/lib/demo-coordinator/missive-labels";
import { isSolomonOwnedDemo, solomonExperimentEnabled } from "@/lib/demo-coordinator/solomon-experiment";
import { notesWriteAllowed } from "@/lib/demo-coordinator/solomon-link";

export const dynamic = "force-dynamic";

const CONFIRM_STATUSES = new Set([
  "pending",
  "confirmed",
  "no_answer",
  "cancelled",
  "reschedule_requested",
]);

interface PatchBody {
  action?: "logCall" | "editCall" | "removeCall";
  outcome?: string;
  n?: number;
  at?: string;
  confirmStatus?: string;
  confirmSource?: string;
  notes?: string;
  rebooked?: boolean;
  rebookedFor?: string | null;
  seen?: boolean;
  loggedBy?: string;
  expectedNotes?: string | null;
}

async function syncSameDayLabel(groupId: string | null, add: boolean): Promise<void> {
  const sameDay = process.env.MISSIVE_LABEL_SAME_DAY_RESCHEDULES_ID;
  if (!sameDay || !groupId) return;
  try {
    const conv = await prisma.missiveConversation.findUnique({ where: { groupId } });
    if (!conv?.missiveConversationId) return;
    if (add) {
      await setConversationLabelsBatch([
        {
          id: conv.missiveConversationId,
          addSharedLabels: sameDayRescheduleLabelIds(),
        },
      ]);
      return;
    }
    // Rebooked: drop Same-Day only. Parent Demos stays until refresh sees that
    // none of Today's Demos / Tomorrow's Confirms / Same-Day still apply.
    // Never remove Demo Emails.
    await setConversationLabelsBatch([
      {
        id: conv.missiveConversationId,
        removeSharedLabels: [sameDay],
      },
    ]);
  } catch (err) {
    console.error("same-day label sync failed:", err instanceof Error ? err.message : "error");
  }
}

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let body: PatchBody;
  try {
    body = (await request.json()) as PatchBody;
  } catch {
    return sidebarJson({ error: "bad_json" }, { status: 400 });
  }

  try {
    const existing = await prisma.demoCoordinatorItem.findUnique({ where: { id: params.id } });
    if (!existing) return sidebarJson({ error: "not_found" }, { status: 404 });

    // --- Call log actions (transactional re-read keeps the 3-cap atomic) ---
    if (body.action) {
      if (
        (body.action === "logCall" || body.action === "editCall") &&
        !isCallOutcome(body.outcome)
      ) {
        return sidebarJson({ error: "bad_outcome" }, { status: 400 });
      }
      const outcome = body.outcome as CallOutcome;
      const loggedBy = await solomonCallAttribution(existing, body.loggedBy);
      const action: CallLogAction =
        body.action === "logCall"
          ? { type: "logCall", outcome, at: body.at || new Date().toISOString(), ...(loggedBy ? { by: loggedBy } : {}) }
          : body.action === "editCall"
            ? { type: "editCall", n: body.n ?? -1, outcome }
            : { type: "removeCall", n: body.n ?? -1 };

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.demoCoordinatorItem.findUnique({ where: { id: params.id } });
        if (!row) return null;
        const result = applyCallAction(normalizeCallLog(row.callLog), action);
        if (!result.ok) throw new CallLogRejection(result.error);
        const statusFromCall =
          action.type === "logCall" || action.type === "editCall"
            ? outcomeToConfirmStatus(action.outcome)
            : undefined;
        return tx.demoCoordinatorItem.update({
          where: { id: params.id },
          data: {
            callLog: result.log.map((e) => ({ ...e })),
            callAttempts: result.attempts,
            ...(statusFromCall ? { confirmStatus: statusFromCall } : {}),
          },
        });
      });
      if (!updated) return sidebarJson({ error: "not_found" }, { status: 404 });

      // Logging a reschedule/cancel outcome also feeds today's reschedule queue.
      if (
        action.type === "logCall" &&
        (action.outcome === "reschedule" || action.outcome === "cancelled") &&
        updated.kind === "confirm"
      ) {
        await upsertRescheduleItem({
          sourceKey: updated.sourceKey,
          bookingId: updated.bookingId,
          demoDate: updated.demoDate,
          prospectName: updated.prospectName,
          prospectEmail: updated.prospectEmail,
          prospectPhone: updated.prospectPhone,
          listingAddress: updated.listingAddress,
          addressKind: updated.addressKind,
          closerName: updated.closerName,
          calendarLabel: updated.calendarLabel,
          groupId: updated.groupId,
          rescheduleReason: action.outcome === "cancelled" ? "cancelled" : "manual",
          source: "manual",
          addedBy: "sidebar",
        });
        await syncSameDayLabel(updated.groupId, true);
      }
      return sidebarJson({ ok: true, item: serialize(updated) });
    }

    // --- Non-call updates ---
    const data: Record<string, unknown> = {};
    if (body.confirmStatus !== undefined) {
      if (!CONFIRM_STATUSES.has(body.confirmStatus)) {
        return sidebarJson({ error: "bad_status" }, { status: 400 });
      }
      const allowed = canApplyConfirmStatusPatch({
        nextStatus: body.confirmStatus,
        source: body.confirmSource ?? "sidebar",
      });
      if (!allowed.ok) {
        return sidebarJson({ error: allowed.error }, { status: 400 });
      }
      data.confirmStatus = body.confirmStatus;
    }
    if (body.notes !== undefined) {
      if (body.expectedNotes !== undefined && !notesWriteAllowed(existing.notes, body.expectedNotes)) {
        return sidebarJson({ error: "stale_notes", notes: existing.notes }, { status: 409 });
      }
      data.notes = String(body.notes).slice(0, 5000) || null;
    }
    if (body.seen) data.lastSeenInboundAt = new Date();
    if (body.rebooked !== undefined) {
      if (body.rebooked) {
        data.rebookedAt = new Date();
        data.rebookedFor = body.rebookedFor ? new Date(body.rebookedFor) : null;
      } else {
        data.rebookedAt = null;
        data.rebookedFor = null;
      }
    }
    if (Object.keys(data).length === 0) {
      return sidebarJson({ error: "no_fields" }, { status: 400 });
    }
    const updated = await prisma.demoCoordinatorItem.update({
      where: { id: params.id },
      data,
    });
    // Mark Rebooked clears the Same-Day label immediately; undo restores it.
    if (body.rebooked !== undefined && updated.kind === "reschedule") {
      await syncSameDayLabel(updated.groupId, !body.rebooked);
    }
    return sidebarJson({ ok: true, item: serialize(updated) });
  } catch (err) {
    if (err instanceof CallLogRejection) {
      return sidebarJson({ error: err.reason }, { status: 409 });
    }
    if (isMissingTableError(err)) {
      return sidebarJson({ error: "migration_pending" }, { status: 503 });
    }
    console.error("sidebar item patch failed:", err instanceof Error ? err.message : "error");
    return sidebarJson({ error: "unavailable" }, { status: 503 });
  }
}

/** Stamp "solomon" on a call only when the experiment is on and this item is his. */
async function solomonCallAttribution(
  item: { bookingId: string | null },
  loggedBy: string | undefined
): Promise<string | null> {
  if (loggedBy !== "solomon" || !solomonExperimentEnabled()) return null;
  if (!item.bookingId) return "solomon";
  const booking = await prisma.booking.findUnique({
    where: { id: item.bookingId },
    select: { setterId: true, setter: { select: { id: true, name: true } } },
  });
  if (
    isSolomonOwnedDemo({
      setterId: booking?.setterId ?? booking?.setter?.id ?? null,
      setterName: booking?.setter?.name ?? null,
    })
  ) {
    return "solomon";
  }
  return null;
}

class CallLogRejection extends Error {
  constructor(public reason: "max_calls" | "bad_index" | "bad_outcome") {
    super(reason);
  }
}

function serialize(item: {
  id: string;
  callLog: unknown;
  callAttempts: number;
  confirmStatus: string;
  notes: string | null;
  rebookedAt: Date | null;
  rebookedFor: Date | null;
  lastSeenInboundAt: Date | null;
}) {
  return {
    id: item.id,
    callLog: normalizeCallLog(item.callLog),
    callAttempts: item.callAttempts,
    confirmStatus: item.confirmStatus,
    notes: item.notes,
    rebookedAt: item.rebookedAt?.toISOString() ?? null,
    rebookedFor: item.rebookedFor?.toISOString() ?? null,
    lastSeenInboundAt: item.lastSeenInboundAt?.toISOString() ?? null,
  };
}
