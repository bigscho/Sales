// Missive outgoing webhook — the coordinator replied in the custom channel and
// the text must go to the prospect's SendBlue group. Logic + guards live in
// src/lib/demo-coordinator/missive-webhook.ts (claim-first idempotency, opt-out
// enforcement, internal-group refusal, 8s send timeout). This shell verifies
// the HMAC signature against the RAW body and wires real dependencies.

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { sendGroupMessage, sendMessage } from "@/lib/sendblue";
import { isRecipientOptedOut } from "@/lib/confirmations/opt-out";
import { directGroupId } from "@/lib/demo-coordinator/text-routing";
import { getConversationMessages, missiveEnabled } from "@/lib/missive";
import {
  processMissiveOutgoing,
  verifyMissiveSignature,
  type MissiveWebhookDeps,
} from "@/lib/demo-coordinator/missive-webhook";
import { isMissingTableError } from "@/lib/demo-coordinator/coordinator-items";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function prodDeps(): MissiveWebhookDeps {
  return {
    db: {
      async claimOutbound(messageId, hash) {
        try {
          await prisma.missiveOutboundSend.create({
            data: {
              missiveMessageId: messageId,
              groupId: "resolving",
              status: "pending",
              contentHash: hash,
            },
          });
          return "claimed";
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
            return "duplicate";
          }
          throw err;
        }
      },
      async updateOutbound(messageId, data) {
        await prisma.missiveOutboundSend.update({
          where: { missiveMessageId: messageId },
          data,
        });
      },
      async findGroupByConversation(conversationId) {
        const rows = await prisma.missiveConversation.findMany({
          where: { missiveConversationId: conversationId }, select: { groupId: true }, take: 2,
        });
        return rows.length > 1 ? false : rows[0]?.groupId ?? null;
      },
      async getGroup(groupId) {
        if (groupId.startsWith("dm:")) {
          const row = await prisma.missiveConversation.findUnique({ where: { groupId } });
          return row?.directPhone && row.directLine && directGroupId(row.directLine, row.directPhone) === groupId
            ? { internal: false, prospectPhone: row.directPhone } : null;
        }
        const row = await prisma.sendblueGroup.findUnique({
          where: { groupId },
          select: { internal: true, prospectPhone: true },
        });
        return row;
      },
      async saveConversationId(groupId, conversationId) {
        await prisma.missiveConversation.upsert({
          where: { groupId },
          create: { groupId, missiveConversationId: conversationId },
          update: { missiveConversationId: conversationId },
        });
      },
      async groupsForForwardedHandles(handles) {
        const rows = await prisma.missiveForwardedMessage.findMany({
          where: { sendblueHandle: { in: handles } },
          select: { groupId: true },
        });
        return rows.map(row => row.groupId);
      },
      async registerForwardedOutbound(handle, groupId) {
        await prisma.missiveForwardedMessage.upsert({
          where: { sendblueHandle: handle },
          create: { sendblueHandle: handle, groupId, direction: "outbound" },
          update: {},
        });
      },
    },
    isOptedOut: (phone, groupId) => isRecipientOptedOut(phone, groupId),
    async sendGroupMessage(opts) {
      if (!opts.groupId.startsWith("dm:")) return sendGroupMessage(opts);
      const row = await prisma.missiveConversation.findUnique({ where: { groupId: opts.groupId } });
      if (!row?.directPhone || !row.directLine || directGroupId(row.directLine, row.directPhone) !== opts.groupId) {
        throw new Error("missing_direct_route");
      }
      return sendMessage({ number: row.directPhone, fromNumber: row.directLine, content: opts.content });
    },
    fetchConversationMessages: (conversationId) => getConversationMessages(conversationId),
  };
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();

  // Signature: fail closed when the secret is unset; accept either header name.
  const header =
    request.headers.get("x-hook-signature") || request.headers.get("x-missive-signature");
  if (!verifyMissiveSignature(rawBody, header, process.env.MISSIVE_WEBHOOK_SECRET)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  if (!missiveEnabled()) return NextResponse.json({ sent: false, reason: "bridge_disabled" });

  try {
    const outcome = await processMissiveOutgoing(rawBody, prodDeps());
    return NextResponse.json(outcome.body, { status: outcome.status });
  } catch (err) {
    if (isMissingTableError(err)) {
      // Migration not applied yet — acknowledge so Missive does not retry-storm.
      return NextResponse.json({ sent: false, reason: "migration_pending" }, { status: 200 });
    }
    console.error("missive webhook error:", err instanceof Error ? err.message : "error");
    return NextResponse.json({ sent: false, reason: "internal_error" }, { status: 200 });
  }
}

export async function GET() {
  return NextResponse.json({ status: "ok", webhook: "missive" });
}
