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
import { resolveOpenChat, type OpenChatInput, type OpenChatResult } from "./open-chat";
import { formatSendblueThreadTitle, pickLeadName } from "./thread-title";

async function leadMetaForGroup(groupId: string): Promise<{
  leadName: string | null;
  subject: string | null;
}> {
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
        where: {
          supersededAt: null,
          prospectPhone: { contains: ten },
        },
        orderBy: { demoDate: "desc" },
        select: { prospectName: true },
      });
      bookingName = booking?.prospectName ?? null;
    }
  }
  let itemName: string | null = null;
  try {
    const item = await prisma.demoCoordinatorItem.findFirst({
      where: { groupId },
      orderBy: { updatedAt: "desc" },
      select: { prospectName: true },
    });
    itemName = item?.prospectName ?? null;
  } catch {
    itemName = null;
  }
  const leadName = pickLeadName(bookingName, itemName);
  return { leadName, subject: formatSendblueThreadTitle(leadName) };
}

export async function openChatForSidebar(input: OpenChatInput): Promise<OpenChatResult> {
  return resolveOpenChat(input, {
    enabled: () => missiveEnabled(),
    async findGroup(opts) {
      if (opts.groupId) {
        const row = await prisma.sendblueGroup.findUnique({
          where: { groupId: opts.groupId },
          select: { groupId: true, internal: true },
        });
        if (row && !row.internal) return { groupId: row.groupId };
        // Mapping may exist even if the SendblueGroup row is missing.
        const mapped = await prisma.missiveConversation.findUnique({
          where: { groupId: opts.groupId },
        });
        if (mapped) return { groupId: opts.groupId };
        return row ? { groupId: row.groupId } : { groupId: opts.groupId };
      }
      if (opts.bookingId) {
        const byBooking = await prisma.sendblueGroup.findFirst({
          where: { bookingId: opts.bookingId, internal: false },
          select: { groupId: true },
        });
        if (byBooking) return byBooking;
      }
      const ten = normalizePhone10(opts.prospectPhone);
      if (ten) {
        const byPhone = await prisma.sendblueGroup.findFirst({
          where: { prospectPhone: { contains: ten }, internal: false },
          select: { groupId: true },
        });
        if (byPhone) return byPhone;
      }
      if (opts.sourceKey) {
        const item = await prisma.demoCoordinatorItem.findFirst({
          where: { sourceKey: opts.sourceKey, groupId: { not: null } },
          select: { groupId: true },
        });
        if (item?.groupId) return { groupId: item.groupId };
      }
      return null;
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
        conversationSubject: subject,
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
