"use server";

import { decideReceiptOutcome } from "@/lib/receipt-outcome";
import { receiptBatchData } from "@/server/dcs/receipt-batches";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { requirePermission, hasPermission, ForbiddenError, UnauthenticatedError } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { writeAudit } from "@/server/audit";
import { nextNumber, fiscalYearOf } from "@/services/number-sequence.service";
import { generateQrToken } from "@/services/dispatch.service";
import { Prisma, DcPurpose, DcStatus } from "@prisma/client";
import { z } from "zod";
import { stageResultBalance } from "@/analytics/math-engine";
import { notifyUsersWithPermission } from "@/server/notifications/service";
import { formatVendorFullAddress } from "@/lib/vendor-address";
import { findMatchingJobWorkPricing, resolvePricingUomMode } from "@/lib/job-work-pricing";
import { closeDc, revalidateSecurityPaths } from "./actions";
import { emitOmsEvent } from "@/services/oms-sync.service";
import {
  qualityComesFromOms, qualityHistoryReason, qualityUpdateData, validateQualityAgainstDc, validateQualityNotNegative,
  waitingForScmApproval,
} from "./quality-core";
import {
  outwardDcSchema,
  inwardReceiptSchema,
  storeReceiptConfirmSchema,
  qualityInspectionSchema,
  firstIssueMessage,
  validateMaterialWeightKg,
  validateMaterialGrade,
  validateMaterialType,
} from "@/lib/validation/dc";

async function checkPermission(user: any, permission: string): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!user) return { ok: false, error: "Not signed in." };
  try {
    await requirePermission(user, permission);
    return { ok: true };
  } catch (e) {
    if (e instanceof UnauthenticatedError) return { ok: false, error: "Not signed in." };
    if (e instanceof ForbiddenError) return { ok: false, error: "You do not have permission to perform this action." };
    return { ok: false, error: e instanceof Error ? e.message : "Permission denied." };
  }
}

function safeRevalidatePath(path: string) {
  try {
    revalidatePath(path);
  } catch {
    // Ignore revalidation errors during dynamic dev manifest invalidation
  }
}

const reviewActionSchema = z.enum(["APPROVE", "REJECT", "SEND_BACK", "HOLD"]);

// ---------------- 1. OUTWARD DC CREATION ----------------

export interface CreateOutwardDcInput {
  processId?: string;
  movementType?: "MATERIAL" | "TOOL" | "COMPANY_PROPERTY";
  isCommercialService?: boolean;
  destinationDepartment?: string;
  responsibleCustodian?: string;
  vendorId: string;
  department: string;
  woNumber?: string;
  partNumber?: string;
  partDescription?: string;
  materialGrade?: string;
  materialType?: "PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "REWORK";
  materialCategory?: "PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "REWORK";
  pricingBasis?: "RW" | "FG";
  ratePerQuantity?: number;
  outwardWeight?: number;
  outwardGatingWeight?: number;
  outwardQtyRw?: number;
  returningFgQuantity?: number;
  returnGatingQty?: number;
  rmUom?: string;
  fgUom?: string;
  dimensionUom?: string;
  length?: number;
  width?: number;
  height?: number;
  outwardBoringWeight?: number;
  remarks?: string;
  purpose?: DcPurpose;
  submitForApproval?: boolean;
}

