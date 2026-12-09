import { Prisma } from "@prisma/client";

type BatchInput = {
  dcId: string;
  stage: "SECURITY" | "STORE";
  /** Number of batches already recorded for this DC and stage (the new one is count + 1). */
  existingCount: number;
  quantity: number;
  cumulativeQty: number;
  expectedQty: number;
  isPartial: boolean;
  statusAfter: string;
  receivedDate?: Date | null;
  vehicleNumber?: string | null;
  transporter?: string | null;
  documentNo?: string | null;
  invoiceNumber?: string | null;
  remarks?: string | null;
  recordedBy?: string | null;
};

/** Data for one DcReceiptBatch row; written in the same transaction as the DC status change. */
export function receiptBatchData(b: BatchInput): Prisma.DcReceiptBatchUncheckedCreateInput {
  return {
    dcId: b.dcId,
    stage: b.stage,
    batchNo: b.existingCount + 1,
    quantity: new Prisma.Decimal(b.quantity),
    cumulativeQty: new Prisma.Decimal(b.cumulativeQty),
    expectedQty: b.expectedQty > 0 ? new Prisma.Decimal(b.expectedQty) : null,
    isPartial: b.isPartial,
    statusAfter: b.statusAfter,
    receivedDate: b.receivedDate ?? null,
    vehicleNumber: b.vehicleNumber || null,
    transporter: b.transporter || null,
    documentNo: b.documentNo || null,
    invoiceNumber: b.invoiceNumber || null,
    remarks: b.remarks || null,
    recordedBy: b.recordedBy ?? null,
  };
}
