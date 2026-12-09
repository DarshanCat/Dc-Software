/**
 * OMS "cancel a DC-linked vendor trip" (DC Software side).
 *
 * SCM cancels a trip in OMS before anything has come back. OMS first asks DC Software to remove the DC it made
 * for that dispatch. DC Software is the authority on whether that is safe: it only deletes a DC that is still
 * paper (DRAFT / PENDING_APPROVAL / APPROVED) with no dispatch, security, store, receipt or recovery history.
 * Otherwise it answers 409 and OMS keeps the trip as it is.
 *
 * The delete is one transaction: the DC's notifications, the OMS request marked CANCELLED, any unsent message
 * to OMS about this request dropped, the DC removed (items, status history and receipt batches cascade), and an
 * AuditLog row written. A retry of the same call is a harmless no-op.
 */
import type { Prisma, PrismaClient } from "@prisma/client";

export const CANCELLABLE_DC_STATUSES = ["DRAFT", "PENDING_APPROVAL", "APPROVED"] as const;

export interface ParsedCancelDc {
  omsIntentId: string;
  dcNumber: string | null;
  reason: string;
  cancelledBy: string;
}

export function parseCancelDcRequest(body: unknown): { ok: true; value: ParsedCancelDc } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const omsIntentId = str(b.intent_id);
  if (!omsIntentId || omsIntentId.length > 100) return { ok: false, error: "intent_id is required." };
  const reason = str(b.reason);
  if (reason.length < 3) return { ok: false, error: "A reason (at least 3 characters) is required." };
  if (reason.length > 500) return { ok: false, error: "reason is too long (500 characters at most)." };
  const dcNumber = str(b.dc_number) || null;
  const cancelledBy = (str(b.cancelled_by) || "OMS").slice(0, 200);
  return { ok: true, value: { omsIntentId, dcNumber, reason, cancelledBy } };
}

export type CancelDcResult =
  | { ok: true; status: 200; result: "DELETED" | "ALREADY_CANCELLED"; dcNumber: string | null }
  | { ok: false; status: 404 | 409; error: string };

const MOVED_ON_STATUS_LABEL = (s: string) => s.replace(/_/g, " ").toLowerCase();

/** Why this DC may not be deleted, or null when it is still plain paper. */
export function blockingReason(dc: {
  status: string;
  dispatch: unknown;
  receipts: unknown[];
  scrapReceipts: unknown[];
  reconciliation: unknown;
  exceptions: unknown[];
  recoveryRequirements: unknown[];
  recoveryReceipts: unknown[];
  classifications: unknown[];
  amendments: unknown[];
  receiptBatches: unknown[];
  statusHistory: { toStatus: string }[];
  [k: string]: unknown;
}): string | null {
  if (!(CANCELLABLE_DC_STATUSES as readonly string[]).includes(dc.status)) {
    return `DC is ${MOVED_ON_STATUS_LABEL(dc.status)}; only a DC that has not been dispatched can be removed.`;
  }
  if (
    dc.dispatch !== null || dc.receipts.length || dc.scrapReceipts.length || dc.reconciliation !== null ||
    dc.exceptions.length || dc.recoveryRequirements.length || dc.recoveryReceipts.length ||
    dc.classifications.length || dc.amendments.length || dc.receiptBatches.length
  ) {
    return "DC already has dispatch, receipt or follow-up records.";
  }
  // Security / store / quality / approval / payment entries live as plain columns on the DC.
  const entryFields = [
    "securityDispatchQuantity", "securityDispatchedAt", "securityDispatchDate", "dispatchedAt",
    "securityFgQuantity", "securityRejectionQuantity", "securityScrapQuantity", "securityReturnDate", "securityEnteredAt",
    "actualInwardQty", "inwardDate", "storeReceivedQty", "storeReceivedDate", "storeVerifiedAt",
    "storeVerifiedFgQuantity", "goodQty", "inspectionDate", "finalApprovedAt", "invoiceNumber", "paymentDate", "closedAt",
  ];
  const touched = entryFields.filter((f) => dc[f] !== null && dc[f] !== undefined);
  if (touched.length) return `DC already has dispatch, security or store entries (${touched.slice(0, 3).join(", ")}).`;
  const moved = dc.statusHistory.filter((h) => !["DRAFT", "SENT_BACK", "PENDING_APPROVAL", "APPROVED"].includes(h.toStatus));
  if (moved.length) return "DC has already moved past approval.";
  return null;
}

export async function cancelDcForOms(db: PrismaClient, v: ParsedCancelDc): Promise<CancelDcResult> {
  const intent = await db.omsWoIntent.findUnique({ where: { omsIntentId: v.omsIntentId } });
  const dcInclude = {
    dispatch: true, receipts: true, scrapReceipts: true, reconciliation: true, exceptions: true,
    recoveryRequirements: true, recoveryReceipts: true, classifications: true, amendments: true,
    receiptBatches: true, statusHistory: true,
  } as const;
  const dc = await db.deliveryChallan.findFirst({ where: { omsIntentId: v.omsIntentId }, include: dcInclude });

  if (!dc) {
    if (intent?.status === "CANCELLED") return { ok: true, status: 200, result: "ALREADY_CANCELLED", dcNumber: v.dcNumber };
    return { ok: false, status: 404, error: "No DC was created for this request." };
  }
  if (v.dcNumber && v.dcNumber !== dc.dcNumber) {
    return { ok: false, status: 409, error: `This request's DC is ${dc.dcNumber}, not ${v.dcNumber}.` };
  }
  const blocked = blockingReason(dc as never);
  if (blocked) return { ok: false, status: 409, error: blocked };

  const dcId = dc.id;
  const dcNumber = dc.dcNumber;
  await db.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.notification.deleteMany({
      where: {
        OR: [
          { entityType: "DeliveryChallan", entityId: dcId },
          ...(intent ? [{ entityType: "OmsWoIntent", entityId: intent.id }] : []),
        ],
      },
    });
    if (intent) await tx.omsWoIntent.update({ where: { id: intent.id }, data: { status: "CANCELLED" } });
    // Anything still waiting to be told to OMS about this DC is now moot.
    await tx.omsIntegrationEvent.updateMany({
      where: { omsIntentId: v.omsIntentId, status: "PENDING" },
      data: { status: "FAILED", lastError: "DC removed on OMS cancellation." },
    });
    await tx.deliveryChallan.delete({ where: { id: dcId } });
    await tx.auditLog.create({
      data: {
        userId: null,
        action: "OMS_TRIP_CANCELLED_DC_DELETED",
        module: "DeliveryChallan",
        entityType: "DeliveryChallan",
        entityId: dcId,
        oldValue: { dcNumber, status: dc.status, woNumber: dc.woNumber, omsIntentId: v.omsIntentId } as object,
        newValue: { deleted: true } as object,
        reason: `OMS trip cancelled by ${v.cancelledBy}: ${v.reason}. DC ${dcNumber} deleted.`,
      },
    });
  });
  return { ok: true, status: 200, result: "DELETED", dcNumber };
}
