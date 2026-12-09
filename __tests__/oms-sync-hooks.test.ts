import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { emitOmsEvent } from "@/services/oms-sync.service";
import {
  createDc,
  submitSecurityDispatch,
  submitSecurityReturn,
  submitStoreVerification,
} from "@/server/dcs/actions";
import { confirmStoreReceipt, recordInwardReceipt } from "@/server/dcs/extended-actions";

/**
 * The DC actions call emitOmsEvent once, AFTER their own success path, and only for a DC that came from an
 * OMS vendor request (DeliveryChallan.omsIntentId). A normal DC must behave exactly as before.
 */

vi.mock("@/lib/db", () => {
  const p: Record<string, unknown> = {
    deliveryChallan: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
    deliveryChallanItem: { create: vi.fn() },
    dcReceiptBatch: { count: vi.fn().mockResolvedValue(0), create: vi.fn().mockResolvedValue({}) },
    statusHistory: { create: vi.fn() },
    omsWoIntent: { findUnique: vi.fn(), update: vi.fn() },
    vendor: { findUnique: vi.fn() },
    process: { findUnique: vi.fn() },
    itemMaster: { findFirst: vi.fn() },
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
vi.mock("@/services/number-sequence.service", () => ({
  nextNumber: vi.fn().mockResolvedValue("DC/26-27/0099"),
  fiscalYearOf: vi.fn().mockReturnValue("26-27"),
}));
vi.mock("@/services/dispatch.service", () => ({ generateQrToken: vi.fn().mockReturnValue("qr-token") }));
vi.mock("@/services/oms-sync.service", () => ({ emitOmsEvent: vi.fn().mockResolvedValue(undefined) }));

const db = prisma as unknown as {
  deliveryChallan: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
  omsWoIntent: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  vendor: { findUnique: ReturnType<typeof vi.fn> };
};
const emit = emitOmsEvent as unknown as ReturnType<typeof vi.fn>;

const USER = { id: "u1", email: "u@x.in", roleKeys: ["ADMIN"] };

beforeEach(() => {
  vi.clearAllMocks();
  (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue(USER);
});

function dcRow(over: Record<string, unknown> = {}) {
  return { id: "dc-1", dcNumber: "DC/26-27/0001", movementType: "MATERIAL", status: "APPROVED", invoiceNumber: null, vehicleNumber: null, transporter: null, actualInwardQty: 200, securityFgQuantity: 200, omsIntentId: null, ...over };
}

describe("security dispatch -> vendor-trips", () => {
  it("fires for a DC from an OMS request", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1" }));
    expect(await submitSecurityDispatch("dc-1", { dispatchQuantity: 120 })).toEqual({ ok: true });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("vendor-trips", "dc-1");
  });
  it("never fires for a normal DC", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow());
    expect(await submitSecurityDispatch("dc-1", { dispatchQuantity: 120 })).toEqual({ ok: true });
    expect(emit).not.toHaveBeenCalled();
  });
  it("does not fire when the dispatch itself is refused", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "DRAFT" }));
    expect((await submitSecurityDispatch("dc-1", { dispatchQuantity: 120 })).ok).toBe(false);
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("security return -> security-return (both entry points)", () => {
  it("submitSecurityReturn", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "AT_VENDOR" }));
    expect(await submitSecurityReturn("dc-1", { actualInwardQty: 118 })).toEqual({ ok: true });
    expect(emit).toHaveBeenCalledWith("security-return", "dc-1");
  });
  it("recordInwardReceipt", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "AT_VENDOR" }));
    expect((await recordInwardReceipt({ dcId: "dc-1", actualInwardQty: 118 })).ok).toBe(true);
    expect(emit).toHaveBeenCalledWith("security-return", "dc-1");
  });
  it("neither fires for a normal DC", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ status: "AT_VENDOR" }));
    await submitSecurityReturn("dc-1", { actualInwardQty: 118 });
    await recordInwardReceipt({ dcId: "dc-1", actualInwardQty: 118 });
    expect(emit).not.toHaveBeenCalled();
  });
});

