/**
 * Quality inspection rules, shared by the manual action (submitQualityInspection, a Quality user) and by the
 * automatic fill from the OMS MRB result (services/oms-quality.service.ts). One place for the rules, so the
 * two paths cannot drift apart.
 *
 * This is a plain module on purpose: it is NOT a "use server" file, so nothing here is callable from the browser.
 */
import { Prisma } from "@prisma/client";

/** A DC can be inspected while it is in one of these statuses. */
export const QUALITY_ALLOWED_STATUSES = ["STORE_VERIFIED", "QUALITY_PENDING", "SECURITY_RETURNED", "STORE_CONFIRMED"];

export type QualityDecision = "PASSED" | "PARTIAL_ACCEPTANCE" | "REJECTED" | "SCRAPPED";

export interface QualityNumbers {
  goodQty: number;
  rejectionQty: number;
  scrapQty: number;
}

export interface QualityDcFacts {
  status: string;
  storeReceivedQty: unknown;
  actualInwardQty: unknown;
  securityFgQuantity: unknown;
  storeReceivedDate: Date | null;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function validateQualityNotNegative(input: QualityNumbers): string | null {
  if (input.goodQty < 0 || input.rejectionQty < 0 || input.scrapQty < 0) {
    return "Quality quantities (Good, Rejection, Scrap) cannot be negative.";
  }
  return null;
}

/** The quantity the three numbers must add up to: what Store received, else what Security recorded inward. */
export function qualityTargetQty(dc: QualityDcFacts): number {
  const storeReceived = num(dc.storeReceivedQty);
  const actualInward = num(dc.actualInwardQty) !== null ? (num(dc.actualInwardQty) as number) : num(dc.securityFgQuantity) ?? 0;
  return storeReceived !== null ? storeReceived : actualInward;
}

/** Status and reconciliation rules (Good + Rejection + Scrap == Store Received Qty). */
export function validateQualityAgainstDc(dc: QualityDcFacts, input: QualityNumbers): string | null {
  if (!QUALITY_ALLOWED_STATUSES.includes(dc.status)) {
    return `DC must be in STORE_VERIFIED or returned status for Quality Inspection. Current: ${dc.status}`;
  }
  const targetQty = qualityTargetQty(dc);
  // Mandatory Quantity Reconciliation Validation: Good + Rejection + Scrap == Store Received Qty.
  // Compared with a small epsilon, not strict equality - these are plain JS
  // numbers (fractional kg weights), so e.g. 10.1 + 0.2 !== 10.3 due to binary
  // floating-point rounding even when the business values are exactly equal.
  const sum = input.goodQty + input.rejectionQty + input.scrapQty;
  if (Math.abs(sum - targetQty) > 0.001) {
    return `Good + Rejection + Scrap (${sum}) must equal the Store Received Qty (${targetQty}).`;
  }
  return null;
}

/** The decision a Quality user would pick for these numbers (used only for the automatic fill). */
export function deriveQualityDecision(n: QualityNumbers): QualityDecision {
  if (n.rejectionQty === 0 && n.scrapQty === 0) return "PASSED";
  if (n.goodQty > 0) return "PARTIAL_ACCEPTANCE";
  return n.rejectionQty > 0 ? "REJECTED" : "SCRAPPED";
}

/** The DeliveryChallan update for a completed inspection (the same fields the manual action has always written). */
export function qualityUpdateData(
  dc: QualityDcFacts,
  input: QualityNumbers & { qualityDecision: QualityDecision; inspectionRemarks?: string },
  actor: { inspectedBy: string; now: Date },
): Prisma.DeliveryChallanUpdateInput {
  const targetQty = qualityTargetQty(dc);
  return {
    status: "QUALITY_COMPLETED",
    ...(dc.storeReceivedQty === null
      ? { storeReceivedQty: new Prisma.Decimal(targetQty), storeReceivedDate: dc.storeReceivedDate || actor.now }
      : {}),
    goodQty: new Prisma.Decimal(input.goodQty),
    rejectionQty: new Prisma.Decimal(input.rejectionQty),
    scrapQty: new Prisma.Decimal(input.scrapQty),
    qualityDecision: input.qualityDecision,
    inspectionDate: actor.now,
    inspectedBy: actor.inspectedBy,
    inspectionRemarks: input.inspectionRemarks || null,

    // Sync legacy quality fields
    finalApprovedFgQuantity: new Prisma.Decimal(input.goodQty),
    finalApprovedRejectionQuantity: new Prisma.Decimal(input.rejectionQty),
    finalApprovedScrapQuantity: new Prisma.Decimal(input.scrapQty),
  };
}

export function qualityHistoryReason(input: QualityNumbers & { qualityDecision: QualityDecision }): string {
  return `Quality Inspection Completed (Good: ${input.goodQty}, Reject: ${input.rejectionQty}, Scrap: ${input.scrapQty}). Decision: ${input.qualityDecision}`;
}

/** An OMS-linked DC takes its Quality numbers from the OMS MRB, unless OMS said no MRB applies (applicable=false). */
export function qualityComesFromOms(dc: { omsIntentId?: string | null; omsMrbApplicable?: boolean | null }): boolean {
  return !!dc.omsIntentId && dc.omsMrbApplicable !== false;
}

/** The step after Quality waits for SCM's approval in OMS, but only when the OMS MRB did the Quality. */
export function waitingForScmApproval(dc: { omsIntentId?: string | null; omsMrbApplicable?: boolean | null; omsScmApprovedAt?: Date | null }): boolean {
  return !!dc.omsIntentId && dc.omsMrbApplicable === true && !dc.omsScmApprovedAt;
}
