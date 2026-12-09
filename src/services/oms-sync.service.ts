/**
 * OMS vendor-dispatch sync (DC Software side). Contract: dc-oms-integration-contract.md.
 *
 * Inbound: OMS sends a "WO intent" (a vendor dispatch SCM planned). Stores turns it into a DC.
 * Outbound: for a DC created from such a request (DeliveryChallan.omsIntentId set) every step is
 * reported back to OMS: DC created, security dispatch, security return, store verification.
 *
 * Outbound events go through an OUTBOX (OmsIntegrationEvent): the event is written first, then sent.
 * A failed send only records the error; it never throws into the DC action and never rolls anything
 * back. Events of one request are sent strictly in order, and replaying one is harmless because OMS
 * de-duplicates on event_id.
 *
 * Everything is OFF unless OMS_SYNC_ENABLED=true (and OMS_API_URL / OMS_API_TOKEN are set). DCs with
 * no omsIntentId are never touched.
 */
import { randomUUID } from "crypto";
import { after } from "next/server";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { decimalToNumber } from "@/services/oms-integration.service";

export type OmsEventType = "wo-intent-fulfilled" | "vendor-trips" | "security-return" | "returns";

export const OMS_SEND_TIMEOUT_MS = 5000;
const OMS_API_PREFIX = "/api/v1/integrations/dc";
/** Backoff after a failed send, in minutes, by attempt number (the last value repeats). */
const RETRY_MINUTES = [1, 5, 15, 60, 240];
/** Units that mean "pieces". A quantity in KG etc. cannot be reported to OMS as pieces. */
const PIECE_UNITS = new Set(["NOS", "NO", "PCS", "PC", "EA", "EACH", "UNIT", "UNITS"]);

// ----------------------------------------------------------------------------- switches
export function isOmsSyncEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (
    env.OMS_SYNC_ENABLED === "true" &&
    !!(env.OMS_API_URL || "").trim() &&
    !!(env.OMS_API_TOKEN || "").trim()
  );
}

// ----------------------------------------------------------------------------- pieces
export type PiecesResult = { ok: true; pieces: number } | { ok: false; error: string };

/** A DC quantity as a whole number of pieces. A missing unit counts as pieces (NOS is the DC default). */
export function toPieces(value: unknown, uom: string | null | undefined, label: string): PiecesResult {
  const unit = (uom || "").trim().toUpperCase();
  if (unit && !PIECE_UNITS.has(unit)) {
    return { ok: false, error: `${label} is in ${unit}, not pieces, so it cannot be reported to OMS.` };
  }
  const n = decimalToNumber(value as never);
  if (n === null || !Number.isFinite(n) || n <= 0) return { ok: false, error: `${label} is missing or not greater than zero.` };
  if (Math.abs(n - Math.round(n)) > 1e-6) return { ok: false, error: `${label} (${n}) is not a whole number of pieces.` };
  return { ok: true, pieces: Math.round(n) };
}

// ----------------------------------------------------------------------------- inbound request
export interface ParsedOmsIntent {
  action: "PLAN" | "CANCEL";
  omsIntentId: string;
  woNumber: string;
  partNumber: string | null;
  partDescription: string | null;
  materialGrade: string | null;
  heatNumbers: string[];
  customerName: string | null;
  stage: string | null;
  sourceState: string | null;
  qty: number;
  vendorName: string | null;
  processName: string | null;
  targetReturnStage: string | null;
  expectedReturnDate: Date | null;
  remarks: string | null;
  plannedBy: string | null;
  plannedAt: Date | null;
}

function str(v: unknown, max = 500): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

