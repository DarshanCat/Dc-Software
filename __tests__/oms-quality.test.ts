import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { POST as mrb_POST } from "@/app/api/integrations/oms/mrb-result/route";
import { POST as scm_POST } from "@/app/api/integrations/oms/scm-approval/route";
import { notifyUsersWithPermission } from "@/server/notifications/service";
import { parseMrbResult, parseScmApproval } from "@/services/oms-quality.service";
import {
  deriveQualityDecision, qualityComesFromOms, qualityTargetQty, validateQualityAgainstDc, validateQualityNotNegative, waitingForScmApproval,
} from "@/server/dcs/quality-core";

vi.mock("@/lib/db", () => {
  const p: Record<string, unknown> = {
    deliveryChallan: { findUnique: vi.fn(), update: vi.fn() },
    statusHistory: { create: vi.fn() },
    omsInboundEvent: { findUnique: vi.fn(), create: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  p.$transaction = vi.fn((arg: unknown) => Promise.all(arg as unknown[]));
  return { prisma: p };
});
vi.mock("@/server/notifications/service", () => ({ notifyUsersWithPermission: vi.fn().mockResolvedValue(undefined) }));

const db = prisma as unknown as {
  deliveryChallan: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  statusHistory: { create: ReturnType<typeof vi.fn> };
  omsInboundEvent: { findUnique: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
  auditLog: { create: ReturnType<typeof vi.fn> };
};

const TOKEN = "test-oms-to-dc-token";
const INTENT = "intent-1";

function dc(over: Record<string, unknown> = {}) {
  return {
    id: "dc-1", dcNumber: "DC-2026-000003", omsIntentId: INTENT, status: "STORE_VERIFIED",
    storeReceivedQty: 100, actualInwardQty: 100, securityFgQuantity: 100, storeReceivedDate: new Date("2026-11-30"),
    storeVerifiedAt: new Date("2026-11-30T08:00:00Z"), omsMrbApplicable: null, omsScmApprovedAt: null, ...over,
  };
}

function req(path: "mrb-result" | "scm-approval", body: unknown, token: string | null = TOKEN, raw?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers["x-oms-token"] = token;
  return new NextRequest(`http://dc.test/api/integrations/oms/${path}`, { method: "POST", headers, body: raw ?? JSON.stringify(body) });
}

const MRB = { event_id: "ev-m1", intent_id: INTENT, dc_number: "DC-2026-000003", applicable: true, good_qty: 95, rejected_qty: 3, scrap_qty: 2, reviewed_at: "2026-11-30T10:00:00Z" };
const SCM = { event_id: "ev-s1", intent_id: INTENT, dc_number: "DC-2026-000003", approved_by: "SCM Demo", approved_at: "2026-11-30T11:00:00Z" };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OMS_INTEGRATION_TOKEN = TOKEN;
  db.omsInboundEvent.findUnique.mockResolvedValue(null);
  db.deliveryChallan.findUnique.mockResolvedValue(dc());
});

// ------------------------------------------------------------------------------------------------ shared rules
describe("quality rules (shared by the manual action and the OMS auto-fill)", () => {
  it("target quantity: what Store received, else the inward quantity", () => {
    expect(qualityTargetQty({ status: "x", storeReceivedQty: 90, actualInwardQty: 100, securityFgQuantity: 100, storeReceivedDate: null })).toBe(90);
    expect(qualityTargetQty({ status: "x", storeReceivedQty: null, actualInwardQty: 100, securityFgQuantity: 80, storeReceivedDate: null })).toBe(100);
    expect(qualityTargetQty({ status: "x", storeReceivedQty: null, actualInwardQty: null, securityFgQuantity: 80, storeReceivedDate: null })).toBe(80);
  });
  it("Good + Rejection + Scrap must equal the Store received quantity, and the status must allow inspection", () => {
    expect(validateQualityAgainstDc(dc() as never, { goodQty: 95, rejectionQty: 3, scrapQty: 2 })).toBeNull();
    expect(validateQualityAgainstDc(dc() as never, { goodQty: 95, rejectionQty: 3, scrapQty: 1 })).toBe("Good + Rejection + Scrap (99) must equal the Store Received Qty (100).");
    expect(validateQualityAgainstDc(dc({ status: "DISPATCHED" }) as never, { goodQty: 100, rejectionQty: 0, scrapQty: 0 })).toMatch(/must be in STORE_VERIFIED/);
    expect(validateQualityNotNegative({ goodQty: -1, rejectionQty: 0, scrapQty: 0 })).toMatch(/cannot be negative/);
  });
  it("decision derived for the automatic fill", () => {
    expect(deriveQualityDecision({ goodQty: 100, rejectionQty: 0, scrapQty: 0 })).toBe("PASSED");
    expect(deriveQualityDecision({ goodQty: 95, rejectionQty: 3, scrapQty: 2 })).toBe("PARTIAL_ACCEPTANCE");
    expect(deriveQualityDecision({ goodQty: 0, rejectionQty: 5, scrapQty: 0 })).toBe("REJECTED");
    expect(deriveQualityDecision({ goodQty: 0, rejectionQty: 0, scrapQty: 5 })).toBe("SCRAPPED");
  });
  it("only an OMS-linked DC takes Quality from OMS, and only until OMS says no MRB applies", () => {
    expect(qualityComesFromOms({ omsIntentId: null, omsMrbApplicable: null })).toBe(false);          // a normal DC: manual, as today
    expect(qualityComesFromOms({ omsIntentId: "i", omsMrbApplicable: null })).toBe(true);            // waiting for the MRB
    expect(qualityComesFromOms({ omsIntentId: "i", omsMrbApplicable: true })).toBe(true);            // filled, read only
    expect(qualityComesFromOms({ omsIntentId: "i", omsMrbApplicable: false })).toBe(false);          // no MRB: manual
  });
  it("the next step waits for SCM only when the MRB did the Quality", () => {
    const at = new Date();
    expect(waitingForScmApproval({ omsIntentId: null, omsMrbApplicable: null, omsScmApprovedAt: null })).toBe(false);
    expect(waitingForScmApproval({ omsIntentId: "i", omsMrbApplicable: false, omsScmApprovedAt: null })).toBe(false);
    expect(waitingForScmApproval({ omsIntentId: "i", omsMrbApplicable: true, omsScmApprovedAt: null })).toBe(true);
    expect(waitingForScmApproval({ omsIntentId: "i", omsMrbApplicable: true, omsScmApprovedAt: at })).toBe(false);
  });
});

describe("body parsing", () => {
  it("mrb-result", () => {
    expect(parseMrbResult(MRB)).toMatchObject({ ok: true, value: { applicable: true, goodQty: 95, rejectedQty: 3, scrapQty: 2 } });
    expect(parseMrbResult({ ...MRB, applicable: false, good_qty: "x" })).toMatchObject({ ok: true, value: { applicable: false, goodQty: 0 } });   // numbers ignored
    expect(parseMrbResult({ ...MRB, event_id: "" }).ok).toBe(false);
    expect(parseMrbResult({ ...MRB, applicable: "yes" }).ok).toBe(false);
    expect(parseMrbResult({ ...MRB, good_qty: -1 }).ok).toBe(false);
    expect(parseMrbResult({ ...MRB, good_qty: 1.5 }).ok).toBe(false);
    expect(parseMrbResult({ ...MRB, reviewed_at: "not a date" }).ok).toBe(false);
  });
  it("scm-approval", () => {
    expect(parseScmApproval(SCM)).toMatchObject({ ok: true, value: { approvedBy: "SCM Demo" } });
    expect(parseScmApproval({ ...SCM, approved_by: "" }).ok).toBe(false);
    expect(parseScmApproval({ ...SCM, dc_number: undefined }).ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ routes: auth
describe.each([["mrb-result", mrb_POST, MRB], ["scm-approval", scm_POST, SCM]] as const)("POST /api/integrations/oms/%s: auth and input", (name, POST, body) => {
  it("503 when the token is not configured; 401 for a missing or wrong token", async () => {
    delete process.env.OMS_INTEGRATION_TOKEN;
    expect((await POST(req(name, body))).status).toBe(503);
    process.env.OMS_INTEGRATION_TOKEN = TOKEN;
    expect((await POST(req(name, body, null))).status).toBe(401);
    expect((await POST(req(name, body, "wrong"))).status).toBe(401);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });
  it("400 for broken JSON or a bad body", async () => {
    expect((await POST(req(name, null, TOKEN, "{nope"))).status).toBe(400);
    expect((await POST(req(name, { event_id: "x" }))).status).toBe(400);
  });
  it("404 for an unknown DC and 409 when the DC belongs to another request", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(null);
    expect((await POST(req(name, body))).status).toBe(404);
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ omsIntentId: "someone-else" }));
    expect((await POST(req(name, body))).status).toBe(409);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });
  it("a replayed event_id is a harmless duplicate", async () => {
    db.omsInboundEvent.findUnique.mockResolvedValue({ id: "ledger" });
    const res = await POST(req(name, body));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });
  it("409 while Store has not verified the pieces yet", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ storeVerifiedAt: null, status: "SECURITY_RETURNED" }));
    const res = await POST(req(name, body));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/not been verified by Store/);
  });
});

