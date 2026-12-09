import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { POST } from "@/app/api/integrations/oms/cancel-dc/route";
import { blockingReason, parseCancelDcRequest } from "@/services/oms-cancel-dc.service";

const tx = vi.hoisted(() => ({
  notification: { deleteMany: vi.fn() },
  omsWoIntent: { update: vi.fn() },
  omsIntegrationEvent: { updateMany: vi.fn() },
  deliveryChallan: { delete: vi.fn() },
  auditLog: { create: vi.fn() },
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    omsWoIntent: { findUnique: vi.fn() },
    deliveryChallan: { findFirst: vi.fn() },
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  },
}));

const TOKEN = "test-oms-token-0123456789abcdef";
const URL_ = "http://localhost:3000/api/integrations/oms/cancel-dc";

function call(body: unknown, token: string | null = TOKEN) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers["x-oms-token"] = token;
  return POST(new NextRequest(URL_, { method: "POST", headers, body: JSON.stringify(body) }));
}

function dc(over: Record<string, unknown> = {}) {
  return {
    id: "dc-1", dcNumber: "DC-2026-001284", woNumber: "WO-18404", status: "APPROVED",
    dispatch: null, receipts: [], scrapReceipts: [], reconciliation: null, exceptions: [], recoveryRequirements: [],
    recoveryReceipts: [], classifications: [], amendments: [], receiptBatches: [],
    statusHistory: [{ toStatus: "DRAFT" }, { toStatus: "APPROVED" }],
    securityDispatchQuantity: null, securityDispatchedAt: null, storeReceivedQty: null, actualInwardQty: null,
    ...over,
  };
}
const BODY = { intent_id: "i-1", dc_number: "DC-2026-001284", reason: "Vendor not ready", cancelled_by: "SCM User" };

describe("POST /api/integrations/oms/cancel-dc", () => {
  const original = process.env.OMS_INTEGRATION_TOKEN;
  beforeEach(() => {
    process.env.OMS_INTEGRATION_TOKEN = TOKEN;
    vi.clearAllMocks();
    vi.mocked(prisma.omsWoIntent.findUnique).mockResolvedValue({ id: "row-1", status: "FULFILLED" } as never);
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OMS_INTEGRATION_TOKEN;
    else process.env.OMS_INTEGRATION_TOKEN = original;
  });

  it("rejects a missing or wrong token and a missing server token", async () => {
    expect((await call(BODY, null)).status).toBe(401);
    expect((await call(BODY, "nope")).status).toBe(401);
    delete process.env.OMS_INTEGRATION_TOKEN;
    expect((await call(BODY)).status).toBe(503);
    expect(prisma.deliveryChallan.findFirst).not.toHaveBeenCalled();
  });

  it("requires a reason and an intent id", async () => {
    expect((await call({ ...BODY, reason: " " })).status).toBe(400);
    expect((await call({ reason: "xxx" })).status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("deletes a plain approved DC in one transaction and writes the audit row", async () => {
    vi.mocked(prisma.deliveryChallan.findFirst).mockResolvedValue(dc() as never);
    const res = await call(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, result: "DELETED", dc_number: "DC-2026-001284" });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.notification.deleteMany).toHaveBeenCalled();
    expect(tx.omsWoIntent.update).toHaveBeenCalledWith({ where: { id: "row-1" }, data: { status: "CANCELLED" } });
    expect(tx.omsIntegrationEvent.updateMany).toHaveBeenCalled();
    expect(tx.deliveryChallan.delete).toHaveBeenCalledWith({ where: { id: "dc-1" } });
    const audit = tx.auditLog.create.mock.calls[0][0].data;
    expect(audit.action).toBe("OMS_TRIP_CANCELLED_DC_DELETED");
    expect(audit.reason).toContain("Vendor not ready");
  });

  it.each([
    ["dispatched status", { status: "DISPATCHED" }],
    ["at vendor status", { status: "AT_VENDOR" }],
    ["a receipt", { receipts: [{ id: "r" }] }],
    ["a dispatch record", { dispatch: { id: "d" } }],
    ["security dispatch entry", { securityDispatchQuantity: 5 }],
    ["store entry", { storeReceivedQty: 3 }],
    ["a receipt batch", { receiptBatches: [{ id: "b" }] }],
    ["later status history", { statusHistory: [{ toStatus: "DRAFT" }, { toStatus: "DISPATCHED" }] }],
  ])("refuses with 409 and changes nothing when the DC has %s", async (_n, over) => {
    vi.mocked(prisma.deliveryChallan.findFirst).mockResolvedValue(dc(over) as never);
    const res = await call(BODY);
    expect(res.status).toBe(409);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.deliveryChallan.delete).not.toHaveBeenCalled();
  });

  it("refuses when the DC number does not match the request's DC", async () => {
    vi.mocked(prisma.deliveryChallan.findFirst).mockResolvedValue(dc({ dcNumber: "DC-OTHER" }) as never);
    expect((await call(BODY)).status).toBe(409);
    expect(tx.deliveryChallan.delete).not.toHaveBeenCalled();
  });

  it("is a no-op success on a retry after the DC is already gone", async () => {
    vi.mocked(prisma.deliveryChallan.findFirst).mockResolvedValue(null as never);
    vi.mocked(prisma.omsWoIntent.findUnique).mockResolvedValue({ id: "row-1", status: "CANCELLED" } as never);
    const res = await call(BODY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: "ALREADY_CANCELLED" });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("answers 404 when no DC was ever made for the request", async () => {
    vi.mocked(prisma.deliveryChallan.findFirst).mockResolvedValue(null as never);
    expect((await call(BODY)).status).toBe(404);
  });
});

describe("helpers", () => {
  it("blockingReason is null for plain paper DCs in every cancellable status", () => {
    for (const s of ["DRAFT", "PENDING_APPROVAL", "APPROVED"]) expect(blockingReason(dc({ status: s }))).toBeNull();
  });
  it("parseCancelDcRequest trims and defaults cancelled_by", () => {
    const r = parseCancelDcRequest({ intent_id: " i ", reason: " why? " });
    expect(r).toEqual({ ok: true, value: { omsIntentId: "i", dcNumber: null, reason: "why?", cancelledBy: "OMS" } });
  });
});