describe("store verification -> returns (both entry points)", () => {
  it("submitStoreVerification", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "SECURITY_RETURNED" }));
    expect(await submitStoreVerification("dc-1", { storeReceivedQty: 200 })).toEqual({ ok: true, status: "STORE_VERIFIED" });
    expect(emit).toHaveBeenCalledWith("returns", "dc-1", { good_qty: 200 });
  });
  it("confirmStoreReceipt", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "SECURITY_RETURNED" }));
    expect((await confirmStoreReceipt({ dcId: "dc-1", storeReceivedQty: 200 })).ok).toBe(true);
    expect(emit).toHaveBeenCalledWith("returns", "dc-1", { good_qty: 200 });
  });
  it("neither fires for a normal DC", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ status: "SECURITY_RETURNED" }));
    await submitStoreVerification("dc-1", { storeReceivedQty: 200 });
    await confirmStoreReceipt({ dcId: "dc-1", storeReceivedQty: 200 });
    expect(emit).not.toHaveBeenCalled();
  });
  it("reports a partial receipt to OMS as its own batch (OMS tracks what is still at the vendor)", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "SECURITY_RETURNED" }));
    const res = await submitStoreVerification("dc-1", { storeReceivedQty: 118 });
    expect(res).toEqual({ ok: true, status: "PARTIALLY_RECEIVED" });
    expect(emit).toHaveBeenCalledWith("returns", "dc-1", { good_qty: 118 });
  });
  it("confirmStoreReceipt reports a partial batch to OMS with its own count", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "SECURITY_RETURNED" }));
    const res = await confirmStoreReceipt({ dcId: "dc-1", storeReceivedQty: 118 });
    expect(res.ok).toBe(true);
    expect(emit).toHaveBeenCalledWith("returns", "dc-1", { good_qty: 118 });
  });
  it("an explicit 'more to come' batch with no expected quantity is partial and still reported to OMS", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ omsIntentId: "intent-1", status: "SECURITY_RETURNED", actualInwardQty: null, securityFgQuantity: null }));
    const res = await submitStoreVerification("dc-1", { storeReceivedQty: 30, moreToCome: true });
    expect(res).toEqual({ ok: true, status: "PARTIALLY_RECEIVED" });
    expect(emit).toHaveBeenCalledWith("returns", "dc-1", { good_qty: 30 });
  });
});

describe("create DC -> wo-intent-fulfilled", () => {
  const input = {
    movementType: "MATERIAL" as const, vendorId: "v1", woNumber: "WO-1", partNumber: "P-1", rmQuantity: 120, returnFgQuantity: 120,
    heatNumber: "H-1", materialGrade: "SG 500-7", materialType: "PRODUCTION" as const, outwardWeight: 50, length: 100, width: 50, height: 20, pricingBasis: "RM" as const,
    ratePerQuantity: 10, preparedByName: "Stores", purpose: "JOB_WORK" as const, submitForApproval: false, isCommercialService: true, dimensionUom: "MM",
  };
  beforeEach(() => {
    db.vendor.findUnique.mockResolvedValue({ id: "v1", active: true, vendorName: "Acme HT", gstNumber: null });
    db.deliveryChallan.create.mockResolvedValue({ id: "dc-new", dcNumber: "DC/26-27/0099" });
  });

  it("links the DC to a pending request, marks it fulfilled and reports it to OMS", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", omsIntentId: "intent-1", status: "PENDING" });
    const res = await createDc({ ...input, omsIntentId: "intent-1" });
    expect(res).toEqual({ ok: true, dcId: "dc-new", dcNumber: "DC/26-27/0099" });
    expect(db.deliveryChallan.create.mock.calls[0][0].data.omsIntentId).toBe("intent-1");
    expect(db.omsWoIntent.update).toHaveBeenCalledWith({ where: { id: "row-1" }, data: { status: "FULFILLED", dcId: "dc-new" } });
    expect(emit).toHaveBeenCalledWith("wo-intent-fulfilled", "dc-new");
  });

  it("refuses a request that is missing or no longer pending, and creates nothing", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue(null);
    expect((await createDc({ ...input, omsIntentId: "nope" })).ok).toBe(false);
    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", omsIntentId: "intent-1", status: "FULFILLED" });
    const again = await createDc({ ...input, omsIntentId: "intent-1" });
    expect(again.ok).toBe(false);
    expect(db.deliveryChallan.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it("a normal DC is created exactly as before: no OMS lookup, no link, no event", async () => {
    const res = await createDc(input);
    expect(res.ok).toBe(true);
    expect(db.omsWoIntent.findUnique).not.toHaveBeenCalled();
    expect(db.omsWoIntent.update).not.toHaveBeenCalled();
    expect(db.deliveryChallan.create.mock.calls[0][0].data).not.toHaveProperty("omsIntentId");
    expect(emit).not.toHaveBeenCalled();
  });
});