function dateOrNull(v: unknown): Date | null {
  const s = str(v, 40);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function parseOmsIntentRequest(body: unknown): { ok: true; value: ParsedOmsIntent } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const action = String(b.action ?? "PLAN").toUpperCase();
  if (action !== "PLAN" && action !== "CANCEL") return { ok: false, error: "action must be PLAN or CANCEL." };
  const omsIntentId = str(b.intent_id, 100);
  if (!omsIntentId) return { ok: false, error: "intent_id is required." };
  const woNumber = str(b.wo_number, 60);
  if (action === "PLAN" && !woNumber) return { ok: false, error: "wo_number is required." };
  const qtyRaw = Number(b.qty);
  if (action === "PLAN" && (!Number.isInteger(qtyRaw) || qtyRaw <= 0 || qtyRaw > 10_000_000)) {
    return { ok: false, error: "qty must be a whole number of pieces greater than zero." };
  }
  const heats = Array.isArray(b.heat_numbers) ? b.heat_numbers.map((h) => str(h, 60)).filter((h): h is string => !!h).slice(0, 50) : [];
  return {
    ok: true,
    value: {
      action,
      omsIntentId,
      woNumber: woNumber || "N/A",
      partNumber: str(b.part_number, 60),
      partDescription: str(b.part_description),
      materialGrade: str(b.material_grade, 100),
      heatNumbers: heats,
      customerName: str(b.customer_name, 200),
      stage: str(b.stage, 50),
      sourceState: str(b.source_state, 20),
      qty: Number.isInteger(qtyRaw) && qtyRaw > 0 ? qtyRaw : 0,
      vendorName: str(b.vendor_name, 200),
      processName: str(b.process_name, 200),
      targetReturnStage: str(b.target_return_stage, 50),
      expectedReturnDate: dateOrNull(b.expected_return_date),
      remarks: str(b.remarks, 1000),
      plannedBy: str(b.planned_by, 200),
      plannedAt: dateOrNull(b.planned_at),
    },
  };
}

// ----------------------------------------------------------------------------- outbound payloads
export interface DcForOms {
  id: string;
  dcNumber: string;
  omsIntentId: string | null;
  createdAt: Date;
  dcDate: Date;
  process: { name: string } | null;
  supplierNameSnapshot: string | null;
  rmUom: string | null;
  fgUom: string | null;
  materialCategory?: string | null;
  securityDispatchQuantity: unknown;
  securityDispatchedAt: Date | null;
  dispatchedAt: Date | null;
  securityDispatchVehicleNumber: string | null;
  vehicleNumber: string | null;
  actualInwardQty: unknown;
  securityFgQuantity: unknown;
  inwardDate: Date | null;
  securityEnteredAt: Date | null;
  inwardDocumentNo: string | null;
  storeReceivedQty: unknown;
  storeReceivedDate: Date | null;
  storeVerifiedAt: Date | null;
}

export interface IntentForOms {
  qty: number;
  vendorName: string | null;
  processName?: string | null;
}

export const DC_FOR_OMS_SELECT = {
  id: true, dcNumber: true, omsIntentId: true, createdAt: true, dcDate: true, process: { select: { name: true } },
  supplierNameSnapshot: true, rmUom: true, fgUom: true, materialCategory: true,
  securityDispatchQuantity: true, securityDispatchedAt: true, dispatchedAt: true,
  securityDispatchVehicleNumber: true, vehicleNumber: true,
  actualInwardQty: true, securityFgQuantity: true, inwardDate: true, securityEnteredAt: true, inwardDocumentNo: true,
  storeReceivedQty: true, storeReceivedDate: true, storeVerifiedAt: true,
} as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : new Date().toISOString());

/**
 * The exact JSON body for one event (wire format: the contract). `dispatched_qty` is PIECES: the quantity
 * Security entered at dispatch when the DC's unit is pieces (NOS, the default), else the request's quantity.
 * Returned quantities are what Security / Store entered, in pieces; quality classification
 * (rejected / scrap) happens later in DC, so a store verification reports them as 0.
 */