export async function createOutwardDc(input: CreateOutwardDcInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CREATE);
  if (!permCheck.ok) return permCheck;

  if (user?.roleKeys?.includes("SECURITY") && !user.roleKeys.some((r: string) => ["ADMIN", "STORES", "PRODUCTION", "MANAGEMENT"].includes(r))) {
    return { ok: false, error: "Security role is strictly prohibited from creating Delivery Challans." };
  }

  const outwardError = firstIssueMessage(outwardDcSchema, input);
  if (outwardError) return { ok: false, error: outwardError };

  if (!input.vendorId) return { ok: false, error: "Supplier (Vendor) is mandatory." };

  const movementType = input.movementType || "MATERIAL";
  let resolvedProcessId = input.processId || null;
  let rate = input.ratePerQuantity ?? 0;
  let resolvedRmUom = input.rmUom || "NOS";

  if (
    movementType === "MATERIAL" &&
    rate <= 0 &&
    input.vendorId &&
    (prisma as any).jobWorkPricing?.findMany
  ) {
    const activeRules = await (prisma as any).jobWorkPricing.findMany({
      where: { vendorId: input.vendorId, active: true },
      select: { id: true, vendorId: true, processId: true, partNumber: true, uom: true, rate: true },
    });
    const matchedRule = findMatchingJobWorkPricing({
      pricings: activeRules.map((r: any) => ({ ...r, rate: Number(r.rate) })),
      vendorId: input.vendorId,
      processId: resolvedProcessId,
      partNumber: input.partNumber,
    });
    if (matchedRule) {
      rate = matchedRule.match.rate;
      resolvedRmUom = resolvePricingUomMode(matchedRule.match.uom);
      if (!resolvedProcessId && matchedRule.suggestedProcessId) {
        resolvedProcessId = matchedRule.suggestedProcessId;
      }
    }
  }

  if (movementType === "MATERIAL") {
    if (!input.woNumber) return { ok: false, error: "Work Order (WO ID) is mandatory for Material DCs." };
    if (!input.department) return { ok: false, error: "Department is mandatory." };
    if (!input.outwardWeight || isNaN(input.outwardWeight) || !isFinite(input.outwardWeight) || input.outwardWeight <= 0) {
      return { ok: false, error: "Material Weight (KG) is mandatory and must be greater than 0 for Material DCs." };
    }
    if (!input.length || isNaN(input.length) || !isFinite(input.length) || input.length <= 0) {
      return { ok: false, error: "Length (MM) is mandatory and must be greater than 0." };
    }
    if (!input.width || isNaN(input.width) || !isFinite(input.width) || input.width <= 0) {
      return { ok: false, error: "Width (MM) is mandatory and must be greater than 0." };
    }
    if (!input.height || isNaN(input.height) || !isFinite(input.height) || input.height <= 0) {
      return { ok: false, error: "Height (MM) is mandatory and must be greater than 0." };
    }
    if (!input.pricingBasis) {
      return { ok: false, error: "Please select a pricing basis: RW Quantity or Returning FG Quantity." };
    }
    if (rate <= 0) {
      return { ok: false, error: "Rate Per Quantity must be greater than zero." };
    }
    const weightError = validateMaterialWeightKg(movementType, input.outwardWeight);
    if (weightError) return { ok: false, error: weightError };
    const gradeError = validateMaterialGrade(movementType, input.materialGrade);
    if (gradeError) return { ok: false, error: gradeError };
    const materialTypeError = validateMaterialType(movementType, input.materialType || input.materialCategory);
    if (materialTypeError) return { ok: false, error: materialTypeError };
  }

  let pricingQty = 0;
  const isPerKg = resolvedRmUom === "KG" || resolvedRmUom === "KGS";
  if (isPerKg) {
    pricingQty = input.outwardWeight || 0;
  } else if (input.pricingBasis === "RW") {
    if (!input.outwardQtyRw || input.outwardQtyRw <= 0) {
      return { ok: false, error: "Outward Qty RW must be greater than zero when Price Based On is RW Quantity." };
    }
    pricingQty = input.outwardQtyRw;
  } else if (input.pricingBasis === "FG") {
    if (!input.returningFgQuantity || input.returningFgQuantity <= 0) {
      return { ok: false, error: "Returning FG Qty must be greater than zero when Price Based On is Returning FG Quantity." };
    }
    pricingQty = input.returningFgQuantity;
  }

  const expectedAmount = Number((rate * pricingQty).toFixed(2));
  const initialStatus: DcStatus = input.submitForApproval ? "PENDING_APPROVAL" : "DRAFT";
  const initialReason = input.submitForApproval
    ? "DC Created and Submitted for Manager Approval"
    : "DC Created as Draft";

  const vendor = await prisma.vendor.findUnique({ where: { id: input.vendorId } });
  if (!vendor) return { ok: false, error: "Selected Supplier was not found." };
  if (!vendor.active) return { ok: false, error: "Selected Supplier is inactive and cannot be used for a new DC." };

  const partNum = input.partNumber ? input.partNumber.trim() : "";
  let partDescriptionSnapshot: string | null = input.partDescription ? input.partDescription.trim() : null;

  if (partNum) {
    const itemMaster = await prisma.itemMaster.findFirst({ where: { partNumber: partNum } });
    if (itemMaster) {
      if (!itemMaster.active) {
        return { ok: false, error: "Selected Part is inactive and cannot be used for a new DC." };
      }
      partDescriptionSnapshot = itemMaster.partDescription;
    }
  }

  const now = new Date();
  const fy = fiscalYearOf(now);

  const result = await prisma.$transaction(async (tx) => {
    const dcNumber = await nextNumber(tx, { key: "DC", fiscalYear: fy });
    const qrToken = generateQrToken();

    const dc = await tx.deliveryChallan.create({
      data: {
        dcNumber,
        dcDate: now,
        movementType,
        isCommercialService: input.isCommercialService || false,
        destinationDepartment: input.destinationDepartment || null,
        responsibleCustodian: input.responsibleCustodian || null,
        woNumber: input.woNumber ? input.woNumber.trim() : "N/A",
        partNumber: partNum || null,
        rmQuantity: input.outwardQtyRw ? new Prisma.Decimal(input.outwardQtyRw) : null,
        returnFgQuantity: input.returningFgQuantity ? new Prisma.Decimal(input.returningFgQuantity) : null,
        returnGatingQty: input.returnGatingQty != null ? new Prisma.Decimal(input.returnGatingQty) : null,
        materialGrade: input.materialGrade ? input.materialGrade.trim() : null,
        materialType: (input.materialType || input.materialCategory) || null,
        materialCategory: input.materialType || input.materialCategory || "PRODUCTION",
        length: input.length ? new Prisma.Decimal(input.length) : null,
        width: input.width ? new Prisma.Decimal(input.width) : null,
        height: input.height ? new Prisma.Decimal(input.height) : null,
        dimensionUom: "MM",
        vendorId: input.vendorId,
        department: input.department ? input.department.trim() : null,
        purpose: input.purpose || "JOB_WORK",
        processId: resolvedProcessId,

        // Master Snapshot (Authoritative)
        supplierNameSnapshot: vendor.vendorName,
        supplierAddressSnapshot: formatVendorFullAddress(vendor) || null,
        supplierGstSnapshot: vendor.gstNumber || null,
        partNumberSnapshot: partNum || null,
        partDescriptionSnapshot: partDescriptionSnapshot,
        pricingSnapshot: new Prisma.Decimal(expectedAmount),

        // Commercial & Pricing Snapshot
        pricingBasis: input.pricingBasis,
        ratePerQuantity: new Prisma.Decimal(rate),
        pricingQuantitySnapshot: new Prisma.Decimal(pricingQty),
        expectedAmount: new Prisma.Decimal(expectedAmount),

        // Outward Fields
        outwardDate: now,
        outwardWeight: input.outwardWeight ? new Prisma.Decimal(input.outwardWeight) : null,
        outwardGatingWeight: input.outwardGatingWeight ? new Prisma.Decimal(input.outwardGatingWeight) : null,
        outwardQtyRw: input.outwardQtyRw ? new Prisma.Decimal(input.outwardQtyRw) : null,
        rmUom: resolvedRmUom,
        fgUom: input.fgUom || "NOS",
        outwardBoringWeight: input.outwardBoringWeight ? new Prisma.Decimal(input.outwardBoringWeight) : null,
        remarks: input.remarks || null,

        status: initialStatus,
        createdBy: user!.id,
        preparedByName: user!.email || "Factory User",
        qrToken,
      },
    });

    await tx.statusHistory.create({
      data: {
        dcId: dc.id,
        toStatus: initialStatus,
        changedBy: user!.id,
        reason: initialReason,
      },
    });

    return dc;
  });

  await writeAudit(prisma, {
    userId: user!.id,
    action: "OUTWARD_DC_CREATED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: result.id,
    reason: `Outward DC ${result.dcNumber} created for supplier ${vendor.vendorName}`,
  });

  safeRevalidatePath("/dcs");
  return { ok: true, dcId: result.id, dcNumber: result.dcNumber };
}

