import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { isValidOmsToken } from "@/services/oms-integration.service";
import { flushOmsEvents, isOmsSyncEnabled } from "@/services/oms-sync.service";

/**
 * POST /api/integrations/oms/retry   body (optional): { "intent_id": "..." }
 *
 * Re-sends every OMS event that has not gone through yet (oldest first, one request at a time, a failure
 * stops that request). Same shared-secret auth as the other OMS routes (`x-oms-token`), so a scheduler or
 * an operator can call it. Admins also have a "Retry sync" button on the DC page.
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const expected = process.env.OMS_INTEGRATION_TOKEN;
  if (!expected) return NextResponse.json({ ok: false, error: "OMS integration not configured" }, { status: 503 });
  if (!isValidOmsToken(req.headers.get("x-oms-token"), expected)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  if (!isOmsSyncEnabled()) {
    return NextResponse.json({ ok: false, error: "OMS sync is switched off (OMS_SYNC_ENABLED)." }, { status: 409 });
  }
  let omsIntentId: string | undefined;
  try {
    const body = await req.json();
    if (body && typeof body.intent_id === "string" && body.intent_id.trim()) omsIntentId = body.intent_id.trim();
  } catch {
    /* no body: retry everything */
  }
  try {
    const result = await flushOmsEvents({ omsIntentId, force: true });
    const unsent = await prisma.omsIntegrationEvent.count({ where: { status: { not: "SENT" } } });
    return NextResponse.json({ ok: true, ...result, unsent });
  } catch {
    console.error("[oms-integration] retry failed");
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
