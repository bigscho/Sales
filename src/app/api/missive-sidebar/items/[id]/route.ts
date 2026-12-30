// PATCH /api/missive-sidebar/items/[id] — coordinator state on one item.
// The write path lives in item-patch.ts so Solomon's private page cannot drift.

import { NextRequest } from "next/server";
import { requireSidebarAuth, sidebarJson } from "@/lib/demo-coordinator/api-util";
import { applyCoordinatorItemPatch, type CoordinatorPatchBody } from "@/lib/demo-coordinator/item-patch";

export const dynamic = "force-dynamic";

export async function PATCH(request: NextRequest, { params }: { params: { id: string } }) {
  const denied = await requireSidebarAuth(request);
  if (denied) return denied;

  let body: CoordinatorPatchBody;
  try {
    body = (await request.json()) as CoordinatorPatchBody;
  } catch {
    return sidebarJson({ error: "bad_json" }, { status: 400 });
  }

  const result = await applyCoordinatorItemPatch(params.id, body);
  if (!result.ok) {
    return sidebarJson(
      { error: result.error, ...(result.notes !== undefined ? { notes: result.notes } : {}) },
      { status: result.status }
    );
  }
  return sidebarJson({ ok: true, item: result.item });
}
