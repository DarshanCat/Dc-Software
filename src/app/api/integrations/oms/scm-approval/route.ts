import { NextResponse, type NextRequest } from "next/server";
import { isValidOmsToken } from "@/services/oms-integration.service";
import { applyScmApproval, parseScmApproval } from "@/services/oms-quality.service";

/**
 * POST /api/integrations/oms/scm-approval
 *
 * SCM approved the DC in OMS; DC records who and when and lets it continue to its next step.
 * Server-to-server: shared secret in `x-oms-token` (env OMS_INTEGRATION_TOKEN), same as /wo-intent. Replaying an
 * event_id answers 200 {"ok":true,"duplicate":true}; an impossible state answers 409 with the reason.
 * Contract: dc-oms-integration-contract.md (VERSION 2).
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const expected = process.env.OMS_INTEGRATION_TOKEN;
  if (!expected) return NextResponse.json({ ok: false, error: "OMS integration not configured" }, { status: 503 });
  if (!isValidOmsToken(req.headers.get("x-oms-token"), expected)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Body must be valid JSON." }, { status: 400 });
  }
  const parsed = parseScmApproval(json);
  if (!parsed.ok) return NextResponse.json({ ok: false, error: parsed.error }, { status: 400 });
  try {
    const result = await applyScmApproval(parsed.value);
    return NextResponse.json(result.body, { status: result.status });
  } catch {
    console.error("[oms-integration] failed to apply scm-approval");
    return NextResponse.json({ ok: false, error: "Internal error" }, { status: 500 });
  }
}
