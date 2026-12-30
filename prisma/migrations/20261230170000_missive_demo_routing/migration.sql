-- AlterTable
ALTER TABLE "MissiveConversation" ADD COLUMN     "demoKey" TEXT,
ADD COLUMN     "directLine" TEXT,
ADD COLUMN     "directPhone" TEXT,
ADD COLUMN     "routeReason" TEXT,
ADD COLUMN     "routedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "DemoCoordinatorItem" ADD COLUMN     "verifiedDemoAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MissiveDemoEmail" (
    "conversationId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "demoKey" TEXT NOT NULL,
    "demoDate" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "noticeTime" TIMESTAMP(3),
    "labeled" BOOLEAN NOT NULL DEFAULT false,
    "dirty" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "MissiveDemoEmail_pkey" PRIMARY KEY ("conversationId")
);

-- CreateTable
CREATE TABLE "MissiveDemoRetry" (
    "messageId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "lastAttemptAt" TIMESTAMP(3),
    CONSTRAINT "MissiveDemoRetry_pkey" PRIMARY KEY ("messageId")
);

-- CreateIndex
CREATE INDEX "MissiveDemoEmail_labeled_dirty_idx" ON "MissiveDemoEmail"("labeled", "dirty");

CREATE INDEX "MissiveDemoRetry_lastAttemptAt_receivedAt_idx" ON "MissiveDemoRetry"("lastAttemptAt", "receivedAt");
