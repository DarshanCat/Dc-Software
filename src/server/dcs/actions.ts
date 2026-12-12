"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { requirePermission, hasPermission, ForbiddenError, UnauthenticatedError } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { writeAudit } from "@/server/audit";
import { nextNumber, fiscalYearOf } from "@/services/number-sequence.service";
import { generateQrToken } from "@/services/dispatch.service";
import { decideReceiptOutcome } from "@/lib/receipt-outcome";
import { receiptBatchData } from "@/server/dcs/receipt-batches";
import { Prisma, DcStatus } from "@prisma/client";
import { z } from "zod";
import { notifyUsersWithPermission, createNotification } from "@/server/notifications/service";
import { formatVendorFullAddress } from "@/lib/vendor-address";
import {
  findMatchingJobWorkPricing,
  resolvePricingUomMode,
} from "@/lib/job-work-pricing";
import {
  securityDispatchSchema,
  securityReturnSchema,
  storeVerificationSchema,
  custodianVerificationSchema,
  accountsPaymentEntrySchema,
  transportDetailsSchema,
  firstIssueMessage,
  createDcSchema,
} from "@/lib/validation/dc";
import { storage } from "@/services/storage";
import { emitOmsEvent } from "@/services/oms-sync.service";
import { waitingForScmApproval } from "./quality-core";
import { validateUpload } from "@/lib/validation/document";

