// Production wiring for on-demand Open Chat: find the SendBlue group, reuse or
// discover the Missive conversation, or create one on the custom channel.

import { prisma } from "@/lib/db";
import {
  discoverConversationForGroup,
  missiveEnabled,
  postCustomChannelMessage,
  updateConversationSubjects,
} from "@/lib/missive";
import { normalizePhone10 } from "./keys";
import {
  resolveOpenChat,
  resolveSidebarGroupLookup,
  type OpenChatInput,
  type OpenChatResult,
} from "./open-chat";
import { formatSendblueThreadTitle, pickLeadName } from "./thread-title";
import { groupLookupPhones } from "./group-booking";
import { isGrassfedTeamPhone } from "./team-phones";
import { preferProspectDisplayName } from "./prospect-name";

async function bookingFromPhones(phones: string[]) {
  if (phones.length === 0) return null;
  return prisma.booking.findFirst({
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
}

async function leadMetaForGroup(groupId: string): Promise<{
  leadName: string | null;
  subject: string | null;
}> {
  const group = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { bookingId: true, prospectPhone: true, participants: true, internal: true },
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
    const booking = await bookingFromPhones(phones);
    bookingName = booking?.prospectName ?? null;
    demoDate = booking?.demoDate ?? demoDate;
    closerName = booking?.demo?.closer?.name ?? closerName;
  }
  let itemName: string | null = null;
  try {
    const item = await prisma.demoCoordinatorItem.findFirst({
      where: { groupId },
      orderBy: { updatedAt: "desc" },
      select: { prospectName: true, closerName: true, demoDate: true },
    });
    itemName = item?.prospectName ?? null;
    closerName = closerName || item?.closerName || null;
    demoDate = demoDate || item?.demoDate || null;
  } catch {
    itemName = null;
  }
  const leadName = pickLeadName(
    preferProspectDisplayName(bookingName, itemName),
    bookingName,
    itemName
  );
  return {
    leadName,
    subject: formatSendblueThreadTitle(leadName, { demoDate, closerName }),
  };
}

async function groupIdIfProspect(groupId: string): Promise<
  { groupId: string } | { reason: "no_sendblue_group" | "internal_group" }
> {
  const row = await prisma.sendblueGroup.findUnique({
    where: { groupId },
    select: { groupId: true, internal: true },
  });
  const mapped = row
    ? null
    : await prisma.missiveConversation.findUnique({
        where: { groupId },
        select: { missiveConversationId: true },
      });
  return resolveSidebarGroupLookup({
    groupId,
    group: row,
    mappedConversationId: mapped?.missiveConversationId ?? null,
  });
}

export async function openChatForSidebar(input: OpenChatInput): Promise<OpenChatResult> {
  return resolveOpenChat(input, {
    enabled: () => missiveEnabled(),
    async findGroup(opts) {
      if (opts.groupId) {
        return groupIdIfProspect(opts.groupId);
      }
      if (opts.bookingId) {
        const byBooking = await prisma.sendblueGroup.findFirst({
          where: { bookingId: opts.bookingId, internal: false },
          select: { groupId: true },
        });
        if (byBooking) return byBooking;
      }
      const ten = normalizePhone10(opts.prospectPhone);
      if (ten && !isGrassfedTeamPhone(ten)) {
        const byPhone = await prisma.sendblueGroup.findFirst({
          where: { prospectPhone: { contains: ten }, internal: false },
          select: { groupId: true },
        });
        if (byPhone) return byPhone;
        const groups = await prisma.sendblueGroup.findMany({
          where: { internal: false, participants: { contains: ten } },
          select: { groupId: true, prospectPhone: true, participants: true },
          take: 20,
        });
        const match = groups.find((g) => groupLookupPhones(g).includes(ten));
        if (match) return { groupId: match.groupId };
      }
      if (opts.sourceKey) {
        const item = await prisma.demoCoordinatorItem.findFirst({
          where: { sourceKey: opts.sourceKey, groupId: { not: null } },
          select: { groupId: true },
        });
        if (item?.groupId) return groupIdIfProspect(item.groupId);
      }
      if (opts.bookingId) {
        const booking = await prisma.booking.findUnique({
          where: { id: opts.bookingId },
          select: { prospectPhone: true },
        });
        const bookingTen = normalizePhone10(booking?.prospectPhone);
        if (bookingTen && !isGrassfedTeamPhone(bookingTen)) {
          const groups = await prisma.sendblueGroup.findMany({
            where: { internal: false },
            select: { groupId: true, prospectPhone: true, participants: true, lastInboundAt: true },
          });
          const match = groups
            .filter((g) => groupLookupPhones(g).includes(bookingTen))
            .sort((a, b) => (b.lastInboundAt?.getTime() ?? 0) - (a.lastInboundAt?.getTime() ?? 0))[0];
          if (match) return { groupId: match.groupId };
        }
      }
      return { reason: "no_sendblue_group" };
    },
    async findMappedConversation(groupId) {
      const row = await prisma.missiveConversation.findUnique({ where: { groupId } });
      return row?.missiveConversationId ?? null;
    },
    async knownHandles(groupId) {
      const forwarded = await prisma.missiveForwardedMessage.findMany({
        where: { groupId },
        select: { sendblueHandle: true },
        take: 200,
      });
      return new Set(forwarded.map((f) => f.sendblueHandle));
    },
    discover: (groupId, handles) => discoverConversationForGroup(groupId, handles),
    leadMeta: leadMetaForGroup,
    async createConversation({ groupId, leadName, subject }) {
      const posted = await postCustomChannelMessage({
        groupId,
        fromName: leadName || "Prospect",
        fromId: groupId,
        bodyHtml: "Demo coordinator opened this SendBlue group.",
        externalId: `open-${groupId}`,
        outbound: false,
        conversationSubject: subject || formatSendblueThreadTitle(leadName),
      });
      return { ok: posted.ok, conversationId: posted.conversationId };
    },
    async saveMapping(groupId, conversationId) {
      await prisma.missiveConversation.upsert({
        where: { groupId },
        create: { groupId, missiveConversationId: conversationId },
        update: { missiveConversationId: conversationId },
      });
    },
    async renameConversation(conversationId, subject) {
      await updateConversationSubjects([{ id: conversationId, subject }]);
    },
  });
}