export function buildOmsEventBody(
  type: OmsEventType,
  dc: DcForOms,
  intent: IntentForOms | null,
  eventId: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!dc.omsIntentId) return { ok: false, error: "DC is not linked to an OMS request." };
  const base = { event_id: eventId, intent_id: dc.omsIntentId };

  if (type === "wo-intent-fulfilled") {
    // v2: Stores choose the vendor and the process in the DC, so they are read from the saved DC (a vendor or
    // process OMS may have sent is only a fallback).
    return {
      ok: true,
      body: {
        ...base, dc_number: dc.dcNumber, dc_id: dc.id, created_at: iso(dc.createdAt),
        vendor_name: dc.supplierNameSnapshot ?? intent?.vendorName ?? null,
        process_name: dc.process?.name ?? intent?.processName ?? null,
        dc_date: iso(dc.dcDate),
      },
    };
  }

  if (type === "vendor-trips") {
    let pieces: PiecesResult;
    // A conversion / continuous-casting DC sends raw material (e.g. 1 blank that makes 10 finished pieces), so its
    // dispatch quantity is not a piece count. OMS sent that many pieces from the gate: report the request's quantity,
    // as the return side already reports finished pieces.
    // Detect this from the actual unit (rmUom === "KG"), not just materialCategory - that label has repeatedly been
    // mis-tagged (e.g. PRODUCTION instead of CONVERSION) while the DC's real pricing unit was still KG, which made
    // this branch miss and crash the vendor-trips sync with "Dispatch quantity is in KG, not pieces".
    const rmUomIsWeight = (dc.rmUom || "").trim().toUpperCase() === "KG";
    const rawMaterialDc = rmUomIsWeight || dc.materialCategory === "CONVERSION" || dc.materialCategory === "CONTINUOUS_CASTING";
    if (rawMaterialDc && intent && intent.qty > 0) {
      pieces = { ok: true, pieces: intent.qty };
    } else if (dc.securityDispatchQuantity === null || dc.securityDispatchQuantity === undefined) {
      pieces = intent && intent.qty > 0 ? { ok: true, pieces: intent.qty } : { ok: false, error: "No dispatch quantity is recorded." };
    } else {
      pieces = toPieces(dc.securityDispatchQuantity, dc.rmUom, "Dispatch quantity");
    }
    if (!pieces.ok) return pieces;
    return {
      ok: true,
      body: {
        ...base, dc_number: dc.dcNumber, dc_id: dc.id, dispatched_qty: pieces.pieces,
        vendor_name: dc.supplierNameSnapshot ?? intent?.vendorName ?? null,
        vehicle_number: dc.securityDispatchVehicleNumber ?? dc.vehicleNumber ?? null,
        dispatched_at: iso(dc.securityDispatchedAt ?? dc.dispatchedAt),
      },
    };
  }

  if (type === "security-return") {
    const q = toPieces(dc.actualInwardQty ?? dc.securityFgQuantity, dc.fgUom, "Returned quantity");
    return {
      ok: true,
      body: { ...base, ...(q.ok ? { returned_qty: q.pieces } : {}), returned_at: iso(dc.securityEnteredAt ?? dc.inwardDate) },
    };
  }

  // returns
  const good = toPieces(dc.storeReceivedQty, dc.fgUom, "Store received quantity");
  if (!good.ok) return good;
  return {
    ok: true,
    body: {
      ...base, good_qty: good.pieces, rejected_qty: 0, scrap_qty: 0,
      received_at: iso(dc.storeVerifiedAt ?? dc.storeReceivedDate),
      ...(dc.inwardDocumentNo ? { inward_dc_number: dc.inwardDocumentNo } : {}),
    },
  };
}

/** Path of an event under the OMS base URL. */
export function omsEventPath(type: OmsEventType, dcNumber: string): string {
  if (type === "wo-intent-fulfilled") return `${OMS_API_PREFIX}/wo-intent-fulfilled`;
  if (type === "vendor-trips") return `${OMS_API_PREFIX}/vendor-trips`;
  return `${OMS_API_PREFIX}/vendor-trips/${encodeURIComponent(dcNumber)}/${type}`;
}

export function retryDelayMinutes(attempts: number): number {
  return RETRY_MINUTES[Math.min(Math.max(attempts, 1), RETRY_MINUTES.length) - 1];
}

/**
 * OMS rejects a `vendor-trips` event when its `dispatched_qty` doesn't match the quantity OMS already has
 * recorded for that WO's gate-out (e.g. the gate team told OMS directly, or an earlier trip already moved
 * part of the quantity). OMS's reply names the correct quantity; this pulls it out so the mismatch can be
 * reconciled with one click instead of by hand each time it happens.
 */