export interface UpdateOutwardDcInput extends CreateOutwardDcInput {
  dcId: string;
}

export async function updateOutwardDc(input: UpdateOutwardDcInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CREATE);
  if (!permCheck.ok) return permCheck;

  const outwardError = firstIssueMessage(outwardDcSchema, input);
  if (outwardError) return { ok: false, error: outwardError };

  if (!input.dcId) return { ok: false, error: "DC ID is required for update." };
  if (!input.vendorId) return { ok: false, error: "Supplier (Vendor) is mandatory." };
  if (!input.woNumber) return { ok: false, error: "Work Order (WO ID) is mandatory." };
  if (!input.department) return { ok: false, error: "Department is mandatory." };

  const existingDc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!existingDc) return { ok: false, error: "Delivery Challan not found." };

  if (existingDc.status !== "DRAFT" && existingDc.status !== "SENT_BACK") {
    return { ok: false, error: `Delivery Challan cannot be edited in current status (${existingDc.status}).` };
  }

  if (existingDc.movementType === "MATERIAL") {
    if (!input.outwardWeight || isNaN(input.outwardWeight) || !isFinite(input.outwardWeight) || input.outwardWeight <= 0) {
      return { ok: false, error: "Material Weight (KG) is mandatory and must be greater than 0 for Material DCs." };
    }
  }

  if (!input.pricingBasis) {
    return { ok: false, error: "Please select a pricing basis: RW Quantity or Returning FG Quantity." };
  }
  const rate = input.ratePerQuantity ?? 0;
  if (rate <= 0) {
    return { ok: false, error: "Rate Per Quantity must be greater than zero." };
  }
  const weightError = validateMaterialWeightKg(input.movementType || "MATERIAL", input.outwardWeight);
  if (weightError) return { ok: false, error: weightError };
  const gradeError = validateMaterialGrade(input.movementType || "MATERIAL", input.materialGrade);
  if (gradeError) return { ok: false, error: gradeError };
  const materialTypeError = validateMaterialType(input.movementType || "MATERIAL", input.materialType || input.materialCategory || existingDc.materialType || (existingDc as any).materialCategory);
  if (materialTypeError) return { ok: false, error: materialTypeError };

  let pricingQty = 0;
  const isPerKg = input.rmUom === "KG" || input.rmUom === "KGS";
  if (isPerKg) {
    pricingQty = input.outwardWeight || 0;
  } else if (input.pricingBasis === "RW") {
    if (!input.outwardQtyRw || input.outwardQtyRw <= 0) {
      return { ok: false, error: "Outward Qty RW must be greater than zero when Price Based On is RW Quantity." };
    }
    pricingQty = input.outwardQtyRw;
  } else if (input.pricingBasis === "FG") {
    if (!input.returningFgQuantity || input.returningFgQuantity <= 0) {
      return { ok: false, error: "Returning FG Qty must be greater than zero when Price Based On is Returning FG Quantity." };
    }
    pricingQty = input.returningFgQuantity;
  } else {
    return { ok: false, error: "Invalid pricing basis selected." };
  }

  const expectedAmount = Number((rate * pricingQty).toFixed(2));
  const newStatus: DcStatus = input.submitForApproval ? "PENDING_APPROVAL" : "DRAFT";
  const updateReason = input.submitForApproval
    ? "DC Updated and Submitted for Manager Approval"
    : "DC Edits Saved";

  const vendor = await prisma.vendor.findUnique({ where: { id: input.vendorId } });
  if (!vendor) return { ok: false, error: "Selected Supplier was not found." };
  if (!vendor.active) return { ok: false, error: "Selected Supplier is inactive." };

  const partNum = input.partNumber ? input.partNumber.trim() : "";
  let partDescriptionSnapshot: string | null = input.partDescription ? input.partDescription.trim() : null;

  if (partNum) {
    const itemMaster = await prisma.itemMaster.findFirst({ where: { partNumber: partNum } });
    if (itemMaster) {
      if (!itemMaster.active) {
        return { ok: false, error: "Selected Part is inactive." };
      }
      partDescriptionSnapshot = itemMaster.partDescription;
    }
  }

  const result = await prisma.$transaction(async (tx) => {
    const dc = await tx.deliveryChallan.update({
      where: { id: input.dcId },
      data: {
        woNumber: input.woNumber ? input.woNumber.trim() : "N/A",
        partNumber: partNum || null,
        rmQuantity: input.outwardQtyRw ? new Prisma.Decimal(input.outwardQtyRw) : null,
        returnFgQuantity: input.returningFgQuantity ? new Prisma.Decimal(input.returningFgQuantity) : null,
        returnGatingQty: input.returnGatingQty != null ? new Prisma.Decimal(input.returnGatingQty) : null,
        materialGrade: input.materialGrade ? input.materialGrade.trim() : null,
        materialType: (input.materialType || input.materialCategory) || null,
        materialCategory: input.materialType || input.materialCategory || existingDc.materialCategory || "PRODUCTION",
        vendorId: input.vendorId,
        department: input.department.trim(),
        purpose: input.purpose || "JOB_WORK",
        processId: input.processId !== undefined ? (input.processId || null) : undefined,

        // Master Snapshots
        supplierNameSnapshot: vendor.vendorName,
        supplierAddressSnapshot: formatVendorFullAddress(vendor) || null,
        supplierGstSnapshot: vendor.gstNumber || null,
        partNumberSnapshot: partNum || null,
        partDescriptionSnapshot: partDescriptionSnapshot,
        pricingSnapshot: new Prisma.Decimal(expectedAmount),

        // Commercial & Pricing Snapshot
        pricingBasis: input.pricingBasis,
        ratePerQuantity: new Prisma.Decimal(rate),
        pricingQuantitySnapshot: new Prisma.Decimal(pricingQty),
        expectedAmount: new Prisma.Decimal(expectedAmount),

        // Outward Fields
        outwardWeight: input.outwardWeight ? new Prisma.Decimal(input.outwardWeight) : null,
        outwardGatingWeight: input.outwardGatingWeight ? new Prisma.Decimal(input.outwardGatingWeight) : null,
        outwardQtyRw: input.outwardQtyRw ? new Prisma.Decimal(input.outwardQtyRw) : null,
        outwardBoringWeight: input.outwardBoringWeight ? new Prisma.Decimal(input.outwardBoringWeight) : null,
        remarks: input.remarks || null,

        status: newStatus,
      },
    });

    await tx.statusHistory.create({
      data: {
        dcId: dc.id,
        fromStatus: existingDc.status,
        toStatus: newStatus,
        changedBy: user!.id,
        reason: updateReason,
      },
    });

    return dc;
  });

  await writeAudit(prisma, {
    userId: user!.id,
    action: "OUTWARD_DC_UPDATED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: result.id,
    reason: `Outward DC ${result.dcNumber} updated`,
  });

  safeRevalidatePath("/dcs");
  safeRevalidatePath(`/dcs/${result.id}`);
  return { ok: true, dcId: result.id, dcNumber: result.dcNumber };
}

