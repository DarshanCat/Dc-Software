-- AlterTable: OMS v2 (MRB result fills Quality; SCM approval in OMS). All nullable, NULL for every existing DC.
ALTER TABLE "DeliveryChallan" ADD COLUMN "omsMrbApplicable" BOOLEAN;
ALTER TABLE "DeliveryChallan" ADD COLUMN "omsMrbAppliedAt" TIMESTAMP(3);
ALTER TABLE "DeliveryChallan" ADD COLUMN "omsScmApprovedAt" TIMESTAMP(3);
ALTER TABLE "DeliveryChallan" ADD COLUMN "omsScmApprovedBy" TEXT;

-- CreateTable
CREATE TABLE "OmsInboundEvent" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "omsIntentId" TEXT NOT NULL,
    "dcNumber" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OmsInboundEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OmsInboundEvent_eventId_key" ON "OmsInboundEvent"("eventId");

-- CreateIndex
CREATE INDEX "OmsInboundEvent_omsIntentId_idx" ON "OmsInboundEvent"("omsIntentId");