// Helper to safely verify permissions without throwing unhandled exceptions into Next.js action boundary
async function checkPermission(
  user: any,
  permission: string
): Promise<{ ok: true } | { ok: false; error: string }> {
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

export async function revalidateSecurityPaths(dcId?: string) {
  try {
    if (dcId) revalidatePath(`/dcs/${dcId}`);
    revalidatePath("/dcs");
    revalidatePath("/security");
    revalidatePath("/security/dashboard");
    revalidatePath("/security/dispatch");
    revalidatePath("/security/dispatched");
    revalidatePath("/security/material-inward");
    revalidatePath("/security/my-entries");
    revalidatePath("/dcs/outward");
    revalidatePath("/dcs/inward");
  } catch {
    // Ignore invalidations during test runner or background executions
  }
}

export type CreateDcInput = z.infer<typeof createDcSchema>;

export type ActionResult =
  | { ok: true; dcId: string; dcNumber: string }
  | { ok: false; error: string; fieldErrors?: Record<string, string> };

// ================= 1. CREATE DC =================

export async function createDc(input: CreateDcInput): Promise<ActionResult> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CREATE);
  if (!permCheck.ok) return permCheck;

  if (user?.roleKeys?.includes("SECURITY") && !user.roleKeys.some((r: string) => ["ADMIN", "STORES", "PRODUCTION", "MANAGEMENT"].includes(r))) {
    return { ok: false, error: "Security role is strictly prohibited from creating Delivery Challans." };
  }

  const parsed = createDcSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      if (issue.path[0]) fieldErrors[String(issue.path[0])] = issue.message;
    }
    return { ok: false, error: "Please fix the highlighted fields.", fieldErrors };
  }
  const data = parsed.data;

  // Created from an OMS vendor request: it must still be pending. A normal DC skips all of this.
  let omsRequest: { id: string; omsIntentId: string } | null = null;
  if (data.omsIntentId) {
    const found = await prisma.omsWoIntent.findUnique({
      where: { omsIntentId: data.omsIntentId },
      select: { id: true, omsIntentId: true, status: true },
    });
    if (!found) return { ok: false, error: "The OMS vendor request was not found." };
    if (found.status !== "PENDING") return { ok: false, error: `This OMS vendor request is already ${found.status.toLowerCase()}.` };
    omsRequest = { id: found.id, omsIntentId: found.omsIntentId };
  }

  let vendor: any = null;
  if (data.vendorId) {
    vendor = await prisma.vendor.findUnique({ where: { id: data.vendorId } });
    if (!vendor) return { ok: false, error: "Selected vendor was not found." };
    if (!vendor.active) return { ok: false, error: "Selected vendor is inactive." };
  }

  if (data.processId) {
    const processRec = await prisma.process.findUnique({ where: { id: data.processId } });
    if (!processRec) return { ok: false, error: "Selected process was not found." };
    if (!processRec.active) return { ok: false, error: "Selected process is inactive." };
  }

  let resolvedProcessId = data.processId || null;
  let resolvedRatePerQuantity = data.ratePerQuantity ?? 0;
  let resolvedPricingUom = data.pricingUom || "NOS";

  if (
    data.movementType === "MATERIAL" &&
    resolvedRatePerQuantity <= 0 &&
    data.vendorId &&
    (prisma as any).jobWorkPricing?.findMany
  ) {
    const activeRules = await (prisma as any).jobWorkPricing.findMany({
      where: { vendorId: data.vendorId, active: true },
      select: { id: true, vendorId: true, processId: true, partNumber: true, uom: true, rate: true },
    });
    const matchedRule = findMatchingJobWorkPricing({
      pricings: activeRules.map((r: any) => ({ ...r, rate: Number(r.rate) })),
      vendorId: data.vendorId,
      processId: resolvedProcessId,
      partNumber: data.partNumber,
    });
    if (matchedRule) {
      resolvedRatePerQuantity = matchedRule.match.rate;
      resolvedPricingUom = resolvePricingUomMode(matchedRule.match.uom);
      if (!resolvedProcessId && matchedRule.suggestedProcessId) {
        resolvedProcessId = matchedRule.suggestedProcessId;
      }
    }
  }

  let expectedAmount = 0;
  const isPerKg = resolvedPricingUom === "KG" || resolvedPricingUom === "KGS";
  let pricingQty = 0;
  if (data.movementType === "MATERIAL" && resolvedRatePerQuantity > 0) {
    if (isPerKg) {
      pricingQty = data.outwardWeight || 0;
      expectedAmount = Number((pricingQty * resolvedRatePerQuantity).toFixed(2));
    } else if (data.pricingBasis) {
      pricingQty = data.pricingBasis === "RM" ? (data.rmQuantity || 0) : (data.returnFgQuantity || 0);
      expectedAmount = Number((pricingQty * resolvedRatePerQuantity).toFixed(2));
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
        movementType: data.movementType,
        isCommercialService: data.isCommercialService,
        department: data.department ? data.department.trim() : null,
        destinationDepartment: data.destinationDepartment || null,
        responsibleCustodian: data.responsibleCustodian || null,
        woNumber: data.woNumber || "N/A",
        partNumber: data.partNumber ? data.partNumber.trim() : null,
        rmQuantity: data.rmQuantity ? new Prisma.Decimal(data.rmQuantity) : null,
        outwardQtyRw: data.rmQuantity ? new Prisma.Decimal(data.rmQuantity) : null,
        returnFgQuantity: data.returnFgQuantity ? new Prisma.Decimal(data.returnFgQuantity) : null,
        returnGatingQty: data.returnGatingQty != null ? new Prisma.Decimal(data.returnGatingQty) : null,
        outwardWeight: data.outwardWeight ? new Prisma.Decimal(data.outwardWeight) : null,
        length: data.length ? new Prisma.Decimal(data.length) : null,
        width: data.width ? new Prisma.Decimal(data.width) : null,
        height: data.height ? new Prisma.Decimal(data.height) : null,
        dimensionUom: "MM",
        heatNumber: data.heatNumber ? data.heatNumber.trim() : null,
        materialGrade: data.materialGrade ? data.materialGrade.trim() : null,
        materialType: (data.materialType || (data.materialCategory as any)) || null,
        materialCategory: data.materialType || data.materialCategory || "PRODUCTION",
        pricingBasis: data.pricingBasis || null,
        ratePerQuantity: resolvedRatePerQuantity > 0 ? new Prisma.Decimal(resolvedRatePerQuantity) : null,
        expectedAmount: expectedAmount > 0 ? new Prisma.Decimal(expectedAmount) : null,
        pricingQuantitySnapshot: pricingQty > 0 ? new Prisma.Decimal(pricingQty) : null,
        pricingSnapshot: expectedAmount > 0 ? new Prisma.Decimal(expectedAmount) : null,
        rmUom: resolvedPricingUom,
        // FG always returns in pieces regardless of how the outward RM is priced/measured (which can be
        // per-KG for a conversion/raw-material DC) - fgUom must never inherit the RM/pricing unit.
        fgUom: "NOS",
        vendorId: data.vendorId || null,
        supplierNameSnapshot: vendor ? vendor.vendorName : null,
        supplierAddressSnapshot: vendor ? (formatVendorFullAddress(vendor) || null) : null,
        supplierGstSnapshot: vendor ? (vendor.gstNumber || null) : null,
        purpose: data.purpose,
        processId: resolvedProcessId,
        expectedReturnDate: data.expectedReturnDate ? new Date(data.expectedReturnDate) : null,
        ewayBillNumber: data.ewayBillNumber || null,
        eSugamNumber: data.eSugamNumber || null,
        remarks: data.remarks || null,
        preparedByName: data.preparedByName.trim(),
        status: data.submitForApproval && data.movementType === "MATERIAL" ? "PENDING_APPROVAL" : "DRAFT",
        createdBy: user!.id,
        qrToken,
        ...(omsRequest ? { omsIntentId: omsRequest.omsIntentId } : {}),
      },
    });

    if (omsRequest) {
      await tx.omsWoIntent.update({ where: { id: omsRequest.id }, data: { status: "FULFILLED", dcId: dc.id } });
    }

    if (data.items && data.items.length > 0) {
      for (const item of data.items) {
        await tx.deliveryChallanItem.create({
          data: {
            dcId: dc.id,
            itemCode: item.itemCode || null,
            itemDescription: item.itemDescription.trim(),
            quantity: new Prisma.Decimal(item.quantity),
            weight: item.weight ? new Prisma.Decimal(item.weight) : null,
            uom: item.uom || "NOS",
            conditionIn: item.conditionIn || null,
            toolInstanceId: item.toolInstanceId || null,
            assetMasterId: item.assetMasterId || null,
          },
        });
      }
    }

    const isSubmitted = data.submitForApproval && data.movementType === "MATERIAL";
    await tx.statusHistory.create({
      data: {
        dcId: dc.id,
        toStatus: isSubmitted ? "PENDING_APPROVAL" : "DRAFT",
        changedBy: user!.id,
        reason: isSubmitted
          ? `DC Created and submitted for Manager Approval (${data.movementType}${data.materialType ? `, ${data.materialType}` : ""})`
          : `DC Created (${data.movementType}${data.materialType ? `, ${data.materialType}` : ""})`,
      },
    });

    return dc;
  });

  await writeAudit(prisma, {
    userId: user!.id,
    action: data.submitForApproval && data.movementType === "MATERIAL" ? "DC_CREATED_AND_SUBMITTED" : "DC_CREATED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: result.id,
    reason: `DC ${result.dcNumber} created${data.submitForApproval && data.movementType === "MATERIAL" ? " & submitted for approval" : ` (${data.movementType})`}`,
  });

  if (data.submitForApproval && data.movementType === "MATERIAL") {
    await notifyUsersWithPermission(
      prisma,
      PERMISSIONS.DC_APPROVE,
      {
        type: "DC_STATUS",
        title: `DC ${result.dcNumber} Pending Approval`,
        body: `DC ${result.dcNumber} was created and submitted for approval by ${user!.email}.`,
        entityType: "DeliveryChallan",
        entityId: result.id,
        targetUrl: `/dcs/${result.id}`,
      },
      user!.id,
    );
    revalidatePath("/dcs/manager-approval");
  }

  if (omsRequest) await emitOmsEvent("wo-intent-fulfilled", result.id);

  revalidatePath("/dcs");
  return { ok: true, dcId: result.id, dcNumber: result.dcNumber };
}

