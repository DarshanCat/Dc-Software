import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { POST as wo_intent_POST } from "@/app/api/integrations/oms/wo-intent/route";
import { POST as retry_POST } from "@/app/api/integrations/oms/retry/route";
import { notifyUsersWithPermission } from "@/server/notifications/service";
import {
  buildOmsEventBody,
  emitOmsEvent,
  enqueueOmsEvent,
  flushOmsEvents,
  isOmsSyncEnabled,
  omsEventPath,
  parseOmsIntentRequest,
  retryDelayMinutes,
  toPieces,
  type DcForOms,
} from "@/services/oms-sync.service";

vi.mock("@/lib/db", () => ({
  prisma: {
    deliveryChallan: { findUnique: vi.fn() },
    omsWoIntent: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    omsIntegrationEvent: { create: vi.fn(), findMany: vi.fn(), update: vi.fn(), count: vi.fn() },
  },
}));
vi.mock("@/server/notifications/service", () => ({
  notifyUsersWithPermission: vi.fn().mockResolvedValue(undefined),
}));

const db = prisma as unknown as {
  deliveryChallan: { findUnique: ReturnType<typeof vi.fn> };
  omsWoIntent: { findUnique: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  omsIntegrationEvent: { create: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; count: ReturnType<typeof vi.fn> };
};

const IN_TOKEN = "test-oms-to-dc-token";
const OUT_TOKEN = "test-dc-to-oms-token";

function setEnv(on: boolean) {
  process.env.OMS_INTEGRATION_TOKEN = IN_TOKEN;
  if (on) {
    process.env.OMS_SYNC_ENABLED = "true";
    process.env.OMS_API_URL = "http://oms.test";
    process.env.OMS_API_TOKEN = OUT_TOKEN;
  } else {
    delete process.env.OMS_SYNC_ENABLED;
    delete process.env.OMS_API_URL;
    delete process.env.OMS_API_TOKEN;
  }
}

function dc(over: Partial<DcForOms> = {}): DcForOms {
  return {
    id: "dc-1", dcNumber: "DC/26-27/0007", omsIntentId: "intent-1", createdAt: new Date("2026-11-30T05:00:00Z"),
    dcDate: new Date("2026-11-30T00:00:00Z"), process: { name: "Stress relieving" },
    supplierNameSnapshot: "Acme HT", rmUom: "NOS", fgUom: "NOS",
    securityDispatchQuantity: "120", securityDispatchedAt: new Date("2026-11-30T06:00:00Z"), dispatchedAt: null,
    securityDispatchVehicleNumber: "KA01AB1234", vehicleNumber: null,
    actualInwardQty: "118", securityFgQuantity: "118", inwardDate: null, securityEnteredAt: new Date("2026-12-02T06:00:00Z"),
    inwardDocumentNo: "INW-9", storeReceivedQty: "118", storeReceivedDate: null, storeVerifiedAt: new Date("2026-12-02T08:00:00Z"),
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setEnv(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------------------------------------ pure helpers
describe("pieces", () => {
  it("accepts whole pieces in NOS / PCS or with no unit, rejects other units and fractions", () => {
    expect(toPieces("120", "NOS", "q")).toEqual({ ok: true, pieces: 120 });
    expect(toPieces(7, "pcs", "q")).toEqual({ ok: true, pieces: 7 });
    expect(toPieces("5", null, "q")).toEqual({ ok: true, pieces: 5 });
    expect(toPieces(5, "KG", "q")).toMatchObject({ ok: false });
    expect(toPieces(5.5, "NOS", "q")).toMatchObject({ ok: false });
    expect(toPieces(0, "NOS", "q")).toMatchObject({ ok: false });
    expect(toPieces(null, "NOS", "q")).toMatchObject({ ok: false });
  });
});

describe("switch", () => {
  it("is on only with OMS_SYNC_ENABLED=true and the URL and token", () => {
    expect(isOmsSyncEnabled({ OMS_SYNC_ENABLED: "true", OMS_API_URL: "http://x", OMS_API_TOKEN: "t" })).toBe(true);
    expect(isOmsSyncEnabled({ OMS_SYNC_ENABLED: "true", OMS_API_URL: "http://x" })).toBe(false);
    expect(isOmsSyncEnabled({ OMS_SYNC_ENABLED: "false", OMS_API_URL: "http://x", OMS_API_TOKEN: "t" })).toBe(false);
    expect(isOmsSyncEnabled({})).toBe(false);
  });
});

describe("event bodies match the contract", () => {
  const intent = { qty: 120, vendorName: "Acme HT" };

  it("wo-intent-fulfilled (v2) carries the vendor and process Stores chose, and the DC date", () => {
    const r = buildOmsEventBody("wo-intent-fulfilled", dc(), intent, "ev-1");
    expect(r).toEqual({
      ok: true,
      body: {
        event_id: "ev-1", intent_id: "intent-1", dc_number: "DC/26-27/0007", dc_id: "dc-1", created_at: "2026-11-30T05:00:00.000Z",
        vendor_name: "Acme HT", process_name: "Stress relieving", dc_date: "2026-11-30T00:00:00.000Z",
      },
    });
  });

  it("wo-intent-fulfilled reads them from the saved DC, not from the request (OMS sends neither in v2)", () => {
    const noOms = { qty: 120, vendorName: null, processName: null };
    const r = buildOmsEventBody("wo-intent-fulfilled", dc({ supplierNameSnapshot: "Chosen Vendor", process: { name: "Chosen Process" } }), noOms, "e");
    expect(r.ok && r.body).toMatchObject({ vendor_name: "Chosen Vendor", process_name: "Chosen Process" });
  });

  it("wo-intent-fulfilled falls back to what OMS sent, and to null when there is neither", () => {
    const fallback = buildOmsEventBody("wo-intent-fulfilled", dc({ supplierNameSnapshot: null, process: null }), { qty: 1, vendorName: "From OMS", processName: "From OMS process" }, "e");
    expect(fallback.ok && fallback.body).toMatchObject({ vendor_name: "From OMS", process_name: "From OMS process" });
    const none = buildOmsEventBody("wo-intent-fulfilled", dc({ supplierNameSnapshot: null, process: null }), { qty: 1, vendorName: null, processName: null }, "e");
    expect(none.ok && none.body).toMatchObject({ vendor_name: null, process_name: null });
  });

  it("vendor-trips carries PIECES, the vendor and the vehicle", () => {
    const r = buildOmsEventBody("vendor-trips", dc(), intent, "ev-2");
    expect(r).toEqual({
      ok: true,
      body: { event_id: "ev-2", intent_id: "intent-1", dc_number: "DC/26-27/0007", dc_id: "dc-1", dispatched_qty: 120,
              vendor_name: "Acme HT", vehicle_number: "KA01AB1234", dispatched_at: "2026-11-30T06:00:00.000Z" },
    });
  });

  it("vendor-trips falls back to the request's pieces when Security recorded no quantity", () => {
    const r = buildOmsEventBody("vendor-trips", dc({ securityDispatchQuantity: null }), intent, "e");
    expect(r.ok && r.body.dispatched_qty).toBe(120);
  });

  it("a conversion DC reports the request's finished pieces, not the raw material it sent (1 blank -> 10 pieces)", () => {
    const r = buildOmsEventBody("vendor-trips", dc({ securityDispatchQuantity: "1", materialCategory: "CONVERSION" }), intent, "e");
    expect(r.ok && r.body.dispatched_qty).toBe(120);
    const prod = buildOmsEventBody("vendor-trips", dc({ securityDispatchQuantity: "50", materialCategory: "PRODUCTION" }), intent, "e");
    expect(prod.ok && prod.body.dispatched_qty).toBe(50);                 // production DCs still report what Security entered
  });

  it("a DC priced/measured in KG (rmUom) reports the request's finished pieces, like a conversion DC", () => {
    const r = buildOmsEventBody("vendor-trips", dc({ rmUom: "KG" }), intent, "e");
    expect(r.ok && r.body.dispatched_qty).toBe(120);
  });

  it("a quantity in KG with no intent to fall back on cannot be built (it must not claim pieces)", () => {
    const r = buildOmsEventBody("vendor-trips", dc({ rmUom: "KG" }), null, "e");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/KG/);
  });

  it("security-return", () => {
    const r = buildOmsEventBody("security-return", dc(), intent, "ev-3");
    expect(r).toEqual({ ok: true, body: { event_id: "ev-3", intent_id: "intent-1", returned_qty: 118, returned_at: "2026-12-02T06:00:00.000Z" } });
  });

  it("returns reports what Store received; quality classification is not part of it", () => {
    const r = buildOmsEventBody("returns", dc(), intent, "ev-4");
    expect(r).toEqual({
      ok: true,
      body: { event_id: "ev-4", intent_id: "intent-1", good_qty: 118, rejected_qty: 0, scrap_qty: 0, received_at: "2026-12-02T08:00:00.000Z", inward_dc_number: "INW-9" },
    });
  });

  it("refuses a DC that is not linked to an OMS request", () => {
    expect(buildOmsEventBody("returns", dc({ omsIntentId: null }), intent, "e").ok).toBe(false);
  });

  it("paths", () => {
    expect(omsEventPath("wo-intent-fulfilled", "DC/1")).toBe("/api/v1/integrations/dc/wo-intent-fulfilled");
    expect(omsEventPath("vendor-trips", "DC/1")).toBe("/api/v1/integrations/dc/vendor-trips");
    expect(omsEventPath("security-return", "DC/26-27/0007")).toBe("/api/v1/integrations/dc/vendor-trips/DC%2F26-27%2F0007/security-return");
    expect(omsEventPath("returns", "DC-1")).toBe("/api/v1/integrations/dc/vendor-trips/DC-1/returns");
  });

  it("backoff grows then repeats", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(retryDelayMinutes)).toEqual([1, 5, 15, 60, 240, 240, 240]);
  });
});

describe("inbound body validation", () => {
  const ok = { intent_id: "i-1", wo_number: "WO-1", qty: 10 };
  it("accepts a PLAN and a bare CANCEL", () => {
    expect(parseOmsIntentRequest(ok)).toMatchObject({ ok: true, value: { action: "PLAN", omsIntentId: "i-1", woNumber: "WO-1", qty: 10 } });
    expect(parseOmsIntentRequest({ action: "cancel", intent_id: "i-1" })).toMatchObject({ ok: true, value: { action: "CANCEL" } });
  });
  it("rejects missing ids, bad qty and bad actions", () => {
    expect(parseOmsIntentRequest({ wo_number: "WO-1", qty: 1 }).ok).toBe(false);
    expect(parseOmsIntentRequest({ ...ok, qty: 0 }).ok).toBe(false);
    expect(parseOmsIntentRequest({ ...ok, qty: 1.5 }).ok).toBe(false);
    expect(parseOmsIntentRequest({ ...ok, wo_number: "" }).ok).toBe(false);
    expect(parseOmsIntentRequest({ ...ok, action: "DELETE" }).ok).toBe(false);
    expect(parseOmsIntentRequest("x").ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ inbound route
function post(body: unknown, token: string | null = IN_TOKEN, raw?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) headers["x-oms-token"] = token;
  return new NextRequest("http://dc.test/api/integrations/oms/wo-intent", { method: "POST", headers, body: raw ?? JSON.stringify(body) });
}
const PLAN = { action: "PLAN", intent_id: "i-1", wo_number: "WO-1", part_number: "P-1", qty: 50, vendor_name: "Acme HT", process_name: "Stress relieving", target_return_stage: "FI", heat_numbers: ["H-1"] };

describe("POST /api/integrations/oms/wo-intent", () => {
  it("503 when the token is not configured, 401 on a missing or wrong token", async () => {
    delete process.env.OMS_INTEGRATION_TOKEN;
    expect((await wo_intent_POST(post(PLAN))).status).toBe(503);
    process.env.OMS_INTEGRATION_TOKEN = IN_TOKEN;
    expect((await wo_intent_POST(post(PLAN, null))).status).toBe(401);
    expect((await wo_intent_POST(post(PLAN, "nope"))).status).toBe(401);
    expect(db.omsWoIntent.create).not.toHaveBeenCalled();
  });

  it("400 for broken JSON or an invalid body", async () => {
    expect((await wo_intent_POST(post(null, IN_TOKEN, "{not json"))).status).toBe(400);
    expect((await wo_intent_POST(post({ intent_id: "i-1" }))).status).toBe(400);
  });

  it("creates a pending request and notifies Stores", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue(null);
    db.omsWoIntent.create.mockResolvedValue({ id: "row-1", status: "PENDING" });
    const res = await wo_intent_POST(post(PLAN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: "row-1", status: "PENDING" });
    expect(db.omsWoIntent.create.mock.calls[0][0].data).toMatchObject({
      omsIntentId: "i-1", woNumber: "WO-1", qty: 50, targetReturnStage: "FI", heatNumbers: ["H-1"], status: "PENDING",
    });
    expect(notifyUsersWithPermission).toHaveBeenCalledTimes(1);
    expect((notifyUsersWithPermission as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe("STORE_VERIFY");
    expect((notifyUsersWithPermission as ReturnType<typeof vi.fn>).mock.calls[0][2]).toMatchObject({ targetUrl: "/dcs/oms-requests", entityId: "row-1" });
  });

  it("v2: accepts a request with NO vendor and NO process and still notifies Stores", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue(null);
    db.omsWoIntent.create.mockResolvedValue({ id: "row-9", status: "PENDING" });
    const { vendor_name: _v, process_name: _p, ...noVendor } = PLAN;
    const res = await wo_intent_POST(post(noVendor));
    expect(res.status).toBe(200);
    expect(db.omsWoIntent.create.mock.calls[0][0].data).toMatchObject({ vendorName: null, processName: null, qty: 50, targetReturnStage: "FI" });
    expect(notifyUsersWithPermission).toHaveBeenCalledTimes(1);
    expect((notifyUsersWithPermission as ReturnType<typeof vi.fn>).mock.calls[0][2].title).toContain("a vendor");
  });

  it("is idempotent: re-sending refreshes a pending request without a second notification", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", status: "PENDING" });
    const res = await wo_intent_POST(post({ ...PLAN, qty: 60 }));
    expect(res.status).toBe(200);
    expect(db.omsWoIntent.create).not.toHaveBeenCalled();
    expect(db.omsWoIntent.update).toHaveBeenCalledWith({ where: { id: "row-1" }, data: expect.objectContaining({ qty: 60 }) });
    expect(notifyUsersWithPermission).not.toHaveBeenCalled();
  });

  it("changes nothing once a DC exists, and refuses to revive a cancelled request", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", status: "FULFILLED" });
    const fulfilled = await wo_intent_POST(post(PLAN));
    expect(fulfilled.status).toBe(200);
    expect(await fulfilled.json()).toMatchObject({ status: "FULFILLED" });
    expect(db.omsWoIntent.update).not.toHaveBeenCalled();

    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", status: "CANCELLED" });
    expect((await wo_intent_POST(post(PLAN))).status).toBe(409);
    expect(db.omsWoIntent.update).not.toHaveBeenCalled();
  });

  it("a notification failure does not fail the request", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue(null);
    db.omsWoIntent.create.mockResolvedValue({ id: "row-1", status: "PENDING" });
    (notifyUsersWithPermission as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    expect((await wo_intent_POST(post(PLAN))).status).toBe(200);
  });

  it("CANCEL: cancels a pending request, 409 once a DC exists, remembers a cancel that arrives first", async () => {
    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", status: "PENDING" });
    const a = await wo_intent_POST(post({ action: "CANCEL", intent_id: "i-1" }));
    expect(a.status).toBe(200);
    expect(db.omsWoIntent.update).toHaveBeenCalledWith({ where: { id: "row-1" }, data: { status: "CANCELLED" } });

    db.omsWoIntent.findUnique.mockResolvedValue({ id: "row-1", status: "FULFILLED" });
    expect((await wo_intent_POST(post({ action: "CANCEL", intent_id: "i-1" }))).status).toBe(409);

    db.omsWoIntent.findUnique.mockResolvedValue(null);
    db.omsWoIntent.create.mockResolvedValue({ id: "row-2" });
    const c = await wo_intent_POST(post({ action: "CANCEL", intent_id: "i-2" }));
    expect(c.status).toBe(200);
    expect(db.omsWoIntent.create.mock.calls[0][0].data).toMatchObject({ omsIntentId: "i-2", status: "CANCELLED" });
  });
});

// ------------------------------------------------------------------------------------------------ outbox + sender
function storedEvents(rows: { id: string; eventType: string; omsIntentId: string; dcId?: string; payload: unknown; status?: string; attempts?: number; nextAttemptAt?: Date | null; createdAt?: Date }[]) {
  return rows.map((r, i) => ({ dcId: "dc-1", status: "PENDING", attempts: 0, nextAttemptAt: null, lastError: null, createdAt: new Date(2026, 10, 30, 9, i), ...r }));
}

describe("outbox: enqueue", () => {
  it("writes a PENDING event with the contract body for a linked DC", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    db.omsWoIntent.findUnique.mockResolvedValue({ qty: 120, vendorName: "Acme HT" });
    const q = await enqueueOmsEvent("vendor-trips", "dc-1");
    expect(q).toMatchObject({ omsIntentId: "intent-1" });
    const data = db.omsIntegrationEvent.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ eventType: "vendor-trips", dcId: "dc-1", omsIntentId: "intent-1", status: "PENDING" });
    expect(data.payload).toMatchObject({ event_id: data.id, intent_id: "intent-1", dispatched_qty: 120, dc_number: "DC/26-27/0007" });
  });

  it("returns nothing and writes nothing for a DC with no OMS request", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ omsIntentId: null }));
    expect(await enqueueOmsEvent("returns", "dc-1")).toBeNull();
    expect(db.omsIntegrationEvent.create).not.toHaveBeenCalled();
  });

  it("an unbuildable step is stored FAILED with the reason, so it is visible and retryable", async () => {
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ fgUom: "KG" }));
    db.omsWoIntent.findUnique.mockResolvedValue({ qty: 120, vendorName: "Acme HT" });
    await enqueueOmsEvent("returns", "dc-1");
    const data = db.omsIntegrationEvent.create.mock.calls[0][0].data;
    expect(data.status).toBe("FAILED");
    expect(data.lastError).toMatch(/KG/);
  });
});

