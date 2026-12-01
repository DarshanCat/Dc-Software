import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { PERMISSIONS } from "@/config/permissions";
import { notifyUsersWithPermission } from "@/server/notifications/service";
import { isValidOmsToken } from "@/services/oms-integration.service";
import { parseOmsIntentRequest } from "@/services/oms-sync.service";

/**
 * POST /api/integrations/oms/wo-intent
 *
 * OMS tells DC Software that SCM planned a vendor dispatch of a work order (action PLAN), or withdrew it
 * (action CANCEL). Server-to-server: authenticated with the shared secret in `x-oms-token`
 * (env OMS_INTEGRATION_TOKEN), like the read-only DC endpoint next to it. The token is never logged.
 *
 * PLAN   upsert by intent_id; re-sending while the request is still pending refreshes it; once a DC was
 *        created from it, or it was cancelled, a re-send changes nothing.
 * CANCEL marks a pending request cancelled; 409 once a DC exists for it.
 * Contract: dc-oms-integration-contract.md.
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const expected = process.env.OMS_INTEGRATION_TOKEN;
  if (!expected) {
    return NextResponse.json({ ok: false, error: "OMS integration not configured" }, { status: 503 });
  }
  if (!isValidOmsToken(req.headers.get("x-oms-token"), expected)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Body must be valid JSON." }, { status: 400 });
  }
  const parsed = parseOmsIntentRequest(json);
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  const v = parsed.value;

  try {
    const existing = await prisma.omsWoIntent.findUnique({ where: { omsIntentId: v.omsIntentId } });

    if (v.action === "CANCEL") {
      if (!existing) {
        // Cancel arrived before the plan (e.g. DC was unreachable): remember it so a late PLAN cannot revive it.
        const row = await prisma.omsWoIntent.create({
          data: { omsIntentId: v.omsIntentId, woNumber: v.woNumber, qty: v.qty, status: "CANCELLED" },
        });
        return NextResponse.json({ ok: true, id: row.id, status: "CANCELLED" });
      }
      if (existing.status === "FULFILLED") {
        return NextResponse.json({ ok: false, error: "A DC has already been created from this request; it cannot be cancelled here." }, { status: 409 });
      }
      if (existing.status !== "CANCELLED") {
        await prisma.omsWoIntent.update({ where: { id: existing.id }, data: { status: "CANCELLED" } });
      }
      return NextResponse.json({ ok: true, id: existing.id, status: "CANCELLED" });
    }

    // PLAN
    const data = {
      woNumber: v.woNumber, partNumber: v.partNumber, partDescription: v.partDescription, materialGrade: v.materialGrade,
      heatNumbers: v.heatNumbers, customerName: v.customerName, stage: v.stage, sourceState: v.sourceState, qty: v.qty,
      vendorName: v.vendorName, processName: v.processName, targetReturnStage: v.targetReturnStage,
      expectedReturnDate: v.expectedReturnDate, remarks: v.remarks, plannedBy: v.plannedBy, plannedAt: v.plannedAt,
    };
    if (existing) {
      if (existing.status === "CANCELLED") {
        return NextResponse.json({ ok: false, error: "This request was cancelled." }, { status: 409 });
      }
      if (existing.status === "PENDING") {
        await prisma.omsWoIntent.update({ where: { id: existing.id }, data });
      }
      return NextResponse.json({ ok: true, id: existing.id, status: existing.status });
    }

    const row = await prisma.omsWoIntent.create({ data: { omsIntentId: v.omsIntentId, ...data, status: "PENDING" } });
    try {
      // STORE_VERIFY is held by Stores (and Admin); DC_CREATE is also held by Production, Accounts and Management.
      await notifyUsersWithPermission(prisma, PERMISSIONS.STORE_VERIFY, {
        type: "OMS_VENDOR_REQUEST",
        title: `OMS: ${v.woNumber} to ${v.vendorName || "a vendor"}`,
        body: `SCM planned ${v.qty} pcs of ${v.woNumber}${v.processName ? ` for ${v.processName}` : ""}. Create the DC.`,
        entityType: "OmsWoIntent",
        entityId: row.id,
        targetUrl: "/dcs/oms-requests",
      });
    } catch {
      console.error("[oms-integration] request saved but the Stores notification failed");
    }
    return NextResponse.json({ ok: true, id: row.id, status: row.status });
  } catch {
    console.error("[oms-integration] failed to store the OMS request");
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