// ================= 2. SUBMIT FOR APPROVAL (DRAFT -> PENDING_APPROVAL) =================

export async function submitForApproval(dcId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CREATE);
  if (!permCheck.ok) return permCheck;

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "DRAFT") return { ok: false, error: `Only DRAFT DCs can be submitted. Current status: ${dc.status}` };

  if (dc.movementType !== "MATERIAL") {
    return { ok: false, error: "Other DCs (Tool / Company Property) do not require Manager approval and can be dispatched directly from DRAFT." };
  }

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: { status: "PENDING_APPROVAL" },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: "DRAFT",
        toStatus: "PENDING_APPROVAL",
        changedBy: user!.id,
        reason: "Submitted for approval",
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "DC_SUBMITTED_FOR_APPROVAL",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `DC ${dc.dcNumber} submitted for approval`,
  });

  await notifyUsersWithPermission(
    prisma,
    PERMISSIONS.DC_APPROVE,
    {
      type: "DC_STATUS",
      title: `DC ${dc.dcNumber} Submitted`,
      body: `Delivery Challan ${dc.dcNumber} is pending approval.`,
      entityType: "DeliveryChallan",
      entityId: dcId,
      targetUrl: `/dcs/${dcId}`,
    },
  );

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ================= 3. REJECT TO DRAFT (PENDING_APPROVAL -> DRAFT) =================

export async function rejectDcToDraft(dcId: string, reason: string): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_APPROVE);
  if (!permCheck.ok) return permCheck;

  const trimmedReason = (reason || "").trim();
  if (!trimmedReason) return { ok: false, error: "Return remarks are mandatory." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "PENDING_APPROVAL") return { ok: false, error: `Only PENDING_APPROVAL DCs can be returned. Current status: ${dc.status}` };

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: { status: "DRAFT" },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: "PENDING_APPROVAL",
        toStatus: "DRAFT",
        changedBy: user!.id,
        reason: `Returned to DRAFT: ${trimmedReason}`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "DC_RETURNED_TO_DRAFT",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Returned to DRAFT: ${trimmedReason}`,
  });

  if (dc.createdBy) {
    await createNotification(prisma, {
      userId: dc.createdBy,
      type: "DC_STATUS",
      title: `DC ${dc.dcNumber} Returned to Draft`,
      body: `Your DC ${dc.dcNumber} was returned for correction: ${trimmedReason}`,
      entityType: "DeliveryChallan",
      entityId: dcId,
      targetUrl: `/dcs/${dcId}`,
    });
  }

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

export async function saveStoreDimensions(
  dcId: string,
  input: { length: number; width: number; height: number },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const isStores = user.roleKeys?.includes("STORES") || (await hasPermission(user.id, PERMISSIONS.STORE_VERIFY));
  if (!isStores) {
    return { ok: false, error: "Only the Stores role is authorized to enter material dimensions." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (dc.status !== "DRAFT" && dc.status !== "PENDING_APPROVAL") {
    return { ok: false, error: "Dimensions are locked once the Delivery Challan is approved." };
  }

  const l = Number(input.length);
  const w = Number(input.width);
  const h = Number(input.height);

  if (isNaN(l) || !isFinite(l) || l <= 0 || isNaN(w) || !isFinite(w) || w <= 0 || isNaN(h) || !isFinite(h) || h <= 0) {
    return { ok: false, error: "Length, Width, and Height must be positive numeric values in MM." };
  }

  await prisma.deliveryChallan.update({
    where: { id: dcId },
    data: {
      length: new Prisma.Decimal(l),
      width: new Prisma.Decimal(w),
      height: new Prisma.Decimal(h),
      dimensionUom: "MM",
    },
  });

  await writeAudit(prisma, {
    userId: user!.id,
    action: "STORES_DIMENSIONS_ENTERED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Stores entered dimensions: ${l} x ${w} x ${h} MM`,
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ================= 4. APPROVE DC (PENDING_APPROVAL -> APPROVED) =================

export async function approveDc(dcId: string, approvedByName: string): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_APPROVE);
  if (!permCheck.ok) return permCheck;

  const trimmed = (approvedByName || "").trim();
  if (!trimmed) return { ok: false, error: "Approved By Name is required." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "PENDING_APPROVAL") return { ok: false, error: `Only PENDING_APPROVAL DCs can be approved. Current status: ${dc.status}` };

  if (dc.movementType === "MATERIAL") {
    if (!dc.length || !dc.width || !dc.height || Number(dc.length) <= 0 || Number(dc.width) <= 0 || Number(dc.height) <= 0) {
      return { ok: false, error: "Stores must enter dimensions (Length, Width, Height in MM) before the Delivery Challan can be approved by Management." };
    }
  }

  if (dc.createdBy === user!.id && !user!.roleKeys.includes("ADMIN")) {
    return { ok: false, error: "You cannot approve a Delivery Challan that you created." };
  }

  const now = new Date();
  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: "APPROVED",
        approvedBy: user!.id,
        approvedByName: trimmed,
        approvedAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: "PENDING_APPROVAL",
        toStatus: "APPROVED",
        changedBy: user!.id,
        reason: `Approved by ${trimmed}`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "DC_APPROVED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Approved by ${trimmed}`,
  });

  await notifyUsersWithPermission(
    prisma,
    PERMISSIONS.SECURITY_DISPATCH,
    {
      type: "DC_STATUS",
      title: `DC ${dc.dcNumber} Approved`,
      body: `DC ${dc.dcNumber} is approved and ready for Security dispatch entry.`,
      entityType: "DeliveryChallan",
      entityId: dcId,
      targetUrl: `/dcs/${dcId}`,
    },
  );

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ================= 5. SECURITY DISPATCH (APPROVED/DRAFT -> DISPATCHED) =================