// ------------------------------------------------------------------------------------------------ mrb-result behaviour
describe("mrb-result applicable=true: Quality is filled automatically", () => {
  it("fills the Quality stage like a submitted inspection, by 'OMS MRB (auto)', with history and audit", async () => {
    const res = await mrb_POST(req("mrb-result", MRB));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, applicable: true, status: "QUALITY_COMPLETED", decision: "PARTIAL_ACCEPTANCE" });

    const data = db.deliveryChallan.update.mock.calls[0][0].data;
    expect(db.deliveryChallan.update.mock.calls[0][0].where).toEqual({ id: "dc-1" });
    expect(data).toMatchObject({ status: "QUALITY_COMPLETED", qualityDecision: "PARTIAL_ACCEPTANCE", inspectedBy: "OMS MRB (auto)", omsMrbApplicable: true });
    expect(Number(data.goodQty)).toBe(95);
    expect(Number(data.rejectionQty)).toBe(3);
    expect(Number(data.scrapQty)).toBe(2);
    expect(Number(data.finalApprovedFgQuantity)).toBe(95);                      // the legacy mirror fields the manual action also writes
    expect(data.omsMrbAppliedAt).toBeInstanceOf(Date);
    expect(data.inspectionRemarks).toMatch(/OMS MRB/);

    expect(db.statusHistory.create.mock.calls[0][0].data).toMatchObject({
      dcId: "dc-1", fromStatus: "STORE_VERIFIED", toStatus: "QUALITY_COMPLETED", changedBy: "OMS MRB (auto)",
    });
    expect(db.statusHistory.create.mock.calls[0][0].data.reason).toMatch(/Good: 95, Reject: 3, Scrap: 2/);
    expect(db.omsInboundEvent.create.mock.calls[0][0].data).toMatchObject({ eventId: "ev-m1", eventType: "mrb-result", omsIntentId: INTENT });
    expect(db.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: "QUALITY_FILLED_FROM_OMS_MRB", entityId: "dc-1", userId: null });
  });

  it("keeps the reconciliation rule: numbers that do not add up to the Store received quantity are a 409 and change nothing", async () => {
    const res = await mrb_POST(req("mrb-result", { ...MRB, good_qty: 90 }));       // 90 + 3 + 2 = 95, Store received 100
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Good \+ Rejection \+ Scrap \(95\) must equal the Store Received Qty \(100\)/);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
    expect(db.statusHistory.create).not.toHaveBeenCalled();
    expect(db.omsInboundEvent.create).not.toHaveBeenCalled();
  });

  it("409 when the DC is no longer in a status where Quality can be recorded", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ status: "APPROVED_FOR_PAYMENT" }));
    const res = await mrb_POST(req("mrb-result", MRB));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/must be in STORE_VERIFIED/);
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });

  it("409 when an MRB result was already applied (a different event_id)", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ omsMrbApplicable: true, status: "QUALITY_COMPLETED" }));
    const res = await mrb_POST(req("mrb-result", { ...MRB, event_id: "ev-m2" }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already applied/);
  });

  it("a race on the same event_id is answered as a duplicate, not an error", async () => {
    const { Prisma } = await import("@prisma/client");
    (prisma.$transaction as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }),
    );
    const res = await mrb_POST(req("mrb-result", MRB));
    expect(await res.json()).toEqual({ ok: true, duplicate: true });
  });
});

