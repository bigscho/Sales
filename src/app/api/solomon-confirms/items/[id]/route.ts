// PATCH /api/solomon-confirms/items/[id] — call log, confirm, and notes for
// one of Solomon's demos. Other setters' items 404. Notes require expectedNotes
// so a stale page cannot overwrite a newer save from Mia's sidebar.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireSolomonLinkAuth, solomonJson } from "@/lib/demo-coordinator/solomon-api";
import { coordinatorItemIsSolomonOwned } from "@/lib/demo-coordinator/solomon-scope";
import { notesWriteAllowed } from "@/lib/demo-coordinator/solomon-link";
import {
  applyCallAction,
  isCallOutcome,
  normalizeCallLog,
  outcomeToConfirmStatus,
  type CallLogAction,
  type CallOutcome,
} from "@/lib/demo-coordinator/call-log";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";
import { canApplyConfirmStatusPatch } from "@/lib/demo-coordinator/confirm-status";

export const dynamic = "force-dynamic";

interface PatchBody {
  action?: "logCall" | "editCall" | "removeCall";
  outcome?: string;
  n?: number;
  at?: string;
  confirmStatus?: string;
  confirmSource?: string;
  notes?: string;
  expectedNotes?: string | null;
}

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const denied = await requireSolomonLinkAuth(request);
  if (denied) return denied;

  let body: PatchBody;
  try {
    body = (await request.json()) as PatchBody;
  } catch {
    return solomonJson({ error: "bad_json" }, { status: 400 });
  }

  try {
    const existing = await prisma.demoCoordinatorItem.findUnique({ where: { id: params.id } });
    if (!existing || !(await coordinatorItemIsSolomonOwned(existing))) {
      return solomonJson({ error: "not_found" }, { status: 404 });
    }

    if (body.action) {
      if ((body.action === "logCall" || body.action === "editCall") && !isCallOutcome(body.outcome)) {
        return solomonJson({ error: "bad_outcome" }, { status: 400 });
      }
      const outcome = body.outcome as CallOutcome;
      const action: CallLogAction =
        body.action === "logCall"
          ? { type: "logCall", outcome, at: body.at || new Date().toISOString(), by: "solomon" }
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
      if (!updated) return solomonJson({ error: "not_found" }, { status: 404 });
      return solomonJson({ ok: true, item: serialize(updated) });
    }

    const data: Record<string, unknown> = {};
    if (body.confirmStatus !== undefined) {
      if (body.confirmStatus !== "confirmed") {
        return solomonJson({ error: "bad_status" }, { status: 400 });
      }
      const allowed = canApplyConfirmStatusPatch({
        nextStatus: body.confirmStatus,
        source: body.confirmSource ?? "sidebar",
      });
      if (!allowed.ok) return solomonJson({ error: allowed.error }, { status: 400 });
      data.confirmStatus = body.confirmStatus;
    }
    if (body.notes !== undefined) {
      if (!notesWriteAllowed(existing.notes, body.expectedNotes ?? null)) {
        return solomonJson({ error: "stale_notes", notes: existing.notes }, { status: 409 });
      }
      data.notes = String(body.notes).slice(0, 5000) || null;
    }
    if (Object.keys(data).length === 0) return solomonJson({ error: "no_fields" }, { status: 400 });
    const updated = await prisma.demoCoordinatorItem.update({ where: { id: params.id }, data });
    return solomonJson({ ok: true, item: serialize(updated) });
  } catch (err) {
    if (err instanceof CallLogRejection) return solomonJson({ error: err.reason }, { status: 409 });
    if (isMissingTableError(err)) return solomonJson({ error: "migration_pending" }, { status: 503 });
    console.error("solomon item patch failed:", err instanceof Error ? err.message : "error");
    return solomonJson({ error: "unavailable" }, { status: 503 });
  }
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
}) {
  return {
    id: item.id,
    callLog: normalizeCallLog(item.callLog),
    callAttempts: item.callAttempts,
    confirmStatus: item.confirmStatus,
    notes: item.notes,
  };
}