export async function submitSecurityDispatch(
  dcId: string,
  input: {
    dispatchQuantity: number;
    dispatchDate?: string;
    dispatchTime?: string;
    vehicleNumber?: string;
    transporter?: string;
    remarks?: string;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.SECURITY_DISPATCH);
  if (!permCheck.ok) return permCheck;

  const dispatchError = firstIssueMessage(securityDispatchSchema, input);
  if (dispatchError) return { ok: false, error: dispatchError };

  if (input.dispatchQuantity <= 0) return { ok: false, error: "Dispatch quantity must be greater than zero." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (dc.movementType === "MATERIAL") {
    if (dc.status !== "APPROVED") return { ok: false, error: `Material DC must be in APPROVED status for dispatch. Current: ${dc.status}` };
  } else {
    if (dc.status !== "DRAFT" && dc.status !== "APPROVED") return { ok: false, error: `Other DC must be in DRAFT or APPROVED status for dispatch. Current: ${dc.status}` };
  }

  const now = new Date();
  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: "DISPATCHED",
        securityDispatchQuantity: new Prisma.Decimal(input.dispatchQuantity),
        securityDispatchDate: input.dispatchDate ? new Date(input.dispatchDate) : now,
        securityDispatchTime: input.dispatchTime || now.toLocaleTimeString(),
        securityDispatchVehicleNumber: input.vehicleNumber || null,
        securityDispatchTransporter: input.transporter || null,
        securityDispatchRemarks: input.remarks || null,
        securityDispatchedBy: user!.id,
        securityDispatchedAt: now,
        dispatchedBy: user!.id,
        dispatchedAt: now,
        vehicleNumber: input.vehicleNumber || dc.vehicleNumber,
        transporter: input.transporter || dc.transporter,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: "DISPATCHED",
        changedBy: user!.id,
        reason: `Security Dispatch recorded (${input.dispatchQuantity})`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "SECURITY_DISPATCH_SUBMITTED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Dispatched quantity ${input.dispatchQuantity}`,
  });

  if (dc.omsIntentId) await emitOmsEvent("vendor-trips", dcId);

  await revalidateSecurityPaths(dcId);
  return { ok: true };
}

// ================= 6. CONFIRM VENDOR RECEIPT (DISPATCHED -> AT_VENDOR) =================

export async function confirmDcAtVendor(dcId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_DISPATCH);
  if (!permCheck.ok) return permCheck;

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "DISPATCHED") return { ok: false, error: `DC must be in DISPATCHED status. Current: ${dc.status}` };

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: { status: "AT_VENDOR" },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: "DISPATCHED",
        toStatus: "AT_VENDOR",
        changedBy: user!.id,
        reason: "Vendor receipt confirmed",
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "VENDOR_RECEIPT_CONFIRMED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: "Vendor receipt confirmed",
  });

  await revalidateSecurityPaths(dcId);
  return { ok: true };
}

// ================= 7. SECURITY RETURN ENTRY (AT_VENDOR/DISPATCHED -> SECURITY_RETURNED) =================