// ---------------- 1B. DRAFT DC DELETION (DRAFT ONLY) ----------------

export async function deleteDraftDc(dcId: string) {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };

  if (!dcId) return { ok: false, error: "DC ID is required." };

  const dc = await prisma.deliveryChallan.findUnique({
    where: { id: dcId },
    include: {
      dispatch: true,
      receipts: true,
      scrapReceipts: true,
      reconciliation: true,
      exceptions: true,
      recoveryRequirements: true,
      recoveryReceipts: true,
      classifications: true,
      statusHistory: true,
    },
  });

  if (!dc) return { ok: false, error: "Delivery Challan not found." };

  // Rule: ONLY DRAFT DCs can be deleted!
  if (dc.status !== "DRAFT") {
    return { ok: false, error: "Only Draft DCs can be deleted." };
  }

  // Authorization Check: Only creator or Admin/DC_CREATE user can delete their Draft DC
  const isCreator = dc.createdBy === user.id;
  const isAdmin = user.roleKeys?.includes("ADMIN");
  const hasCreatePerm = await hasPermission(user.id, PERMISSIONS.DC_CREATE);

  if (!isCreator && !isAdmin && !hasCreatePerm) {
    return { ok: false, error: "You are not authorized to delete this Draft DC." };
  }

  // Verify operational child record safety (Rule 9: No Cascade Damage)
  const hasOperationalRecords =
    dc.dispatch !== null ||
    dc.receipts.length > 0 ||
    dc.scrapReceipts.length > 0 ||
    dc.reconciliation !== null ||
    dc.exceptions.length > 0 ||
    dc.recoveryRequirements.length > 0 ||
    dc.recoveryReceipts.length > 0 ||
    dc.classifications.length > 0;

  if (hasOperationalRecords) {
    return { ok: false, error: "Cannot delete DC with existing operational history." };
  }

  // Also check status history: if there are transitions beyond DRAFT/SENT_BACK, prevent deletion
  const operationalHistory = dc.statusHistory.filter(
    (sh) => sh.toStatus !== "DRAFT" && sh.toStatus !== "SENT_BACK"
  );
  if (operationalHistory.length > 0) {
    return { ok: false, error: "Cannot delete DC with existing operational history." };
  }

  // Transaction: Delete initial statusHistory, then DeliveryChallan
  await prisma.$transaction(async (tx) => {
    await tx.statusHistory.deleteMany({
      where: { dcId: dc.id },
    });
    await tx.deliveryChallan.delete({
      where: { id: dc.id },
    });
  });

  // Audit Logging (Rule 14: Audit)
  await writeAudit(prisma, {
    userId: user.id,
    action: "DRAFT_DELETED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dc.id,
    reason: `Draft DC ${dc.dcNumber} deleted by ${user.email || user.id} (Role: ${user.roleKeys?.[0] || "USER"})`,
  });

  safeRevalidatePath("/dcs");
  safeRevalidatePath(`/dcs/${dc.id}`);
  return { ok: true, dcId: dc.id, dcNumber: dc.dcNumber };
}

