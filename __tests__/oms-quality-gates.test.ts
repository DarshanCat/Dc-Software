import { describe, it, expect, vi, beforeEach } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { submitPaymentApproval } from "@/server/dcs/actions";
import { reviewManagerApproval, submitQualityInspection } from "@/server/dcs/extended-actions";

/**
 * OMS v2 on the DC side: a DC from an OMS request takes its Quality from the OMS MRB (manual entry refused
 * while waiting and after it filled), and the step after Quality waits for SCM's approval in OMS, but only when
 * the MRB did the Quality. A normal DC behaves exactly as before.
 */

vi.mock("@/lib/db", () => {
  const p: Record<string, unknown> = {
    deliveryChallan: { findUnique: vi.fn(), update: vi.fn() },
    statusHistory: { create: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  p.$transaction = vi.fn((arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(p)));
  return { prisma: p };
});
vi.mock("@/server/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/server/authorize", () => ({
  requirePermission: vi.fn().mockResolvedValue(true),
  hasPermission: vi.fn().mockResolvedValue(true),
  ForbiddenError: class ForbiddenError extends Error {},
  UnauthenticatedError: class UnauthenticatedError extends Error {},
}));
vi.mock("@/server/audit", () => ({ writeAudit: vi.fn().mockResolvedValue({ id: "a" }) }));
vi.mock("@/server/notifications/service", () => ({
  notifyUsersWithPermission: vi.fn().mockResolvedValue(undefined),
  createNotification: vi.fn().mockResolvedValue({ id: "n" }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/services/storage", () => ({ storage: {} }));
vi.mock("@/services/oms-sync.service", () => ({ emitOmsEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const db = prisma as unknown as { deliveryChallan: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> } };
const USER = { id: "u1", email: "q@x.in", roleKeys: ["ADMIN"] };

function dcRow(over: Record<string, unknown> = {}) {
  return {
    id: "dc-1", dcNumber: "DC-1", movementType: "MATERIAL", status: "STORE_VERIFIED", isCommercialService: false,
    storeReceivedQty: 100, actualInwardQty: 100, securityFgQuantity: 100, storeReceivedDate: new Date(),
    goodQty: 100, pricingBasis: "RM", rmQuantity: 100, ratePerQuantity: 10, paymentStatus: null,
    omsIntentId: null, omsMrbApplicable: null, omsScmApprovedAt: null, ...over,
  };
}
const QUALITY = { dcId: "dc-1", goodQty: 100, rejectionQty: 0, scrapQty: 0, qualityDecision: "PASSED" as const };

beforeEach(() => {
  vi.clearAllMocks();
  (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue(USER);
});

describe("manual Quality entry", () => {
  it("a normal DC is inspected exactly as before (by the user, same fields)", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow());
    expect((await submitQualityInspection(QUALITY)).ok).toBe(true);
    const data = db.deliveryChallan.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "QUALITY_COMPLETED", qualityDecision: "PASSED", inspectedBy: "u1" });
    expect(Number(data.goodQty)).toBe(100);
  });

  it("the old reconciliation message is unchanged for a normal DC", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow());
    const r = await submitQualityInspection({ ...QUALITY, goodQty: 90 });
    expect(r).toEqual({ ok: false, error: "Good + Rejection + Scrap (90) must equal the Store Received Qty (100)." });
  });

  it("is refused for an OMS-linked DC while it waits for the MRB, and after the MRB filled it", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "i-1", omsMrbApplicable: null }));
    const waiting = await submitQualityInspection(QUALITY);
    expect(waiting.ok).toBe(false);
    expect((waiting as { error: string }).error).toMatch(/Waiting for the OMS MRB/);

    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "i-1", omsMrbApplicable: true, status: "QUALITY_COMPLETED" }));
    const filled = await submitQualityInspection(QUALITY);
    expect((filled as { error: string }).error).toMatch(/filled in automatically from the OMS MRB/);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });

  it("stays manual for an OMS-linked DC when OMS said no MRB applies", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "i-1", omsMrbApplicable: false }));
    expect((await submitQualityInspection(QUALITY)).ok).toBe(true);
    expect(db.deliveryChallan.update).toHaveBeenCalledTimes(1);
  });
});

describe("the step after Quality waits for SCM approval (only when the MRB did the Quality)", () => {
  const qc = (over: Record<string, unknown> = {}) => dcRow({ status: "QUALITY_COMPLETED", ...over });

  it("payment approval: blocked while waiting, allowed once SCM approved", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(qc({ omsIntentId: "i-1", omsMrbApplicable: true }));
    const blocked = await submitPaymentApproval("dc-1");
    expect(blocked).toEqual({ ok: false, error: "Waiting for SCM approval in OMS before this DC can be approved." });
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();

    db.deliveryChallan.findUnique.mockResolvedValue(qc({ omsIntentId: "i-1", omsMrbApplicable: true, omsScmApprovedAt: new Date() }));
    expect((await submitPaymentApproval("dc-1")).ok).toBe(true);
    expect(db.deliveryChallan.update).toHaveBeenCalledTimes(1);
  });

  it("payment approval: a normal DC and a manual-quality OMS DC are not gated", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(qc());
    expect((await submitPaymentApproval("dc-1")).ok).toBe(true);
    db.deliveryChallan.findUnique.mockResolvedValue(qc({ omsIntentId: "i-1", omsMrbApplicable: false }));
    expect((await submitPaymentApproval("dc-1")).ok).toBe(true);
  });

  it("manager approval: APPROVE is gated, REJECT / SEND_BACK / HOLD are not", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(qc({ omsIntentId: "i-1", omsMrbApplicable: true }));
    const blocked = await reviewManagerApproval({ dcId: "dc-1", action: "APPROVE" });
    expect(blocked).toEqual({ ok: false, error: "Waiting for SCM approval in OMS before this DC can be approved." });
    expect((await reviewManagerApproval({ dcId: "dc-1", action: "SEND_BACK" })).ok).toBe(true);

    db.deliveryChallan.findUnique.mockResolvedValue(qc({ omsIntentId: "i-1", omsMrbApplicable: true, omsScmApprovedAt: new Date() }));
    expect((await reviewManagerApproval({ dcId: "dc-1", action: "APPROVE" })).ok).toBe(true);
  });

  it("manager approval: a normal DC is approved as before", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(qc());
    expect((await reviewManagerApproval({ dcId: "dc-1", action: "APPROVE" })).ok).toBe(true);
  });
});

describe("the DC page's manual Quality button", () => {
  const props = {
    dcId: "dc-1", status: "STORE_VERIFIED", userRole: "ADMIN",
    permissions: { canSubmit: false, canApprove: false, canSecurityDispatch: false, canConfirmVendor: false, canSecurityReturn: false, canStoreVerify: false, canManagerFinalApprove: false, canPaymentApprove: false, canAccountsEntry: false, canClose: false },
    dcData: { movementType: "MATERIAL" },
  };
  it("is shown for a normal DC and hidden when the Quality comes from OMS", async () => {
    const { DcActions } = await import("../src/app/(app)/dcs/[id]/dc-actions");
    expect(renderToStaticMarkup(React.createElement(DcActions, props))).toContain("Quality Inspection Entry");
    expect(renderToStaticMarkup(React.createElement(DcActions, { ...props, hideManualQuality: true }))).not.toContain("Quality Inspection Entry");
  });
});