export async function submitSecurityReturn(
  dcId: string,
  input: {
    actualInwardQty: number;
    inwardDate?: string;
    inwardDocumentNo?: string;
    invoiceNumber?: string;
    vehicleNumber?: string;
    transporter?: string;
    remarks?: string;
    /** More material is still to come from the vendor: record this as a partial batch even if the expected quantity is unknown. */
    moreToCome?: boolean;
    /** Nothing more is coming: close the gate return as it is, even if short. */
    finalReceipt?: boolean;
    storeGatingWeight?: any;
    storeBoringWeight?: any;
    goodQty?: any;
    rejectionQty?: any;
    scrapQty?: any;
    qualityDecision?: any;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.SECURITY_RETURN);
  if (!permCheck.ok) return permCheck;

  if (
    input.storeGatingWeight !== undefined ||
    input.storeBoringWeight !== undefined ||
    input.goodQty !== undefined ||
    input.rejectionQty !== undefined ||
    input.scrapQty !== undefined ||
    input.qualityDecision !== undefined
  ) {
    return { ok: false, error: "Security action cannot accept weights or Quality classification fields." };
  }

  const returnError = firstIssueMessage(securityReturnSchema, input);
  if (returnError) return { ok: false, error: returnError };

  if (input.actualInwardQty <= 0) {
    return { ok: false, error: "Actual Inward Quantity must be greater than zero." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (!["DISPATCHED", "AT_VENDOR", "SECURITY_PARTIALLY_RETURNED"].includes(dc.status)) {
    return {
      ok: false,
      error: `DC must be DISPATCHED, AT_VENDOR, or SECURITY_PARTIALLY_RETURNED for Security Return. Current: ${dc.status}`,
    };
  }

  // Expected total pieces coming back through the gate for this DC (the work order's FG return quantity).
  const expectedQty = Number(dc.returnFgQuantity ?? dc.securityDispatchQuantity ?? 0);
  const alreadyInward = Number(dc.actualInwardQty ?? 0);
  const cumulativeQty = alreadyInward + input.actualInwardQty;

  // Vendors may legitimately return more pieces than expected (e.g. extra good pieces included) - accept the
  // actual gate count as-is rather than blocking the entry; the DC closes out at whatever was really received.

  const isFirstBatch = dc.status === "DISPATCHED" || dc.status === "AT_VENDOR";
  const outcome = decideReceiptOutcome({ expected: expectedQty, cumulative: cumulativeQty, moreToCome: input.moreToCome, finalReceipt: input.finalReceipt });
  const isFullyReturned = !outcome.isPartial;
  const newStatus: DcStatus = isFullyReturned ? "SECURITY_RETURNED" : "SECURITY_PARTIALLY_RETURNED";
  const remainingAfter = outcome.remaining;
  const batchCount = await prisma.dcReceiptBatch.count({ where: { dcId, stage: "SECURITY" } });

  const now = new Date();
  const inwardDate = input.inwardDate ? new Date(input.inwardDate) : now;

  const reason = isFullyReturned
    ? alreadyInward > 0
      ? `Security Inward completed (Batch: ${input.actualInwardQty}, Total Inward: ${cumulativeQty})`
      : `Security Inward recorded (Actual Inward: ${input.actualInwardQty})`
    : `Partial Security Inward recorded (Batch: ${input.actualInwardQty}, Total Inward So Far: ${cumulativeQty}${expectedQty > 0 ? ` of expected ${expectedQty}, Remaining at vendor: ${remainingAfter}` : ", more material still to come"})`;

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: newStatus,
        actualInwardQty: new Prisma.Decimal(cumulativeQty),
        securityFgQuantity: new Prisma.Decimal(cumulativeQty),
        inwardDate,
        inwardDocumentNo: input.inwardDocumentNo || null,
        invoiceNumber: input.invoiceNumber || dc.invoiceNumber,
        securityReturnDate: inwardDate,
        securityReturnTime: now.toLocaleTimeString(),
        securityVehicleNumber: input.vehicleNumber || null,
        securityTransporter: input.transporter || null,
        securityReturnRemarks: input.remarks || null,
        securityEnteredBy: user!.id,
        securityEnteredAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: newStatus,
        changedBy: user!.id,
        reason,
      },
    }),
    prisma.dcReceiptBatch.create({
      data: receiptBatchData({
        dcId, stage: "SECURITY", existingCount: batchCount, quantity: input.actualInwardQty, cumulativeQty, expectedQty,
        isPartial: !isFullyReturned, statusAfter: newStatus, receivedDate: inwardDate,
        vehicleNumber: input.vehicleNumber, transporter: input.transporter, documentNo: input.inwardDocumentNo,
        invoiceNumber: input.invoiceNumber || dc.invoiceNumber, remarks: input.remarks, recordedBy: user!.id,
      }),
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "SECURITY_INWARD_RECORDED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason,
  });

  // OMS's security-return step only records a one-time AT_VENDOR -> SECURITY_IN transition (informational,
  // no stock movement) - only send it on the first batch, not on every partial top-up.
  if (dc.omsIntentId && isFirstBatch) await emitOmsEvent("security-return", dcId);

  await revalidateSecurityPaths(dcId);
  return { ok: true };
}

export async function uploadInwardInvoice(
  dcId: string,
  formData: FormData
): Promise<{ ok: boolean; documentId?: string; fileName?: string; error?: string }> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };

  const roleKeys = user.roleKeys || [];
  const isAllowed = roleKeys.some((r) =>
    ["SECURITY", "STORES", "ACCOUNTS", "ADMIN", "MANAGEMENT"].includes(r)
  );
  if (!isAllowed) {
    return { ok: false, error: "Permission denied to attach vendor invoice." };
  }

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: "No valid file selected." };
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const validated = validateUpload(buffer, file.name);
  if (!validated.ok) return { ok: false, error: validated.error };

  const invoiceNumber = (formData.get("invoiceNumber") as string) || "";
  const prefix = invoiceNumber ? `Invoice_${invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, "_")}_` : "Vendor_Invoice_";
  const cleanName = prefix + validated.sanitizedName;

  const storageKey = await storage.save(buffer, cleanName);

  const doc = await prisma.document.create({
    data: {
      entityType: "DeliveryChallan",
      entityId: dcId,
      fileName: cleanName,
      fileType: validated.type,
      fileSize: buffer.length,
      storageKey,
      uploadedBy: user.id,
    },
  });

  if (invoiceNumber) {
    await prisma.deliveryChallan.update({
      where: { id: dcId },
      data: { invoiceNumber },
    });
  }

  await writeAudit(prisma, {
    userId: user.id,
    action: "VENDOR_INVOICE_ATTACHED",
    module: "Documents",
    entityType: "DeliveryChallan",
    entityId: dcId,
    newValue: { documentId: doc.id, fileName: cleanName, fileSize: buffer.length, invoiceNumber },
    reason: `Vendor invoice attached for DC (Invoice No: ${invoiceNumber || "N/A"})`,
  });

  await revalidateSecurityPaths(dcId);
  revalidatePath("/accounts/dashboard");
  return { ok: true, documentId: doc.id, fileName: cleanName };
}

// ================= 8. STORE VERIFICATION (SECURITY_RETURNED -> STORE_VERIFIED) =================

