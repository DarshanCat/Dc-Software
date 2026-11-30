-- AlterTable: link a DC to the OMS vendor request it was created from (NULL for every existing DC)
ALTER TABLE "DeliveryChallan" ADD COLUMN "omsIntentId" TEXT;

-- CreateTable
CREATE TABLE "OmsWoIntent" (
    "id" TEXT NOT NULL,
    "omsIntentId" TEXT NOT NULL,
    "woNumber" TEXT NOT NULL,
    "partNumber" TEXT,
    "partDescription" TEXT,
    "materialGrade" TEXT,
    "heatNumbers" TEXT[],
    "customerName" TEXT,
    "stage" TEXT,
    "sourceState" TEXT,
    "qty" INTEGER NOT NULL,
    "vendorName" TEXT,
    "processName" TEXT,
    "targetReturnStage" TEXT,
    "expectedReturnDate" TIMESTAMP(3),
    "remarks" TEXT,
    "plannedBy" TEXT,
    "plannedAt" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "dcId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OmsWoIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OmsIntegrationEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "dcId" TEXT,
    "omsIntentId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "OmsIntegrationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeliveryChallan_omsIntentId_idx" ON "DeliveryChallan"("omsIntentId");

-- CreateIndex
CREATE UNIQUE INDEX "OmsWoIntent_omsIntentId_key" ON "OmsWoIntent"("omsIntentId");

-- CreateIndex
CREATE INDEX "OmsWoIntent_status_idx" ON "OmsWoIntent"("status");

-- CreateIndex
CREATE INDEX "OmsWoIntent_woNumber_idx" ON "OmsWoIntent"("woNumber");

-- CreateIndex
CREATE INDEX "OmsIntegrationEvent_omsIntentId_createdAt_idx" ON "OmsIntegrationEvent"("omsIntentId", "createdAt");

-- CreateIndex
CREATE INDEX "OmsIntegrationEvent_dcId_idx" ON "OmsIntegrationEvent"("dcId");

-- CreateIndex
CREATE INDEX "OmsIntegrationEvent_status_idx" ON "OmsIntegrationEvent"("status");