describe("mrb-result applicable=false: Quality stays manual", () => {
  it("records that no MRB applies and leaves the status and the numbers alone", async () => {
    const res = await mrb_POST(req("mrb-result", { ...MRB, applicable: false, good_qty: 1, rejected_qty: 1, scrap_qty: 1 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, applicable: false });
    const data = db.deliveryChallan.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ omsMrbApplicable: false });
    expect(data).not.toHaveProperty("status");
    expect(data).not.toHaveProperty("goodQty");
    expect(db.statusHistory.create).not.toHaveBeenCalled();
    expect(db.auditLog.create.mock.calls[0][0].data.action).toBe("OMS_MRB_NOT_APPLICABLE");
  });
});

// ------------------------------------------------------------------------------------------------ scm-approval behaviour
describe("scm-approval", () => {
  it("stores who and when, and tells the managers once Quality is done", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ status: "QUALITY_COMPLETED", omsMrbApplicable: true }));
    const res = await scm_POST(req("scm-approval", SCM));
    expect(res.status).toBe(200);
    const data = db.deliveryChallan.update.mock.calls[0][0].data;
    expect(data.omsScmApprovedBy).toBe("SCM Demo");
    expect(data.omsScmApprovedAt).toEqual(new Date("2026-11-30T11:00:00Z"));
    expect(db.omsInboundEvent.create.mock.calls[0][0].data).toMatchObject({ eventId: "ev-s1", eventType: "scm-approval" });
    expect(db.auditLog.create.mock.calls[0][0].data.action).toBe("SCM_APPROVED_IN_OMS");
    expect((notifyUsersWithPermission as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe("MANAGER_FINAL_APPROVE");
  });

  it("an approval for a DC that is already approved is a duplicate and changes nothing", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ omsScmApprovedAt: new Date() }));
    const res = await scm_POST(req("scm-approval", { ...SCM, event_id: "ev-s2" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, duplicate: true });
    expect(db.deliveryChallan.update).not.toHaveBeenCalled();
  });

  it("a failing manager notification does not fail the approval", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ status: "QUALITY_COMPLETED" }));
    (notifyUsersWithPermission as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    expect((await scm_POST(req("scm-approval", SCM))).status).toBe(200);
  });
});