export async function submitStoreVerification(
  dcId: string,
  input: {
    storeReceivedQty: number;
    storeReceivedDate?: string;
    storeGatingWeight?: number;
    storeBoringWeight?: number;
    storeRemarks?: string;
    finalReceipt?: boolean;
    /** More material is still to come: record this as a partial batch even if the expected quantity is unknown to Stores. */
    moreToCome?: boolean;
    goodQty?: any;
    rejectionQty?: any;
    scrapQty?: any;
    qualityDecision?: any;
  },
): Promise<{ ok: boolean; error?: string; status?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.STORE_VERIFY);
  if (!permCheck.ok) return permCheck;

  if (
    input.goodQty !== undefined ||
    input.rejectionQty !== undefined ||
    input.scrapQty !== undefined ||
    input.qualityDecision !== undefined
  ) {
    return { ok: false, error: "Store action cannot accept Quality classification fields." };
  }

  const storeError = firstIssueMessage(storeVerificationSchema, input);
  if (storeError) return { ok: false, error: storeError };

  if (input.storeReceivedQty <= 0) {
    return { ok: false, error: "Store Received Quantity must be greater than zero." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "SECURITY_RETURNED" && dc.status !== "PARTIALLY_RECEIVED") {
    return { ok: false, error: `DC must be in SECURITY_RETURNED or PARTIALLY_RECEIVED status for Store Verification. Current: ${dc.status}` };
  }
  if (dc.movementType && dc.movementType !== "MATERIAL") {
    return { ok: false, error: "Store verification is strictly for Material DCs. Use Custodian Verification for Other DCs." };
  }

  const expectedQty = Number(dc.actualInwardQty ?? dc.securityFgQuantity ?? 0);
  const alreadyReceived = Number(dc.storeReceivedQty ?? 0);
  const cumulativeQty = alreadyReceived + input.storeReceivedQty;

  // Vendors may legitimately return more pieces than expected (e.g. extra good pieces included) - accept the
  // actual count as-is rather than blocking the entry; the DC closes out at whatever was really received.

  const outcome = decideReceiptOutcome({ expected: expectedQty, cumulative: cumulativeQty, moreToCome: input.moreToCome, finalReceipt: input.finalReceipt });
  const isFullyReceived = outcome.reason === "complete" || outcome.reason === "unknown-expected";
  const newStatus: DcStatus = outcome.isPartial ? "PARTIALLY_RECEIVED" : "STORE_VERIFIED";
  const remainingAfter = outcome.remaining;
  const batchCount = await prisma.dcReceiptBatch.count({ where: { dcId, stage: "STORE" } });

  const now = new Date();
  const storeDate = input.storeReceivedDate ? new Date(input.storeReceivedDate) : now;

  const reason =
    newStatus === "STORE_VERIFIED"
      ? isFullyReceived
        ? `Store Verification completed (Received Qty: ${input.storeReceivedQty}, Total Received: ${cumulativeQty})`
        : `Store Verification accepted as final despite shortfall (Received Qty: ${input.storeReceivedQty}, Total Received: ${cumulativeQty} of expected ${expectedQty})`
      : `Partial Store Receipt recorded (Received Qty: ${input.storeReceivedQty}, Total Received So Far: ${cumulativeQty}${expectedQty > 0 ? ` of expected ${expectedQty}, Remaining: ${remainingAfter}` : ", more material still to come"})`;

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: newStatus,
        storeReceivedQty: new Prisma.Decimal(cumulativeQty),
        storeVerifiedFgQuantity: new Prisma.Decimal(cumulativeQty),
        storeReceivedDate: storeDate,
        storeGatingWeight: input.storeGatingWeight ? new Prisma.Decimal(input.storeGatingWeight) : null,
        storeBoringWeight: input.storeBoringWeight ? new Prisma.Decimal(input.storeBoringWeight) : null,
        storeRemarks: input.storeRemarks || null,
        storeVerifiedBy: user!.id,
        storeVerifiedAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: newStatus,
        changedBy: user!.id,
        reason,
      },
    }),
    prisma.dcReceiptBatch.create({
      data: receiptBatchData({
        dcId, stage: "STORE", existingCount: batchCount, quantity: input.storeReceivedQty, cumulativeQty, expectedQty,
        isPartial: outcome.isPartial, statusAfter: newStatus, receivedDate: storeDate, remarks: input.storeRemarks, recordedBy: user!.id,
      }),
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "STORE_RECEIPT_CONFIRMED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Store confirmed quantity ${input.storeReceivedQty} (total received ${cumulativeQty})`,
  });

  // OMS's returns endpoint allows one event per verification (partial or final); report THIS batch's own
  // count, not the cumulative total, so OMS can track remaining-at-vendor itself as each batch lands.
  if (dc.omsIntentId) await emitOmsEvent("returns", dcId, { good_qty: input.storeReceivedQty });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true, status: newStatus };
}

/**
 * Reopens a DC that was marked Store Verified (closed) too early - e.g. more material arrives from the
 * vendor after Stores already signed off the receipt as complete. Moves it back to Partially Received so
 * submitStoreVerification accepts another batch; the quantity already recorded is untouched, the next
 * batch just adds on top of it. Admin/Accounts only (same gate as closing a DC) since this reverses a
 * completed step.
 */
export async function reopenStoreVerificationByAdmin(
  dcId: string,
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CLOSE);
  if (!permCheck.ok) return permCheck;

  if (!reason || !reason.trim()) return { ok: false, error: "A reason is required to reopen this DC." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "STORE_VERIFIED") {
    return { ok: false, error: `Only a DC currently in Store Verified status can be reopened this way. Current: ${dc.status}` };
  }

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: { status: "PARTIALLY_RECEIVED" },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: "PARTIALLY_RECEIVED",
        changedBy: user!.id,
        reason: `Reopened for additional Store Verification: ${reason.trim()}`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "STORE_VERIFICATION_REOPENED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: reason.trim(),
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ================= 8B. CUSTODIAN VERIFICATION (OTHER DCS: SECURITY_RETURNED -> CUSTODIAN_VERIFIED / APPROVED_FOR_PAYMENT) =================

