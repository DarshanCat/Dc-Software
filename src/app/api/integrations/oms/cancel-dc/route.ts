import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { isValidOmsToken } from "@/services/oms-integration.service";
import { cancelDcForOms, parseCancelDcRequest } from "@/services/oms-cancel-dc.service";

/**
 * POST /api/integrations/oms/cancel-dc
 *
 * OMS (SCM) cancelled a vendor trip that was linked to a DC made here, before anything came back. This removes
 * that DC, but only while it is DRAFT / PENDING_APPROVAL / APPROVED with no dispatch, security, store or receipt
 * entries; otherwise 409 and nothing changes (OMS then keeps the trip). Server-to-server, authenticated with
 * the shared secret in `x-oms-token`, like the other /api/integrations/oms routes. Idempotent: a repeat is a no-op.
 * Body: { intent_id, dc_number?, reason, cancelled_by?, event_id? }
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
  const parsed = parseCancelDcRequest(json);
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const r = await cancelDcForOms(prisma, parsed.value);
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error }, { status: r.status });
    return NextResponse.json({ ok: true, result: r.result, dc_number: r.dcNumber });
  } catch {
    console.error("[oms-integration] failed to cancel the DC for an OMS trip cancellation");
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
