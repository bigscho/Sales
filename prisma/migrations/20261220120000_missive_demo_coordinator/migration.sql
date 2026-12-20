-- Missive Demo Coordinator — SendBlue <-> Missive bridge + coordinator sidebar.
--
-- APPLY BY HAND before enabling traffic on the deploy. Vercel does not run
-- migrations (`npm run build` = `prisma generate && next build`), and this repo
-- does not use `prisma migrate deploy` (production was built with `db push`;
-- `_prisma_migrations` is not a baseline).
--
-- Additive only: four new empty tables, no ALTERs, no drops, no data changes.
-- Every statement is IF NOT EXISTS, so re-running is a no-op. Until this is
-- applied, the new code paths catch Prisma P2021 (table does not exist) and
-- degrade gracefully — existing webhooks keep their responses.

CREATE TABLE IF NOT EXISTS "MissiveConversation" (
  "id" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "missiveConversationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MissiveConversation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "MissiveConversation_groupId_key" ON "MissiveConversation"("groupId");
CREATE INDEX IF NOT EXISTS "MissiveConversation_missiveConversationId_idx" ON "MissiveConversation"("missiveConversationId");

CREATE TABLE IF NOT EXISTS "MissiveForwardedMessage" (
  "sendblueHandle" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "direction" TEXT NOT NULL,
  "forwardedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MissiveForwardedMessage_pkey" PRIMARY KEY ("sendblueHandle")
);

CREATE INDEX IF NOT EXISTS "MissiveForwardedMessage_groupId_idx" ON "MissiveForwardedMessage"("groupId");

CREATE TABLE IF NOT EXISTS "MissiveOutboundSend" (
  "id" TEXT NOT NULL,
  "missiveMessageId" TEXT NOT NULL,
  "groupId" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "failureReason" TEXT,
  "sendblueMessageHandle" TEXT,
  "contentHash" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MissiveOutboundSend_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "MissiveOutboundSend_missiveMessageId_key" ON "MissiveOutboundSend"("missiveMessageId");
CREATE UNIQUE INDEX IF NOT EXISTS "MissiveOutboundSend_sendblueMessageHandle_key" ON "MissiveOutboundSend"("sendblueMessageHandle");
CREATE INDEX IF NOT EXISTS "MissiveOutboundSend_groupId_createdAt_idx" ON "MissiveOutboundSend"("groupId", "createdAt");

CREATE TABLE IF NOT EXISTS "DemoCoordinatorItem" (
  "id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "sourceKey" TEXT NOT NULL,
  "bookingId" TEXT,
  "demoDate" TIMESTAMP(3),
  "listDateEt" TEXT NOT NULL,
  "prospectName" TEXT NOT NULL,
  "prospectEmail" TEXT,
  "prospectPhone" TEXT,
  "listingAddress" TEXT,
  "addressKind" TEXT NOT NULL DEFAULT 'none',
  "closerName" TEXT,
  "calendarLabel" TEXT,
  "groupId" TEXT,
  "callAttempts" INTEGER NOT NULL DEFAULT 0,
  "callLog" JSONB,
  "confirmStatus" TEXT NOT NULL DEFAULT 'pending',
  "notes" TEXT,
  "rescheduleReason" TEXT,
  "sources" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "surfacedAt" TIMESTAMP(3),
  "lastSeenInboundAt" TIMESTAMP(3),
  "rebookedAt" TIMESTAMP(3),
  "rebookedFor" TIMESTAMP(3),
  "addedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "DemoCoordinatorItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "DemoCoordinatorItem_kind_sourceKey_listDateEt_key" ON "DemoCoordinatorItem"("kind", "sourceKey", "listDateEt");
CREATE INDEX IF NOT EXISTS "DemoCoordinatorItem_kind_listDateEt_idx" ON "DemoCoordinatorItem"("kind", "listDateEt");
CREATE INDEX IF NOT EXISTS "DemoCoordinatorItem_groupId_idx" ON "DemoCoordinatorItem"("groupId");
