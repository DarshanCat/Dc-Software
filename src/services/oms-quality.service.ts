/**
 * OMS -> DC messages of architecture v2 (contract: dc-oms-integration-contract.md, "VERSION 2").
 *
 *  mrb-result    OMS's Material Review Board reviewed the pieces Store received. applicable=true: DC fills the
 *                Quality stage with the numbers, automatically, by the same rules a Quality user is held to
 *                (server/dcs/quality-core.ts). applicable=false: no MRB for these pieces, Quality stays manual.
 *  scm-approval  SCM approved in OMS. DC records who and when; the step after Quality waits for it.
 *
 * Each message carries an event_id kept in a ledger, so a replay changes nothing. Impossible states answer
 * 409 with a clear message (OMS keeps the message and shows it).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PERMISSIONS } from "@/config/permissions";
import { writeAudit } from "@/server/audit";
import { notifyUsersWithPermission } from "@/server/notifications/service";
import {
  deriveQualityDecision, qualityHistoryReason, qualityUpdateData, validateQualityAgainstDc, validateQualityNotNegative,
} from "@/server/dcs/quality-core";

export const OMS_MRB_ACTOR = "OMS MRB (auto)";

export interface InboundResult { status: number; body: Record<string, unknown> }

function str(v: unknown, max = 200): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}

function isoDate(v: unknown): Date | null {
  const s = str(v, 40);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function wholeQty(v: unknown): number | null {
  if (typeof v !== "number" && typeof v !== "string") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 10_000_000 ? n : null;
}

interface Head { eventId: string; omsIntentId: string; dcNumber: string }

function parseHead(b: Record<string, unknown>): { ok: true; value: Head } | { ok: false; error: string } {
  const eventId = str(b.event_id, 100);
  const omsIntentId = str(b.intent_id, 100);
  const dcNumber = str(b.dc_number, 100);
  if (!eventId) return { ok: false, error: "event_id is required." };
  if (!omsIntentId) return { ok: false, error: "intent_id is required." };
  if (!dcNumber) return { ok: false, error: "dc_number is required." };
  return { ok: true, value: { eventId, omsIntentId, dcNumber } };
}

export interface ParsedMrbResult extends Head {
  applicable: boolean;
  goodQty: number;
  rejectedQty: number;
  scrapQty: number;
  reviewedAt: Date;
}

export function parseMrbResult(body: unknown): { ok: true; value: ParsedMrbResult } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const head = parseHead(b);
  if (!head.ok) return head;
  if (typeof b.applicable !== "boolean") return { ok: false, error: "applicable must be true or false." };
  const reviewedAt = isoDate(b.reviewed_at) ?? new Date();
  if (b.reviewed_at !== undefined && b.reviewed_at !== null && !isoDate(b.reviewed_at)) return { ok: false, error: "reviewed_at is not a valid date." };
  let good = 0, rejected = 0, scrap = 0;
  if (b.applicable) {
    const g = wholeQty(b.good_qty), r = wholeQty(b.rejected_qty ?? 0), s = wholeQty(b.scrap_qty ?? 0);
    if (g === null || r === null || s === null) return { ok: false, error: "good_qty, rejected_qty and scrap_qty must be whole numbers, zero or more." };
    good = g; rejected = r; scrap = s;
  }
  return { ok: true, value: { ...head.value, applicable: b.applicable, goodQty: good, rejectedQty: rejected, scrapQty: scrap, reviewedAt } };
}

export interface ParsedScmApproval extends Head { approvedBy: string; approvedAt: Date }

export function parseScmApproval(body: unknown): { ok: true; value: ParsedScmApproval } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Body must be a JSON object." };
  const b = body as Record<string, unknown>;
  const head = parseHead(b);
  if (!head.ok) return head;
  const approvedBy = str(b.approved_by, 200);
  if (!approvedBy) return { ok: false, error: "approved_by is required." };
  if (b.approved_at !== undefined && b.approved_at !== null && !isoDate(b.approved_at)) return { ok: false, error: "approved_at is not a valid date." };
  return { ok: true, value: { ...head.value, approvedBy, approvedAt: isoDate(b.approved_at) ?? new Date() } };
}

const DUPLICATE: InboundResult = { status: 200, body: { ok: true, duplicate: true } };
const conflict = (error: string): InboundResult => ({ status: 409, body: { ok: false, error } });

/** The DC this message is about, or the answer to give instead. */
async function findLinkedDc(head: Head): Promise<{ dc: NonNullable<Awaited<ReturnType<typeof loadDc>>> } | { result: InboundResult }> {
  const dc = await loadDc(head.dcNumber);
  if (!dc) return { result: { status: 404, body: { ok: false, error: `DC ${head.dcNumber} was not found.` } } };
  if (dc.omsIntentId !== head.omsIntentId) {
    return { result: conflict(`DC ${head.dcNumber} does not belong to OMS request ${head.omsIntentId}.`) };
  }
  return { dc };
}