export function parseGateQuantityMismatch(lastError: string | null | undefined): number | null {
  if (!lastError) return null;
  const match = lastError.match(/but (\d+(?:\.\d+)?) pcs were sent from the gate in OMS/i);
  if (!match) return null;
  const qty = Number(match[1]);
  return Number.isFinite(qty) && qty > 0 ? qty : null;
}

// ----------------------------------------------------------------------------- outbox
const UNBUILT = "_unbuilt";

/**
 * Write one event for a DC (only if the DC came from an OMS request). Returns null when there is nothing to send.
 * `overrides` replaces fields in the built payload — used when the DC's own current field is a running total
 * (e.g. cumulative storeReceivedQty across partial batches) but OMS wants THIS event's own quantity, per the
 * integration contract's "partial returns allowed (one event per verification)".
 */
export async function enqueueOmsEvent(
  type: OmsEventType,
  dcId: string,
  overrides?: Record<string, unknown>,
): Promise<{ id: string; omsIntentId: string } | null> {
  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId }, select: DC_FOR_OMS_SELECT });
  if (!dc || !dc.omsIntentId) return null;
  const intentRow = await prisma.omsWoIntent.findUnique({ where: { omsIntentId: dc.omsIntentId }, select: { qty: true, vendorName: true, processName: true } });
  const id = randomUUID();
  const built = buildOmsEventBody(type, dc as unknown as DcForOms, intentRow, id);
  const body = built.ok && overrides ? { ...built.body, ...overrides } : built.ok ? built.body : null;
  await prisma.omsIntegrationEvent.create({
    data: built.ok
      ? { id, eventType: type, dcId: dc.id, omsIntentId: dc.omsIntentId, payload: body as Prisma.InputJsonValue, status: "PENDING" }
      : { id, eventType: type, dcId: dc.id, omsIntentId: dc.omsIntentId, payload: { [UNBUILT]: true } as Prisma.InputJsonValue, status: "FAILED", attempts: 1, lastError: built.error },
  });
  return { id, omsIntentId: dc.omsIntentId };
}

type SendResult = { ok: true } | { ok: false; error: string };

async function postToOms(path: string, body: unknown): Promise<SendResult> {
  const base = (process.env.OMS_API_URL || "").trim().replace(/\/+$/, "");
  const token = (process.env.OMS_API_TOKEN || "").trim();
  if (!base || !token) return { ok: false, error: "OMS_API_URL / OMS_API_TOKEN are not configured." };
  try {
    const res = await fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-dc-token": token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(OMS_SEND_TIMEOUT_MS),
      cache: "no-store",
    });
    if (res.ok) return { ok: true };
    let detail = "";
    try {
      detail = (await res.text()).replace(/\s+/g, " ").slice(0, 200);
    } catch {
      /* no body */
    }
    // OMS returns 409 (instead of a silent no-op) when a retry arrives after an earlier attempt already
    // landed on its side - e.g. the response to an earlier try timed out on our end after OMS had in fact
    // already applied it. The desired end state is already true, so this is a success, not a failure to
    // keep retrying forever.
    if (res.status === 409 && /already been fully received|already fully received/i.test(detail)) {
      return { ok: true };
    }
    return { ok: false, error: `OMS replied ${res.status}${detail ? `: ${detail}` : ""}` };
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "TimeoutError" || name === "AbortError") return { ok: false, error: `OMS did not answer within ${OMS_SEND_TIMEOUT_MS / 1000} s.` };
    return { ok: false, error: `Could not reach OMS: ${e instanceof Error ? e.message : "network error"}` };
  }
}

export interface FlushResult { sent: number; failed: number; waiting: number }

/**
 * Send every unsent event, oldest first, one request (omsIntentId) at a time. The first failure of a
 * request stops that request (its later events keep their order and wait). `force` ignores the backoff
 * timer (manual retry); automatic runs respect it.
 */