// ---------------- 1C. SAFE ADMIN TEST/SAMPLE DC DELETION ----------------

export async function deleteTestDc(dcId: string) {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };

  // Security Requirement 1 & 2: ADMIN Role Only
  if (!user.roleKeys?.includes("ADMIN")) {
    return { ok: false, error: "403 Forbidden: Only Administrators are authorized to delete test/sample DCs." };
  }

  if (!dcId) return { ok: false, error: "DC ID is required." };

  const dc = await prisma.deliveryChallan.findUnique({
    where: { id: dcId },
    include: {
      dispatch: true,
      receipts: true,
      scrapReceipts: true,
      reconciliation: true,
      exceptions: true,
      recoveryRequirements: true,
      recoveryReceipts: true,
      classifications: true,
      statusHistory: true,
    },
  });

  if (!dc) return { ok: false, error: "Delivery Challan not found." };

  // Security Requirement 3: Explicit Test/Sample Marker Check
  const isExplicitTestMarker =
    dc.purpose === "SAMPLE" ||
    dc.purpose === "TRIAL" ||
    (dc.remarks && /test|demo|sample/i.test(dc.remarks)) ||
    /test|demo|sample/i.test(dc.dcNumber);

  if (!isExplicitTestMarker) {
    return {
      ok: false,
      error: "Deletion rejected: This DC is not explicitly marked as a TEST or SAMPLE record (e.g. Purpose: SAMPLE/TRIAL or Remarks/DC Number containing 'TEST').",
    };
  }

  // Security Requirement 4: Eligible early/non-operational status check
  const operationalStatuses = [
    "DISPATCHED",
    "AT_VENDOR",
    "SECURITY_PARTIALLY_RETURNED",
    "SECURITY_RETURNED",
    "INWARD_RECEIVED",
    "STORE_VERIFIED",
    "STORE_CONFIRMED",
    "CUSTODIAN_VERIFIED",
    "QUALITY_COMPLETED",
    "FINAL_APPROVED",
    "APPROVED_FOR_PAYMENT",
    "CLOSED",
    "PAYMENT_APPROVED",
    "MATERIAL_OUT",
    "MATERIAL_RETURNED",
    "PARTIALLY_RETURNED",
  ];

  if (operationalStatuses.includes(dc.status)) {
    return {
      ok: false,
      error: `Deletion rejected: Operational or completed DCs cannot be deleted (Current status: ${dc.status}). Only test/sample DCs in early states (DRAFT, PENDING_APPROVAL, REJECTED, CANCELLED) can be removed.`,
    };
  }

  // Security Requirement 5: Verify no operational child records exist
  const hasOperationalRecords =
    dc.dispatch !== null ||
    dc.receipts.length > 0 ||
    dc.scrapReceipts.length > 0 ||
    dc.reconciliation !== null ||
    dc.exceptions.length > 0 ||
    dc.recoveryRequirements.length > 0 ||
    dc.recoveryReceipts.length > 0 ||
    dc.classifications.length > 0;

  if (hasOperationalRecords) {
    return { ok: false, error: "Deletion rejected: Cannot delete DC with existing operational receipt or dispatch history." };
  }

  // Transaction: Clean up child items, status history, documents, and the DC row
  await prisma.$transaction(async (tx) => {
    await tx.deliveryChallanItem.deleteMany({ where: { dcId: dc.id } });
    await tx.statusHistory.deleteMany({ where: { dcId: dc.id } });
    await tx.document.deleteMany({ where: { entityType: "DeliveryChallan", entityId: dc.id } });
    await tx.deliveryChallan.delete({ where: { id: dc.id } });
  });

  await writeAudit(prisma, {
    userId: user.id,
    action: "TEST_DC_DELETED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dc.id,
    reason: `Test/Sample DC ${dc.dcNumber} deleted by Admin ${user.email || user.id}`,
  });

  safeRevalidatePath("/dcs");
  safeRevalidatePath(`/dcs/${dc.id}`);
  return { ok: true, dcId: dc.id, dcNumber: dc.dcNumber };
}

// ---------------- 2. INWARD RECEIPT (SECURITY ROLE) ----------------

export interface RecordInwardReceiptInput {
  dcId: string;
  actualInwardQty: number;
  inwardDate?: string;
  inwardDocumentNo?: string;
  invoiceNumber?: string;
  inwardGatingWeight?: number;
  inwardBoringWeight?: number;
  remarks?: string;
}

