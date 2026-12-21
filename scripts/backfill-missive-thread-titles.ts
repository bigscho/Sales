// Backfill Missive conversation subjects for SendBlue groups so the inbox
// shows the lead's full name. Dry-run by default; pass --apply to PATCH.
//
//   npx tsx scripts/backfill-missive-thread-titles.ts
//   npx tsx scripts/backfill-missive-thread-titles.ts --apply

import { prisma } from "../src/lib/db";
import { missiveEnabled, updateConversationSubjects } from "../src/lib/missive";
import { formatSendblueThreadTitle, pickLeadName } from "../src/lib/demo-coordinator/thread-title";
import { normalizePhone10 } from "../src/lib/demo-coordinator/keys";

async function leadNameForGroup(groupId: string): Promise<string | null> {
  const group = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { bookingId: true, prospectPhone: true },
  });
  let bookingName: string | null = null;
  if (group?.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: group.bookingId },
      select: { prospectName: true },
    });
    bookingName = booking?.prospectName ?? null;
  }
  if (!bookingName) {
    const ten = normalizePhone10(group?.prospectPhone);
    if (ten) {
      const booking = await prisma.booking.findFirst({
        where: { supersededAt: null, prospectPhone: { contains: ten } },
        orderBy: { demoDate: "desc" },
        select: { prospectName: true },
      });
      bookingName = booking?.prospectName ?? null;
    }
  }
  const item = await prisma.demoCoordinatorItem.findFirst({
    where: { groupId },
    orderBy: { updatedAt: "desc" },
    select: { prospectName: true },
  });
  return pickLeadName(bookingName, item?.prospectName);
}

async function main() {
  const apply = process.argv.includes("--apply");
  if (!missiveEnabled()) {
    console.error("Missive bridge is disabled; nothing to backfill.");
    process.exit(1);
  }
  const rows = await prisma.missiveConversation.findMany({
    where: { missiveConversationId: { not: null } },
    select: { groupId: true, missiveConversationId: true },
  });
  const updates: Array<{ id: string; subject: string }> = [];
  for (const row of rows) {
    const name = await leadNameForGroup(row.groupId);
    const subject = formatSendblueThreadTitle(name);
    if (!subject || !row.missiveConversationId) continue;
    updates.push({ id: row.missiveConversationId, subject });
    console.log(`${apply ? "APPLY" : "DRY"} ${row.groupId} → ${subject}`);
  }
  if (apply && updates.length) await updateConversationSubjects(updates);
  console.log(`${updates.length} conversation title(s) ${apply ? "updated" : "would update"}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