export async function flushOmsEvents(opts: { omsIntentId?: string; force?: boolean } = {}): Promise<FlushResult> {
  const result: FlushResult = { sent: 0, failed: 0, waiting: 0 };
  if (!isOmsSyncEnabled()) return result;
  const events = await prisma.omsIntegrationEvent.findMany({
    where: { status: { not: "SENT" }, ...(opts.omsIntentId ? { omsIntentId: opts.omsIntentId } : {}) },
    orderBy: { createdAt: "asc" },
    take: 500,
  });
  const blocked = new Set<string>();
  for (const ev of events) {
    if (blocked.has(ev.omsIntentId)) { result.waiting++; continue; }
    if (!opts.force && ev.nextAttemptAt && ev.nextAttemptAt > new Date()) { blocked.add(ev.omsIntentId); result.waiting++; continue; }

    let body = ev.payload as Record<string, unknown>;
    const dc = ev.dcId ? await prisma.deliveryChallan.findUnique({ where: { id: ev.dcId }, select: DC_FOR_OMS_SELECT }) : null;
    if (body && body[UNBUILT]) {
      // The body could not be built when the step happened (e.g. a quantity in KG). Try again from the DC as it is now.
      const intentRow = await prisma.omsWoIntent.findUnique({ where: { omsIntentId: ev.omsIntentId }, select: { qty: true, vendorName: true, processName: true } });
      const rebuilt = dc ? buildOmsEventBody(ev.eventType as OmsEventType, dc as unknown as DcForOms, intentRow, ev.id) : null;
      if (!rebuilt || !rebuilt.ok) {
        await prisma.omsIntegrationEvent.update({
          where: { id: ev.id },
          data: { attempts: { increment: 1 }, lastError: rebuilt ? rebuilt.error : "DC not found." },
        });
        blocked.add(ev.omsIntentId); result.failed++; continue;
      }
      body = rebuilt.body;
      await prisma.omsIntegrationEvent.update({ where: { id: ev.id }, data: { payload: body as Prisma.InputJsonValue } });
    }
    if (!dc) {
      await prisma.omsIntegrationEvent.update({ where: { id: ev.id }, data: { status: "FAILED", attempts: { increment: 1 }, lastError: "DC not found." } });
      blocked.add(ev.omsIntentId); result.failed++; continue;
    }

    const sent = await postToOms(omsEventPath(ev.eventType as OmsEventType, dc.dcNumber), body);
    if (sent.ok) {
      await prisma.omsIntegrationEvent.update({ where: { id: ev.id }, data: { status: "SENT", sentAt: new Date(), attempts: { increment: 1 }, lastError: null, nextAttemptAt: null } });
      result.sent++;
    } else {
      const attempts = ev.attempts + 1;
      await prisma.omsIntegrationEvent.update({
        where: { id: ev.id },
        data: { status: "FAILED", attempts, lastError: sent.error, nextAttemptAt: new Date(Date.now() + retryDelayMinutes(attempts) * 60_000) },
      });
      blocked.add(ev.omsIntentId); result.failed++;
    }
  }
  return result;
}

/** Run work after the response is sent (Next `after`); outside a request (tests, scripts) run it now. */
async function runAfterResponse(fn: () => Promise<unknown>): Promise<void> {
  const safe = async () => {
    try {
      await fn();
    } catch (e) {
      console.error("[oms-sync] background send failed:", e instanceof Error ? e.message : "error");
    }
  };
  try {
    after(safe);
  } catch {
    await safe();
  }
}

/**
 * The one call the DC actions make, AFTER their own success path. Never throws, does nothing unless
 * OMS_SYNC_ENABLED and the DC came from an OMS request.
 */
export async function emitOmsEvent(type: OmsEventType, dcId: string, overrides?: Record<string, unknown>): Promise<void> {
  try {
    if (!isOmsSyncEnabled()) return;
    const queued = await enqueueOmsEvent(type, dcId, overrides);
    if (!queued) return;
    await runAfterResponse(() => flushOmsEvents({ omsIntentId: queued.omsIntentId }));
  } catch (e) {
    console.error("[oms-sync] could not queue", type, e instanceof Error ? e.message : "error");
  }
}