export async function recordInwardReceipt(input: RecordInwardReceiptInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.SECURITY_RETURN);
  if (!permCheck.ok) return permCheck;

  const inwardError = firstIssueMessage(inwardReceiptSchema, input);
  if (inwardError) return { ok: false, error: inwardError };

  if (input.actualInwardQty <= 0) {
    return { ok: false, error: "Actual Inward Quantity must be greater than zero." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (!["DISPATCHED", "AT_VENDOR"].includes(dc.status)) {
    return { ok: false, error: `DC must be DISPATCHED or AT_VENDOR for Inward Receipt. Current: ${dc.status}` };
  }

  const now = new Date();
  const inwardDate = input.inwardDate ? new Date(input.inwardDate) : now;

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: input.dcId },
      data: {
        status: "SECURITY_RETURNED",
        actualInwardQty: new Prisma.Decimal(input.actualInwardQty),
        securityFgQuantity: new Prisma.Decimal(input.actualInwardQty),
        inwardDate,
        inwardDocumentNo: input.inwardDocumentNo || null,
        invoiceNumber: input.invoiceNumber || dc.invoiceNumber,
        securityReturnDate: inwardDate,
        securityReturnTime: now.toLocaleTimeString(),
        securityReturnRemarks: input.remarks || null,
        securityEnteredBy: user!.id,
        securityEnteredAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId: input.dcId,
        fromStatus: dc.status,
        toStatus: "SECURITY_RETURNED",
        changedBy: user!.id,
        reason: `Physical Inward Receipt recorded (Actual Inward: ${input.actualInwardQty})`,
      },
    }),
    prisma.dcReceiptBatch.create({
      data: receiptBatchData({
        dcId: input.dcId, stage: "SECURITY", existingCount: await prisma.dcReceiptBatch.count({ where: { dcId: input.dcId, stage: "SECURITY" } }),
        quantity: input.actualInwardQty, cumulativeQty: input.actualInwardQty, expectedQty: Number(dc.returnFgQuantity ?? 0),
        isPartial: false, statusAfter: "SECURITY_RETURNED", receivedDate: inwardDate, documentNo: input.inwardDocumentNo,
        invoiceNumber: input.invoiceNumber || dc.invoiceNumber, remarks: input.remarks, recordedBy: user!.id,
      }),
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "SECURITY_INWARD_RECORDED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: input.dcId,
    reason: `Security recorded Inward Qty ${input.actualInwardQty}`,
  });

  await notifyUsersWithPermission(
    prisma,
    PERMISSIONS.STORE_VERIFY,
    {
      type: "DC_STATUS",
      title: `Inward Received - DC ${dc.dcNumber}`,
      body: `Material received at gate. Store confirmation required for DC ${dc.dcNumber}.`,
      entityType: "DeliveryChallan",
      entityId: input.dcId,
      targetUrl: `/dcs/${input.dcId}`,
    }
  );

  if (dc.omsIntentId) await emitOmsEvent("security-return", input.dcId);

  await revalidateSecurityPaths(input.dcId);
  return { ok: true };
}

// ---------------- 3. STORE RECEIPT CONFIRMATION (STORE ROLE) ----------------

export interface ConfirmStoreReceiptInput {
  dcId: string;
  storeReceivedQty: number;
  storeReceivedDate?: string;
  storeGatingWeight?: number;
  storeBoringWeight?: number;
  storeRemarks?: string;
  finalReceipt?: boolean;
  moreToCome?: boolean;
}