function loadDc(dcNumber: string) {
  return prisma.deliveryChallan.findUnique({ where: { dcNumber } });
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

export async function applyMrbResult(p: ParsedMrbResult): Promise<InboundResult> {
  if (await prisma.omsInboundEvent.findUnique({ where: { eventId: p.eventId } })) return DUPLICATE;
  const found = await findLinkedDc(p);
  if ("result" in found) return found.result;
  const dc = found.dc;

  if (!dc.storeVerifiedAt) return conflict(`DC ${dc.dcNumber} has not been verified by Store yet, so the MRB result cannot be applied.`);
  if (dc.omsMrbApplicable !== null && dc.omsMrbApplicable !== undefined) {
    return conflict(`An MRB result was already applied to DC ${dc.dcNumber}.`);
  }

  const now = new Date();
  // Built only where it is used, inside the same transaction as the DC change.
  const ledger = () => prisma.omsInboundEvent.create({ data: { eventId: p.eventId, eventType: "mrb-result", omsIntentId: p.omsIntentId, dcNumber: dc.dcNumber } });

  try {
    if (!p.applicable) {
      // No MRB for these pieces (they came back as completed stock): Quality stays manual, as today.
      await prisma.$transaction([
        prisma.deliveryChallan.update({ where: { id: dc.id }, data: { omsMrbApplicable: false, omsMrbAppliedAt: now } }),
        ledger(),
      ]);
      await writeAudit(prisma, {
        userId: null, action: "OMS_MRB_NOT_APPLICABLE", module: "DeliveryChallan", entityType: "DeliveryChallan", entityId: dc.id,
        reason: `OMS: no MRB applies to DC ${dc.dcNumber}; Quality is entered manually.`,
      });
      return { status: 200, body: { ok: true, applicable: false } };
    }

    const nums = { goodQty: p.goodQty, rejectionQty: p.rejectedQty, scrapQty: p.scrapQty };
    const notNegative = validateQualityNotNegative(nums);
    if (notNegative) return { status: 400, body: { ok: false, error: notNegative } };
    const rule = validateQualityAgainstDc(dc, nums);
    if (rule) return conflict(`The OMS MRB numbers cannot be applied to DC ${dc.dcNumber}: ${rule}`);

    const decision = deriveQualityDecision(nums);
    const input = { ...nums, qualityDecision: decision, inspectionRemarks: `Filled automatically from the OMS MRB (reviewed ${p.reviewedAt.toISOString()}).` };
    await prisma.$transaction([
      prisma.deliveryChallan.update({
        where: { id: dc.id },
        data: { ...qualityUpdateData(dc, input, { inspectedBy: OMS_MRB_ACTOR, now }), omsMrbApplicable: true, omsMrbAppliedAt: now },
      }),
      prisma.statusHistory.create({
        data: { dcId: dc.id, fromStatus: dc.status, toStatus: "QUALITY_COMPLETED", changedBy: OMS_MRB_ACTOR, reason: `${qualityHistoryReason(input)} [from OMS MRB (auto)]` },
      }),
      ledger(),
    ]);
    await writeAudit(prisma, {
      userId: null, action: "QUALITY_FILLED_FROM_OMS_MRB", module: "DeliveryChallan", entityType: "DeliveryChallan", entityId: dc.id,
      newValue: { goodQty: p.goodQty, rejectionQty: p.rejectedQty, scrapQty: p.scrapQty, qualityDecision: decision, actor: OMS_MRB_ACTOR },
      reason: `Quality filled automatically from the OMS MRB for DC ${dc.dcNumber} (Good ${p.goodQty}, Reject ${p.rejectedQty}, Scrap ${p.scrapQty}).`,
    });
    return { status: 200, body: { ok: true, applicable: true, status: "QUALITY_COMPLETED", decision } };
  } catch (e) {
    if (isUniqueViolation(e)) return DUPLICATE;
    throw e;
  }
}

export async function applyScmApproval(p: ParsedScmApproval): Promise<InboundResult> {
  if (await prisma.omsInboundEvent.findUnique({ where: { eventId: p.eventId } })) return DUPLICATE;
  const found = await findLinkedDc(p);
  if ("result" in found) return found.result;
  const dc = found.dc;

  if (!dc.storeVerifiedAt) return conflict(`DC ${dc.dcNumber} has not been verified by Store yet, so SCM approval cannot be recorded.`);
  if (dc.omsScmApprovedAt) return { status: 200, body: { ok: true, duplicate: true, already: true } };

  try {
    await prisma.$transaction([
      prisma.deliveryChallan.update({ where: { id: dc.id }, data: { omsScmApprovedAt: p.approvedAt, omsScmApprovedBy: p.approvedBy } }),
      prisma.omsInboundEvent.create({ data: { eventId: p.eventId, eventType: "scm-approval", omsIntentId: p.omsIntentId, dcNumber: dc.dcNumber } }),
    ]);
  } catch (e) {
    if (isUniqueViolation(e)) return DUPLICATE;
    throw e;
  }
  await writeAudit(prisma, {
    userId: null, action: "SCM_APPROVED_IN_OMS", module: "DeliveryChallan", entityType: "DeliveryChallan", entityId: dc.id,
    reason: `Approved by SCM in OMS: ${p.approvedBy} (${p.approvedAt.toISOString()}).`,
  });
  if (dc.status === "QUALITY_COMPLETED") {
    try {
      await notifyUsersWithPermission(prisma, PERMISSIONS.MANAGER_FINAL_APPROVE, {
        type: "DC_STATUS",
        title: `SCM approved - DC ${dc.dcNumber}`,
        body: `SCM approved DC ${dc.dcNumber} in OMS. Manager approval pending.`,
        entityType: "DeliveryChallan", entityId: dc.id, targetUrl: `/dcs/${dc.id}`,
      });
    } catch {
      console.error("[oms-integration] SCM approval saved but the manager notification failed");
    }
  }
  return { status: 200, body: { ok: true } };
}
