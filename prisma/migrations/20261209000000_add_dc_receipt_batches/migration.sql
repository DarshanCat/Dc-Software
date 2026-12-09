-- Additive only: a new table for per-batch receipt history. No existing table or row is changed.
CREATE TABLE "DcReceiptBatch" (
    "id" TEXT NOT NULL,
    "dcId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "batchNo" INTEGER NOT NULL,
    "quantity" DECIMAL(12,3) NOT NULL,
    "cumulativeQty" DECIMAL(12,3) NOT NULL,
    "expectedQty" DECIMAL(12,3),
    "isPartial" BOOLEAN NOT NULL DEFAULT false,
    "statusAfter" TEXT NOT NULL,
    "receivedDate" TIMESTAMP(3),
    "vehicleNumber" TEXT,
    "transporter" TEXT,
    "documentNo" TEXT,
    "invoiceNumber" TEXT,
    "remarks" TEXT,
    "recordedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DcReceiptBatch_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DcReceiptBatch_dcId_stage_idx" ON "DcReceiptBatch"("dcId", "stage");

ALTER TABLE "DcReceiptBatch" ADD CONSTRAINT "DcReceiptBatch_dcId_fkey" FOREIGN KEY ("dcId") REFERENCES "DeliveryChallan"("id") ON DELETE CASCADE ON UPDATE CASCADE;