export async function confirmStoreReceipt(input: ConfirmStoreReceiptInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.STORE_VERIFY);
  if (!permCheck.ok) return permCheck;

  const storeError = firstIssueMessage(storeReceiptConfirmSchema, input);
  if (storeError) return { ok: false, error: storeError };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (dc.status !== "SECURITY_RETURNED" && dc.status !== "PARTIALLY_RECEIVED") {
    return { ok: false, error: `DC must be in SECURITY_RETURNED or PARTIALLY_RECEIVED status for Store Receipt Confirmation. Current: ${dc.status}` };
  }

  if (input.storeReceivedQty <= 0) {
    return { ok: false, error: "Store Received Quantity must be greater than zero." };
  }

  const expectedQty = Number(dc.actualInwardQty ?? dc.securityFgQuantity ?? 0);
  const alreadyReceived = Number(dc.storeReceivedQty ?? 0);
  const cumulativeQty = alreadyReceived + input.storeReceivedQty;

  if (expectedQty > 0 && cumulativeQty - expectedQty > 0.001) {
    const remaining = Math.max(expectedQty - alreadyReceived, 0);
    return {
      ok: false,
      error: `Store Received Qty (${input.storeReceivedQty}) exceeds the remaining expected quantity (${remaining.toFixed(3)}). Already received ${alreadyReceived} of an expected ${expectedQty}.`,
    };
  }

  const outcome = decideReceiptOutcome({ expected: expectedQty, cumulative: cumulativeQty, moreToCome: input.moreToCome, finalReceipt: input.finalReceipt });
  const isFullyReceived = outcome.reason === "complete" || outcome.reason === "unknown-expected";
  const newStatus: DcStatus = outcome.isPartial ? "PARTIALLY_RECEIVED" : "STORE_VERIFIED";
  const remainingAfter = outcome.remaining;
  const batchCount = await prisma.dcReceiptBatch.count({ where: { dcId: input.dcId, stage: "STORE" } });

  const now = new Date();
  const recDate = input.storeReceivedDate ? new Date(input.storeReceivedDate) : now;

  const reason =
    newStatus === "STORE_VERIFIED"
      ? isFullyReceived
        ? `Store Receipt Confirmed (${input.storeReceivedQty}, Total Received: ${cumulativeQty}). Moved to STORE_VERIFIED.`
        : `Store Receipt accepted as final despite shortfall (${input.storeReceivedQty}, Total Received: ${cumulativeQty} of expected ${expectedQty}). Moved to STORE_VERIFIED.`
      : `Partial Store Receipt recorded (${input.storeReceivedQty}, Total Received So Far: ${cumulativeQty} of expected ${expectedQty}, Remaining: ${remainingAfter}).`;

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: input.dcId },
      data: {
        status: newStatus,
        storeReceivedQty: new Prisma.Decimal(cumulativeQty),
        storeVerifiedFgQuantity: new Prisma.Decimal(cumulativeQty),
        storeReceivedDate: recDate,
        storeGatingWeight: input.storeGatingWeight !== undefined ? new Prisma.Decimal(input.storeGatingWeight) : undefined,
        storeBoringWeight: input.storeBoringWeight !== undefined ? new Prisma.Decimal(input.storeBoringWeight) : undefined,
        storeConfirmedBy: user!.id,
        storeRemarks: input.storeRemarks || null,
        storeVerifiedBy: user!.id,
        storeVerifiedAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId: input.dcId,
        fromStatus: dc.status,
        toStatus: newStatus,
        changedBy: user!.id,
        reason,
      },
    }),
    prisma.dcReceiptBatch.create({
      data: receiptBatchData({
        dcId: input.dcId, stage: "STORE", existingCount: batchCount, quantity: input.storeReceivedQty, cumulativeQty, expectedQty,
        isPartial: outcome.isPartial, statusAfter: newStatus, receivedDate: recDate, remarks: input.storeRemarks, recordedBy: user!.id,
      }),
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "STORE_RECEIPT_CONFIRMED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: input.dcId,
    reason: `Store confirmed quantity ${input.storeReceivedQty} (total received ${cumulativeQty})`,
  });

  await notifyUsersWithPermission(
    prisma,
    PERMISSIONS.RECEIPT_EDIT,
    {
      type: "DC_STATUS",
      title: newStatus === "STORE_VERIFIED" ? `Store Confirmed - DC ${dc.dcNumber}` : `Partial Store Receipt - DC ${dc.dcNumber}`,
      body:
        newStatus === "STORE_VERIFIED"
          ? `Store confirmed ${cumulativeQty} NOS for DC ${dc.dcNumber}. Quality inspection pending.`
          : `Store received ${input.storeReceivedQty} NOS for DC ${dc.dcNumber} (${cumulativeQty} of ${expectedQty} so far). Remaining ${remainingAfter} NOS still expected from vendor.`,
      entityType: "DeliveryChallan",
      entityId: input.dcId,
      targetUrl: `/dcs/${input.dcId}`,
    }
  );

  // OMS accepts one 'returns' event per verification (partial or final) and tracks what is still at the vendor itself,
  // so every batch is reported with its OWN count (never the running total, which would count earlier batches twice).
  if (dc.omsIntentId) await emitOmsEvent("returns", input.dcId, { good_qty: input.storeReceivedQty });

  revalidatePath(`/dcs/${input.dcId}`);
  revalidatePath("/dcs");
  return { ok: true, status: newStatus };
}

// ---------------- 4. QUALITY INSPECTION (QUALITY ROLE ONLY) ----------------

export interface SubmitQualityInspectionInput {
  dcId: string;
  goodQty: number;
  rejectionQty: number;
  scrapQty: number;
  qualityDecision: "PASSED" | "PARTIAL_ACCEPTANCE" | "REJECTED" | "SCRAPPED";
  inspectionRemarks?: string;
}

