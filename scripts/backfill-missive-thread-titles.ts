// Backfill Missive conversation subjects for SendBlue groups so the inbox
// shows the lead's full name. Dry-run by default; pass --apply to PATCH.
//
//   npx tsx scripts/backfill-missive-thread-titles.ts
//   npx tsx scripts/backfill-missive-thread-titles.ts --apply

import { prisma } from "../src/lib/db";
import { missiveEnabled, updateConversationSubjects } from "../src/lib/missive";
import { formatSendblueThreadTitle, pickLeadName } from "../src/lib/demo-coordinator/thread-title";
import { groupLookupPhones } from "../src/lib/demo-coordinator/group-booking";
import { preferProspectDisplayName } from "../src/lib/demo-coordinator/prospect-name";

async function leadMetaForGroup(groupId: string): Promise<{
  name: string | null;
  demoDate: Date | null;
  closerName: string | null;
}> {
  const group = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { bookingId: true, prospectPhone: true, participants: true },
  });
  let bookingName: string | null = null;
  let demoDate: Date | null = null;
  let closerName: string | null = null;
  if (group?.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: group.bookingId },
      select: {
        prospectName: true,
        demoDate: true,
        demo: { select: { closer: { select: { name: true } } } },
      },
    });
    bookingName = booking?.prospectName ?? null;
    demoDate = booking?.demoDate ?? null;
    closerName = booking?.demo?.closer?.name ?? null;
  }
  if (!bookingName && group) {
    const phones = groupLookupPhones(group);
    if (phones.length) {
      const booking = await prisma.booking.findFirst({
        where: {
          supersededAt: null,
          OR: phones.map((ten) => ({ prospectPhone: { contains: ten } })),
        },
        orderBy: { demoDate: "desc" },
        select: {
          prospectName: true,
          demoDate: true,
          demo: { select: { closer: { select: { name: true } } } },
        },
      });
      bookingName = booking?.prospectName ?? null;
      demoDate = booking?.demoDate ?? demoDate;
      closerName = booking?.demo?.closer?.name ?? closerName;
    }
  }
  const item = await prisma.demoCoordinatorItem.findFirst({
    where: { groupId },
    orderBy: { updatedAt: "desc" },
    select: { prospectName: true, closerName: true, demoDate: true },
  });
  return {
    name: pickLeadName(
      preferProspectDisplayName(bookingName, item?.prospectName),
      bookingName,
      item?.prospectName
    ),
    demoDate: demoDate || item?.demoDate || null,
    closerName: closerName || item?.closerName || null,
  };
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
    const meta = await leadMetaForGroup(row.groupId);
    const subject = formatSendblueThreadTitle(meta.name, {
      demoDate: meta.demoDate,
      closerName: meta.closerName,
    });
    if (!row.missiveConversationId) continue;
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