describe("outbox: sender", () => {
  const okFetch = () => vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" });

  it("sends events oldest first with the shared-secret header and marks them SENT", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    const e1 = { id: "e1", eventType: "wo-intent-fulfilled", omsIntentId: "intent-1", payload: { event_id: "e1", intent_id: "intent-1" } };
    const e2 = { id: "e2", eventType: "vendor-trips", omsIntentId: "intent-1", payload: { event_id: "e2", intent_id: "intent-1", dispatched_qty: 120 } };
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([e1, e2]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    const r = await flushOmsEvents();
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "http://oms.test/api/v1/integrations/dc/wo-intent-fulfilled",
      "http://oms.test/api/v1/integrations/dc/vendor-trips",
    ]);
    const init = fetchMock.mock.calls[0][1];
    expect(init.method).toBe("POST");
    expect(init.headers["x-dc-token"]).toBe(OUT_TOKEN);
    expect(JSON.parse(init.body)).toEqual(e1.payload);
    expect(db.omsIntegrationEvent.update.mock.calls.map((c) => [c[0].where.id, c[0].data.status])).toEqual([["e1", "SENT"], ["e2", "SENT"]]);
  });

  it("a failure never throws: it records the error and holds back the later events of that request only", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 409, text: async () => '{"detail":"not yet"}' })
      .mockResolvedValue({ ok: true, status: 200, text: async () => "{}" });
    vi.stubGlobal("fetch", fetchMock);
    const rows = storedEvents([
      { id: "a1", eventType: "wo-intent-fulfilled", omsIntentId: "intent-A", payload: { event_id: "a1" } },
      { id: "a2", eventType: "vendor-trips", omsIntentId: "intent-A", payload: { event_id: "a2" } },
      { id: "b1", eventType: "wo-intent-fulfilled", omsIntentId: "intent-B", payload: { event_id: "b1" } },
    ]);
    db.omsIntegrationEvent.findMany.mockResolvedValue(rows);
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    const r = await flushOmsEvents();
    expect(r).toEqual({ sent: 1, failed: 1, waiting: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);                       // a1 failed, a2 held back, b1 still went
    const failed = db.omsIntegrationEvent.update.mock.calls.find((c) => c[0].where.id === "a1")![0].data;
    expect(failed).toMatchObject({ status: "FAILED", attempts: 1 });
    expect(failed.lastError).toMatch(/409/);
    expect(failed.nextAttemptAt).toBeInstanceOf(Date);
    expect(db.omsIntegrationEvent.update.mock.calls.some((c) => c[0].where.id === "a2")).toBe(false);
  });

  it("a 409 \"already fully received\" is treated as success, not retried forever", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, text: async () => '{"detail":"DC #DC-2026-001137 has already been fully received."}' });
    vi.stubGlobal("fetch", fetchMock);
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([{ id: "r1", eventType: "returns", omsIntentId: "intent-R", payload: { event_id: "r1" } }]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    const r = await flushOmsEvents();
    expect(r).toEqual({ sent: 1, failed: 0, waiting: 0 });
    expect(db.omsIntegrationEvent.update.mock.calls[0][0].data).toMatchObject({ status: "SENT" });
  });

  it("an unreachable OMS or a timeout is recorded, not thrown", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { name: "Error" })));
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([{ id: "x", eventType: "returns", omsIntentId: "i", payload: { event_id: "x" } }]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    await expect(flushOmsEvents()).resolves.toMatchObject({ failed: 1 });
    expect(db.omsIntegrationEvent.update.mock.calls[0][0].data.lastError).toMatch(/Could not reach OMS/);

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(Object.assign(new Error("t"), { name: "TimeoutError" })));
    await flushOmsEvents();
    expect(db.omsIntegrationEvent.update.mock.calls[1][0].data.lastError).toMatch(/within 5 s/);
  });

  it("respects the backoff timer unless the retry is forced", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    const later = new Date(Date.now() + 10 * 60_000);
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([{ id: "w", eventType: "returns", omsIntentId: "i", status: "FAILED", attempts: 2, nextAttemptAt: later, payload: { event_id: "w" } }]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    expect(await flushOmsEvents()).toMatchObject({ sent: 0, waiting: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await flushOmsEvents({ force: true })).toMatchObject({ sent: 1 });
  });

  it("rebuilds an event that could not be built once the DC is fixed", async () => {
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([{ id: "u", eventType: "returns", omsIntentId: "intent-1", status: "FAILED", attempts: 1, payload: { _unbuilt: true } }]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ fgUom: "NOS" }));
    db.omsWoIntent.findUnique.mockResolvedValue({ qty: 120, vendorName: "Acme HT" });
    expect(await flushOmsEvents({ force: true })).toMatchObject({ sent: 1 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ event_id: "u", good_qty: 118 });
  });

  it("does nothing at all when the sync is switched off", async () => {
    setEnv(false);
    const fetchMock = okFetch();
    vi.stubGlobal("fetch", fetchMock);
    expect(await flushOmsEvents()).toEqual({ sent: 0, failed: 0, waiting: 0 });
    expect(db.omsIntegrationEvent.findMany).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("emitOmsEvent (the call the DC actions make)", () => {
  it("is a complete no-op when the sync is off: no database, no network", async () => {
    setEnv(false);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await emitOmsEvent("vendor-trips", "dc-1");
    expect(db.deliveryChallan.findUnique).not.toHaveBeenCalled();
    expect(db.omsIntegrationEvent.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for a DC that did not come from an OMS request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    db.deliveryChallan.findUnique.mockResolvedValue(dc({ omsIntentId: null }));
    await emitOmsEvent("returns", "dc-1");
    expect(db.omsIntegrationEvent.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("queues and sends for a linked DC, and never throws even if the database fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" });
    vi.stubGlobal("fetch", fetchMock);
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    db.omsWoIntent.findUnique.mockResolvedValue({ qty: 120, vendorName: "Acme HT" });
    db.omsIntegrationEvent.findMany.mockImplementation(async () => storedEvents([
      { id: db.omsIntegrationEvent.create.mock.calls[0][0].data.id, eventType: "wo-intent-fulfilled", omsIntentId: "intent-1", payload: db.omsIntegrationEvent.create.mock.calls[0][0].data.payload },
    ]));
    await emitOmsEvent("wo-intent-fulfilled", "dc-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    db.deliveryChallan.findUnique.mockRejectedValue(new Error("db down"));
    await expect(emitOmsEvent("returns", "dc-1")).resolves.toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ retry route
describe("POST /api/integrations/oms/retry", () => {
  const retryReq = (token: string | null, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== null) headers["x-oms-token"] = token;
    return new NextRequest("http://dc.test/api/integrations/oms/retry", { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  it("401 without the token, 409 when the sync is off, otherwise flushes and reports", async () => {
    expect((await retry_POST(retryReq(null))).status).toBe(401);
    expect((await retry_POST(retryReq("nope"))).status).toBe(401);

    setEnv(false);
    expect((await retry_POST(retryReq(IN_TOKEN))).status).toBe(409);

    setEnv(true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => "{}" }));
    db.omsIntegrationEvent.findMany.mockResolvedValue(storedEvents([{ id: "r1", eventType: "returns", omsIntentId: "intent-1", status: "FAILED", attempts: 3, payload: { event_id: "r1" } }]));
    db.deliveryChallan.findUnique.mockResolvedValue(dc());
    db.omsIntegrationEvent.count.mockResolvedValue(0);
    const res = await retry_POST(retryReq(IN_TOKEN, { intent_id: "intent-1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sent: 1, failed: 0, unsent: 0 });
    expect(db.omsIntegrationEvent.findMany.mock.calls.at(-1)![0].where).toMatchObject({ omsIntentId: "intent-1" });
  });
});
