// Shared coordinator-item PATCH. The Missive sidebar and Solomon's private
// page both call this so a reschedule/cancel call still creates Mia's
// same-day reschedule item and Same-Day label.

import { prisma } from "@/lib/db";
import {
  applyCallAction,
  isCallOutcome,
  normalizeCallLog,
  outcomeToConfirmStatus,
  type CallLogAction,
  type CallOutcome,
} from "./call-log";
import { isMissingTableError, upsertRescheduleItem } from "./coordinator-items";
import { canApplyConfirmStatusPatch } from "./confirm-status";
import { etDateString } from "./et-days";
import { getSharedLabelIds, setConversationLabelsBatch } from "@/lib/missive";
import { sameDayRescheduleLabelIds } from "./missive-labels";
import { isSolomonOwnedDemo, solomonExperimentEnabled } from "./solomon-experiment";
import { notesWriteAllowed } from "./solomon-link";

const CONFIRM_STATUSES = new Set([
  "pending",
  "confirmed",
  "no_answer",
  "cancelled",
  "reschedule_requested",
]);

export interface CoordinatorPatchBody {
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

export type CoordinatorPatchResult =
  | { ok: true; item: ReturnType<typeof serializeCoordinatorItem> }
  | { ok: false; status: number; error: string; notes?: string | null };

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
    // Rebooking one request must not clear a second open request, a
    // merged thread, or a parent still used by email. Cron resolves merges.
    const id = conv.missiveConversationId;
    const [another, merged, labels] = await Promise.all([
      prisma.demoCoordinatorItem.findFirst({
        where: { groupId, kind: "reschedule", listDateEt: etDateString(new Date()), rebookedAt: null },
        select: { id: true },
      }),
      prisma.missiveConversation.count({ where: { missiveConversationId: id } }),
      getSharedLabelIds(id),
    ]);
    if (another || merged > 1 || !labels) return;
    const email = process.env.MISSIVE_LABEL_MIA_DEMO_EMAIL_ID;
    const remove = email && !labels.includes(email) ? sameDayRescheduleLabelIds() : [sameDay];
    await setConversationLabelsBatch([{ id, removeSharedLabels: remove }]);
  } catch (err) {
    console.error("same-day label sync failed:", err instanceof Error ? err.message : "error");
  }
}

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

export async function applyCoordinatorItemPatch(
  id: string,
  body: CoordinatorPatchBody,
  opts?: { forceLoggedBy?: string; confirmKindOnly?: boolean; notesRequireExpected?: boolean }
): Promise<CoordinatorPatchResult> {
  try {
    const existing = await prisma.demoCoordinatorItem.findUnique({ where: { id } });
    if (!existing) return { ok: false, status: 404, error: "not_found" };
    if (opts?.confirmKindOnly && existing.kind !== "confirm") {
      return { ok: false, status: 404, error: "not_found" };
    }

    if (body.action) {
      if ((body.action === "logCall" || body.action === "editCall") && !isCallOutcome(body.outcome)) {
        return { ok: false, status: 400, error: "bad_outcome" };
      }
      const outcome = body.outcome as CallOutcome;
      const loggedBy =
        opts?.forceLoggedBy === "solomon"
          ? "solomon"
          : await solomonCallAttribution(existing, body.loggedBy);
      const action: CallLogAction =
        body.action === "logCall"
          ? { type: "logCall", outcome, at: body.at || new Date().toISOString(), ...(loggedBy ? { by: loggedBy } : {}) }
          : body.action === "editCall"
            ? { type: "editCall", n: body.n ?? -1, outcome }
            : { type: "removeCall", n: body.n ?? -1 };

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.demoCoordinatorItem.findUnique({ where: { id } });
        if (!row) return null;
        const result = applyCallAction(normalizeCallLog(row.callLog), action);
        if (!result.ok) throw new CallLogRejection(result.error);
        const statusFromCall =
          action.type === "logCall" || action.type === "editCall"
            ? outcomeToConfirmStatus(action.outcome)
            : undefined;
        return tx.demoCoordinatorItem.update({
          where: { id },
          data: {
            callLog: result.log.map((e) => ({ ...e })),
            callAttempts: result.attempts,
            ...(statusFromCall ? { confirmStatus: statusFromCall } : {}),
          },
        });
      });
      if (!updated) return { ok: false, status: 404, error: "not_found" };

      if (
        action.type === "logCall" &&
        (action.outcome === "reschedule" || action.outcome === "cancelled") &&
        updated.kind === "confirm"
      ) {
        const request = await upsertRescheduleItem({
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
        if (!request.rebookedAt) await syncSameDayLabel(request.groupId, true);
      }
      return { ok: true, item: serializeCoordinatorItem(updated) };
    }

    const data: Record<string, unknown> = {};
    if (body.confirmStatus !== undefined) {
      if (!CONFIRM_STATUSES.has(body.confirmStatus)) {
        return { ok: false, status: 400, error: "bad_status" };
      }
      const allowed = canApplyConfirmStatusPatch({
        nextStatus: body.confirmStatus,
        source: body.confirmSource ?? "sidebar",
      });
      if (!allowed.ok) return { ok: false, status: 400, error: allowed.error };
      data.confirmStatus = body.confirmStatus;
    }
    if (body.notes !== undefined) {
      if (
        (opts?.notesRequireExpected || body.expectedNotes !== undefined) &&
        !notesWriteAllowed(existing.notes, body.expectedNotes ?? null)
      ) {
        return { ok: false, status: 409, error: "stale_notes", notes: existing.notes };
      }
      data.notes = String(body.notes).slice(0, 5000) || null;
    }
    if (!opts?.confirmKindOnly) {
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
    }
    if (Object.keys(data).length === 0) return { ok: false, status: 400, error: "no_fields" };
    const updated = await prisma.demoCoordinatorItem.update({ where: { id }, data });
    if (body.rebooked !== undefined && updated.kind === "reschedule" && updated.listDateEt === etDateString(new Date())) {
      await syncSameDayLabel(updated.groupId, !body.rebooked);
    }
    return { ok: true, item: serializeCoordinatorItem(updated) };
  } catch (err) {
    if (err instanceof CallLogRejection) return { ok: false, status: 409, error: err.reason };
    if (isMissingTableError(err)) return { ok: false, status: 503, error: "migration_pending" };
    console.error("coordinator item patch failed:", err instanceof Error ? err.message : "error");
    return { ok: false, status: 503, error: "unavailable" };
  }
}

class CallLogRejection extends Error {
  constructor(public reason: "max_calls" | "bad_index" | "bad_outcome") {
    super(reason);
  }
}

export function serializeCoordinatorItem(item: {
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