export async function submitCustodianVerification(
  dcId: string,
  input: {
    items?: Array<{
      id: string;
      returnedQuantity: number;
      conditionIn?: string;
    }>;
    remarks?: string;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.STORE_VERIFY);
  if (!permCheck.ok) return permCheck;

  const custodianError = firstIssueMessage(custodianVerificationSchema, input);
  if (custodianError) return { ok: false, error: custodianError };

  const dc = await prisma.deliveryChallan.findUnique({
    where: { id: dcId },
    include: { items: true },
  });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "SECURITY_RETURNED") {
    return { ok: false, error: `DC must be in SECURITY_RETURNED status for Custodian Verification. Current: ${dc.status}` };
  }
  if (dc.movementType === "MATERIAL") {
    return { ok: false, error: "Material DCs must be verified by Store. Use Store Verification." };
  }

  const now = new Date();
  const nextStatus = dc.isCommercialService ? "APPROVED_FOR_PAYMENT" : "CUSTODIAN_VERIFIED";

  await prisma.$transaction(async (tx) => {
    if (input.items && input.items.length > 0) {
      for (const item of input.items) {
        await tx.deliveryChallanItem.update({
          where: { id: item.id },
          data: {
            returnedQuantity: new Prisma.Decimal(item.returnedQuantity),
            conditionIn: item.conditionIn || null,
          },
        });
      }
    }

    await tx.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: nextStatus,
        storeRemarks: input.remarks || dc.storeRemarks,
      },
    });

    await tx.statusHistory.create({
      data: {
        dcId,
        fromStatus: "SECURITY_RETURNED",
        toStatus: nextStatus,
        changedBy: user!.id,
        reason: `Custodian Verification completed by ${user!.email}`,
      },
    });
  });

  await writeAudit(prisma, {
    userId: user!.id,
    action: "CUSTODIAN_VERIFICATION_SUBMITTED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Custodian verification recorded for ${dc.dcNumber}`,
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

// ================= 9. MANAGER PAYMENT APPROVAL (QUALITY_COMPLETED -> APPROVED_FOR_PAYMENT) =================

export async function submitPaymentApproval(
  dcId: string,
  input?: {
    goodQty?: any;
    rejectionQty?: any;
    scrapQty?: any;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.PAYMENT_APPROVE);
  if (!permCheck.ok) return permCheck;

  if (
    input?.goodQty !== undefined ||
    input?.rejectionQty !== undefined ||
    input?.scrapQty !== undefined
  ) {
    return { ok: false, error: "Manager action cannot modify Quality classification quantities." };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  if (dc.status !== "QUALITY_COMPLETED" && dc.status !== "FINAL_APPROVED" && !(dc.isCommercialService && dc.status === "CUSTODIAN_VERIFIED")) {
    return { ok: false, error: `DC must be in QUALITY_COMPLETED status for Payment Approval. Current: ${dc.status}` };
  }

  // OMS-linked DC whose Quality came from the OMS MRB: approving waits for SCM's approval in OMS.
  if (waitingForScmApproval(dc)) {
    return { ok: false, error: "Waiting for SCM approval in OMS before this DC can be approved." };
  }

  const rate = Number(dc.ratePerQuantity ?? 0);
  let finalPayable = 0;

  if (dc.pricingBasis === "RM" || dc.pricingBasis === "RW") {
    // RM (createDc flow) and RW (createOutwardDc flow) both mean "price by the
    // raw/outward material quantity dispatched", not by Quality's inspected
    // Good Qty - the two creation paths just use different PricingBasis labels
    // for the same concept (see prisma/schema.prisma PricingBasis: RM/FG/RW).
    const rmQty = Number(dc.rmQuantity ?? dc.outwardQtyRw ?? 0);
    finalPayable = Number((rmQty * rate).toFixed(2));
  } else {
    if (dc.goodQty === null || dc.goodQty === undefined) {
      return { ok: false, error: "Quality inspection (Good Qty) is required before payment approval." };
    }
    const good = Number(dc.goodQty);
    finalPayable = Number((good * rate).toFixed(2));
  }

  const now = new Date();
  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: "APPROVED_FOR_PAYMENT",
        approvedForPaymentBy: user!.id,
        approvedForPaymentAt: now,
        finalPayableAmount: new Prisma.Decimal(finalPayable),
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: "APPROVED_FOR_PAYMENT",
        changedBy: user!.id,
        reason: `Approved for payment (Final Payable: ₹${finalPayable})`,
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "MANAGER_PAYMENT_APPROVED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Approved for payment (Final Payable: ₹${finalPayable})`,
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

export async function submitManagerFinalApproval(
  dcId: string,
  _input: any,
): Promise<{ ok: boolean; error?: string }> {
  return submitPaymentApproval(dcId);
}

// ================= 10. ACCOUNTS PAYMENT ENTRY (REMAINS APPROVED_FOR_PAYMENT) =================

export async function submitAccountsPaymentEntry(
  dcId: string,
  input: {
    invoiceNumber: string;
    invoiceDate: string;
    invoiceAmount: number;
    paymentReferenceNumber: string;
    paymentDate: string;
    paymentRemarks?: string;
  },
): Promise<{ ok: boolean; error?: string; closeEligibility?: { eligible: boolean; missingFields: string[] } }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.ACCOUNTS_PAYMENT_ENTRY);
  if (!permCheck.ok) return permCheck;

  const paymentShapeError = firstIssueMessage(accountsPaymentEntrySchema, input);
  if (paymentShapeError) return { ok: false, error: paymentShapeError };

  const missing: string[] = [];
  const invNum = (input.invoiceNumber || "").trim();
  if (!invNum) missing.push("Invoice Number");
  if (!input.invoiceDate) missing.push("Invoice Date");
  if (!input.invoiceAmount || input.invoiceAmount <= 0) missing.push("Invoice Amount (> 0)");
  const payRef = (input.paymentReferenceNumber || "").trim();
  if (!payRef) missing.push("Payment Reference Number");
  if (!input.paymentDate) missing.push("Payment Date");

  if (missing.length > 0) {
    return { ok: false, error: `Cannot save payment details. Please complete: ${missing.join(", ")}.` };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  if (dc.status !== "APPROVED_FOR_PAYMENT") {
    return { ok: false, error: `DC must be in APPROVED_FOR_PAYMENT status for Accounts Entry. Current: ${dc.status}` };
  }

  await prisma.deliveryChallan.update({
    where: { id: dcId },
    data: {
      invoiceNumber: invNum,
      invoiceDate: new Date(input.invoiceDate),
      invoiceAmount: new Prisma.Decimal(input.invoiceAmount),
      paymentReferenceNumber: payRef,
      paymentDate: new Date(input.paymentDate),
      paymentRemarks: input.paymentRemarks || null,
    },
  });

  const closeEligibility = await canCloseDc(dcId, user!.id);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "PAYMENT_ENTRY_COMPLETED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `Recorded Invoice ${invNum} (Amt: ₹${input.invoiceAmount}, Ref: ${payRef})`,
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true, closeEligibility };
}

// ================= 11. SINGLE AUTHORITATIVE CAN_CLOSE_DC VALIDATION =================

export async function canCloseDc(
  dcId: string,
  userId?: string,
): Promise<{ eligible: boolean; missingFields: string[] }> {
  const dc = await prisma.deliveryChallan.findUnique({
    where: { id: dcId },
    include: { items: true },
  });
  if (!dc) return { eligible: false, missingFields: ["DC not found"] };

  const missing: string[] = [];

  if (userId) {
    const userCanClose = await hasPermission(userId, PERMISSIONS.DC_CLOSE);
    if (!userCanClose) missing.push("Missing DC_CLOSE permission");
  }

  const isMaterialOrCommercial = !dc.movementType || dc.movementType === "MATERIAL" || dc.isCommercialService;

  if (isMaterialOrCommercial) {
    if (dc.status !== "APPROVED_FOR_PAYMENT") missing.push("Status must be APPROVED_FOR_PAYMENT");
    if (!dc.invoiceNumber || !dc.invoiceNumber.trim()) missing.push("Missing invoice number");
    if (!dc.invoiceDate) missing.push("Missing invoice date");
    if (!dc.invoiceAmount || Number(dc.invoiceAmount) <= 0) missing.push("Invoice amount must be greater than zero");
    if (!dc.paymentReferenceNumber || !dc.paymentReferenceNumber.trim()) missing.push("Missing payment reference number");
    if (!dc.paymentDate) missing.push("Missing payment date");
  } else {
    // Non-commercial Other DC (Tool / Company Property)
    if (dc.status !== "CUSTODIAN_VERIFIED" && dc.status !== "CLOSED") {
      missing.push("Status must be CUSTODIAN_VERIFIED for non-commercial DC closure");
    }
    if (!dc.actualInwardQty && !dc.securityReturnDate) {
      missing.push("Security inward return record is missing");
    }
  }

  return { eligible: missing.length === 0, missingFields: missing };
}

// ================= 12. CLOSE DC =================

export async function closeDc(dcId: string): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CLOSE);
  if (!permCheck.ok) return permCheck;

  const check = await canCloseDc(dcId, user!.id);
  if (!check.eligible) {
    return {
      ok: false,
      error: `DC cannot be closed. Missing requirements: ${check.missingFields.join(", ")}.`,
    };
  }

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };
  const now = new Date();

  await prisma.$transaction([
    prisma.deliveryChallan.update({
      where: { id: dcId },
      data: {
        status: "CLOSED",
        closedBy: user!.id,
        closedAt: now,
      },
    }),
    prisma.statusHistory.create({
      data: {
        dcId,
        fromStatus: dc.status,
        toStatus: "CLOSED",
        changedBy: user!.id,
        reason: dc.movementType === "MATERIAL" || dc.isCommercialService
          ? "DC Closed after mandatory payment verification"
          : "DC Closed after custodian return verification",
      },
    }),
  ]);

  await writeAudit(prisma, {
    userId: user!.id,
    action: "DC_CLOSED",
    module: "DeliveryChallan",
    entityType: "DeliveryChallan",
    entityId: dcId,
    reason: `DC ${dc.dcNumber} closed (${dc.movementType})`,
  });

  revalidatePath(`/dcs/${dcId}`);
  revalidatePath("/dcs");
  return { ok: true };
}

export async function updateDcTransportDetails(
  dcId: string,
  input: {
    vehicleNumber?: string;
    transporter?: string;
    ewayBillNumber?: string;
    eSugamNumber?: string;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await getSessionUser();
  const permCheck = await checkPermission(user, PERMISSIONS.DC_CREATE);
  if (!permCheck.ok) return permCheck;

  const transportError = firstIssueMessage(transportDetailsSchema, input);
  if (transportError) return { ok: false, error: transportError };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId } });
  if (!dc) return { ok: false, error: "DC not found." };

  await prisma.deliveryChallan.update({
    where: { id: dcId },
    data: {
      vehicleNumber: input.vehicleNumber !== undefined ? input.vehicleNumber : dc.vehicleNumber,
      transporter: input.transporter !== undefined ? input.transporter : dc.transporter,
      ewayBillNumber: input.ewayBillNumber !== undefined ? input.ewayBillNumber : dc.ewayBillNumber,
      eSugamNumber: input.eSugamNumber !== undefined ? input.eSugamNumber : dc.eSugamNumber,
    },
  });

  revalidatePath(`/dcs/${dcId}`);
  return { ok: true };
}