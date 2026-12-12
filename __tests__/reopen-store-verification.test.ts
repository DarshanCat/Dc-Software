import { describe, it, expect, vi, beforeEach } from "vitest";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { reopenStoreVerificationByAdmin, submitStoreVerification } from "@/server/dcs/actions";

/**
 * A DC can be marked Store Verified (closed) before all the material actually arrives from the vendor
 * (e.g. more pieces show up later). reopenStoreVerificationByAdmin moves it back to Partially Received so
 * submitStoreVerification accepts another batch, without touching what was already recorded.
 */

vi.mock("@/lib/db", () => {
  const p: Record<string, unknown> = {
    deliveryChallan: { findUnique: vi.fn(), update: vi.fn() },
    dcReceiptBatch: { count: vi.fn().mockResolvedValue(1), create: vi.fn().mockResolvedValue({}) },
    statusHistory: { create: vi.fn() },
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

const db = prisma as unknown as {
  deliveryChallan: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  statusHistory: { create: ReturnType<typeof vi.fn> };
};

function dcRow(over: Record<string, unknown> = {}) {
  return {
    id: "dc-1", dcNumber: "DC-2026-001189", movementType: "MATERIAL", status: "STORE_VERIFIED",
    actualInwardQty: 200, securityFgQuantity: 200, storeReceivedQty: 150, omsIntentId: null, ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (getSessionUser as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "u1", email: "u@x.in", roleKeys: ["ADMIN"] });
});

describe("reopenStoreVerificationByAdmin", () => {
  it("moves a Store Verified DC back to Partially Received", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow());
    const res = await reopenStoreVerificationByAdmin("dc-1", "50 more pieces arrived from vendor");
    expect(res).toEqual({ ok: true });
    expect(db.deliveryChallan.update).toHaveBeenCalledWith({
      where: { id: "dc-1" },
      data: { status: "PARTIALLY_RECEIVED" },
    });
    expect(db.statusHistory.create.mock.calls[0][0].data).toMatchObject({
      dcId: "dc-1", fromStatus: "STORE_VERIFIED", toStatus: "PARTIALLY_RECEIVED",
    });
  });

  it("refuses without a reason", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow());
    const res = await reopenStoreVerificationByAdmin("dc-1", "   ");
    expect(res.ok).toBe(false);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });

  it("refuses a DC that isn't currently Store Verified", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ status: "PARTIALLY_RECEIVED" }));
    const res = await reopenStoreVerificationByAdmin("dc-1", "reason");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/Store Verified/);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });

  it("after reopening, submitStoreVerification accepts the next batch on top of what was already received", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dcRow({ status: "PARTIALLY_RECEIVED" }));
    const res = await submitStoreVerification("dc-1", { storeReceivedQty: 50 });
    expect(res).toEqual({ ok: true, status: "STORE_VERIFIED" });
    expect(db.deliveryChallan.update.mock.calls[0][0].data.storeReceivedQty.toString()).toBe("200");
  });
});