export async function submitQualityInspection(input: SubmitQualityInspectionInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.RECEIPT_EDIT);
  if (!permCheck.ok) return permCheck;

  // Strict Backend Role Check: SECURITY and STORE roles are strictly prohibited from creating/editing Quality quantities
  const roleKeys = user?.roleKeys || [];
  const isQualityAuthorized = roleKeys.some((r: string) => ["QUALITY", "ADMIN"].includes(r));
  if (!isQualityAuthorized) {
    return {
      ok: false,
      error: "403 Forbidden: Security and Store roles are strictly prohibited from entering or submitting Quality Inspection quantities.",
    };
  }

  const qualityError = firstIssueMessage(qualityInspectionSchema, input);
  if (qualityError) return { ok: false, error: qualityError };

  const negativeError = validateQualityNotNegative(input);
  if (negativeError) return { ok: false, error: negativeError };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  // A DC created from an OMS request takes its Quality numbers from the OMS MRB (unless OMS said no MRB applies).
  if (qualityComesFromOms(dc)) {
    return {
      ok: false,
      error: dc.omsMrbApplicable === true
        ? "Quality for this DC was filled in automatically from the OMS MRB."
        : "Waiting for the OMS MRB result: Quality for this DC is filled in from OMS.",
    };
  }

  // Status + Mandatory Quantity Reconciliation Validation: Good + Rejection + Scrap == Store Received Qty
  const dcError = validateQualityAgainstDc(dc, input);
  if (dcError) return { ok: false, error: dcError };

  const now = new Date();

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: input.dcId },
      data: qualityUpdateData(dc, input, { inspectedBy: user!.id, now }),
    }),
    prisma.statusHistory.create({
      data: {
        dcId: input.dcId,
        fromStatus: dc.status,
        toStatus: "QUALITY_COMPLETED",
        changedBy: user!.id,
        reason: qualityHistoryReason(input),
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "QUALITY_DECISION_SUBMITTED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: input.dcId,
    reason: `Quality Decision submitted: Decision ${input.qualityDecision} (Good: ${input.goodQty})`,
  });

  await notifyUsersWithPermission(
    prisma,
    PERMISSIONS.MANAGER_FINAL_APPROVE,
    {
      type: "DC_STATUS",
      title: `Quality Completed - DC ${dc.dcNumber}`,
      body: `Quality inspection completed for DC ${dc.dcNumber}. Manager approval pending.`,
      entityType: "DeliveryChallan",
      entityId: input.dcId,
      targetUrl: `/dcs/${input.dcId}`,
    }
  );

  revalidatePath(`/dcs/${input.dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ---------------- 5A. PRE-OUTWARD MANAGER APPROVAL ----------------

export interface ReviewPreOutwardManagerApprovalInput {
  dcId: string;
  action: "APPROVE" | "REJECT" | "SEND_BACK" | "HOLD";
  approvalRemarks?: string;
}

export async function reviewPreOutwardManagerApproval(input: ReviewPreOutwardManagerApprovalInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_APPROVE);
  if (!permCheck.ok) return permCheck;

  const action = z.enum(["APPROVE", "REJECT", "SEND_BACK", "HOLD"]).safeParse(input.action);
  if (!action.success) {
    return { ok: false, error: "Invalid approval action." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (dc.status !== "PENDING_APPROVAL") {
    return { ok: false, error: `Only PENDING_APPROVAL DCs can undergo Pre-Outward Approval. Current status: ${dc.status}` };
  }

  if (dc.createdBy === user!.id && !user!.roleKeys.includes("ADMIN")) {
    return { ok: false, error: "You cannot approve a Delivery Challan that you created." };
  }

  const remarks = (input.approvalRemarks || "").trim();
  if ((input.action === "SEND_BACK" || input.action === "REJECT") && !remarks) {
    return { ok: false, error: `Reason is mandatory when selecting ${input.action.replace(/_/g, " ")}.` };
  }

  const statusByAction: Record<z.infer<typeof reviewActionSchema>, DcStatus> = {
    APPROVE: "APPROVED",
    REJECT: "REJECTED",
    SEND_BACK: "SENT_BACK",
    HOLD: "HOLD",
  };
  const nextStatus = statusByAction[action.data];

  const now = new Date();

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: input.dcId },
      data: {
        status: nextStatus,
        approvalStatus: input.action,
        approvalRemarks: remarks || null,
        approvedBy: user!.id,
        approvedByName: user!.email || "Manager",
        approvedAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId: input.dcId,
        fromStatus: dc.status,
        toStatus: nextStatus,
        changedBy: user!.id,
        reason: `Manager Pre-Outward Action: ${input.action}.${remarks ? ` Remarks: ${remarks}` : ""}`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: `MANAGER_PRE_OUTWARD_${input.action}`,
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: input.dcId,
    reason: `Manager Pre-Outward review for DC ${dc.dcNumber}: ${input.action}`,
  });

  revalidatePath(`/dcs/${input.dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ---------------- 5B. POST-QUALITY MANAGER PAYMENT APPROVAL ----------------

export interface ReviewManagerApprovalInput {
  dcId: string;
  action: "APPROVE" | "REJECT" | "SEND_BACK" | "HOLD";
  approvalRemarks?: string;
}

export async function reviewManagerApproval(input: ReviewManagerApprovalInput) {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.MANAGER_FINAL_APPROVE);
  if (!permCheck.ok) return permCheck;

  const action = z.enum(["APPROVE", "REJECT", "SEND_BACK", "HOLD"]).safeParse(input.action);
  if (!action.success) {
    return { ok: false, error: "Invalid approval action." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: input.dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  // OMS-linked DC whose Quality came from the OMS MRB: approving waits for SCM's approval in OMS.
  if (action.data === "APPROVE" && waitingForScmApproval(dc)) {
    return { ok: false, error: "Waiting for SCM approval in OMS before this DC can be approved." };
  }

  const statusByAction: Record<z.infer<typeof reviewActionSchema>, DcStatus> = {
    APPROVE: "APPROVED_FOR_PAYMENT",
    REJECT: "REJECTED",
    SEND_BACK: "SENT_BACK",
    HOLD: "HOLD",
  };
  const nextStatus = statusByAction[action.data];

  const now = new Date();

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: input.dcId },
      data: {
        status: nextStatus,
        approvalStatus: input.action,
        approvalRemarks: input.approvalRemarks || null,
        finalApprovedBy: user!.id,
        finalApprovedAt: now,

        // Also set payment status if approved
        paymentStatus: input.action === "APPROVE" ? "APPROVED_FOR_PAYMENT" : dc.paymentStatus,
        paymentApprovedBy: input.action === "APPROVE" ? user!.id : dc.paymentApprovedBy,
        paymentApprovedAt: input.action === "APPROVE" ? now : dc.paymentApprovedAt,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId: input.dcId,
        fromStatus: dc.status,
        toStatus: nextStatus,
        changedBy: user!.id,
        reason: `Manager Payment Action: ${input.action}. Remarks: ${input.approvalRemarks || "None"}`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: `MANAGER_ACTION_${input.action}`,
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: input.dcId,
    reason: `Manager reviewed DC ${dc.dcNumber}: ${input.action}`,
  });

  revalidatePath(`/dcs/${input.dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ---------------- 6. ADMIN CLOSE DC (MANDATORY PAYMENT VALIDATION) ----------------

export async function closeDcByAdmin(dcId: string) {
  return closeDc(dcId);
}
