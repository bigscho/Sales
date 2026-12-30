// PATCH /api/solomon-confirms/items/[id] — Solomon's own confirm items only.
// After the ownership check this uses the same write path as the sidebar, so
// a reschedule/cancel call still lands on Mia's same-day queue.

import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { requireSolomonLinkAuth, solomonJson } from "@/lib/demo-coordinator/solomon-api";
import { coordinatorItemIsSolomonOwned } from "@/lib/demo-coordinator/solomon-scope";
import { applyCoordinatorItemPatch, type CoordinatorPatchBody } from "@/lib/demo-coordinator/item-patch";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const denied = await requireSolomonLinkAuth(request);
  if (denied) return denied;

  let body: CoordinatorPatchBody;
  try {
    body = (await request.json()) as CoordinatorPatchBody;
  } catch {
    return solomonJson({ error: "bad_json" }, { status: 400 });
  }

  try {
    const existing = await prisma.demoCoordinatorItem.findUnique({ where: { id: params.id } });
    if (!existing || existing.kind !== "confirm" || !(await coordinatorItemIsSolomonOwned(existing))) {
      return solomonJson({ error: "not_found" }, { status: 404 });
    }
    const result = await applyCoordinatorItemPatch(params.id, body, {
      forceLoggedBy: "solomon",
      confirmKindOnly: true,
      notesRequireExpected: body.notes !== undefined,
    });
    if (!result.ok) {
      return solomonJson(
        { error: result.error, ...(result.notes !== undefined ? { notes: result.notes } : {}) },
        { status: result.status }
      );
    }
    return solomonJson({ ok: true, item: result.item });
  } catch (err) {
    if (isMissingTableError(err)) return solomonJson({ error: "migration_pending" }, { status: 503 });
    console.error("solomon item patch failed:", err instanceof Error ? err.message : "error");
    return solomonJson({ error: "unavailable" }, { status: 503 });
  }
}
