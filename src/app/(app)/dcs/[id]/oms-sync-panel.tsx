import { prisma } from "@/lib/db";
import { isOmsSyncEnabled, parseGateQuantityMismatch } from "@/services/oms-sync.service";
import { RetryOmsSyncButton } from "./retry-oms-sync-button";
import { ReconcileVendorTripButton } from "./reconcile-vendor-trip-button";
import { OmsSyncRefreshOnce } from "./oms-sync-refresh";

const LABEL: Record<string, string> = {
  "wo-intent-fulfilled": "DC created",
  "vendor-trips": "Security dispatch (out)",
  "security-return": "Security return (in)",
  returns: "Store verification",
};

const CHIP: Record<string, string> = {
  SENT: "bg-emerald-100 text-emerald-800",
  PENDING: "bg-amber-100 text-amber-800",
  FAILED: "bg-red-100 text-red-800",
};

/** Shows whether this DC's steps have reached OMS. Rendered only for a DC created from an OMS request. */
export async function OmsSyncPanel({ dcId, omsIntentId, isAdmin }: { dcId: string; omsIntentId: string; isAdmin: boolean }) {
  const [events, request, dc] = await Promise.all([
    prisma.omsIntegrationEvent.findMany({ where: { dcId }, orderBy: { createdAt: "asc" } }),
    prisma.omsWoIntent.findUnique({ where: { omsIntentId } }),
    prisma.deliveryChallan.findUnique({
      where: { id: dcId },
      select: { securityEnteredAt: true, omsMrbApplicable: true, omsMrbAppliedAt: true, omsScmApprovedAt: true, omsScmApprovedBy: true },
    }),
  ]);
  const unsent = events.filter((e) => e.status !== "SENT").length;
  const enabled = isOmsSyncEnabled();
  const justQueued = events.some((e) => e.status === "PENDING" && e.attempts === 0);

  return (
    <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-5 space-y-3" data-testid="oms-sync-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-200 pb-2">
        <h2 className="text-xs font-bold text-indigo-900 uppercase tracking-wider">OMS Sync (vendor dispatch)</h2>
        <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${unsent ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800"}`}>
          {!enabled ? "Sync switched off" : unsent ? `${unsent} step(s) not yet sent to OMS` : "Up to date with OMS"}
        </span>
      </div>
      <p className="text-[11px] text-slate-500 font-mono">OMS request {omsIntentId}</p>
      {request && (
        <p className="text-xs text-slate-700" data-testid="oms-request-summary">
          <span className="font-mono font-semibold">{request.woNumber}</span>
          {request.partNumber ? <> · <span className="font-mono">{request.partNumber}</span></> : null}
          {" · "}<strong>{request.qty.toLocaleString("en-IN")}</strong> pcs
          {request.heatNumbers.length ? <> · heat <span className="font-mono">{request.heatNumbers.join(", ")}</span></> : null}
          {" · "}will land at <strong>{request.targetReturnStage || "the gate SCM chose"}</strong>
        </p>
      )}
      {dc && (
        <ul className="flex flex-wrap gap-2 text-[11px]" data-testid="oms-states">
          <li className={`rounded-full px-2.5 py-0.5 font-semibold ${dc.securityEnteredAt ? "bg-violet-100 text-violet-800" : "bg-slate-100 text-slate-500"}`}>
            {dc.securityEnteredAt ? `Inside · ${dc.securityEnteredAt.toLocaleString("en-IN")}` : "Not inside yet"}
          </li>
          <li className="rounded-full bg-slate-100 px-2.5 py-0.5 font-semibold text-slate-700">
            {dc.omsMrbApplicable === true ? "Quality from OMS MRB" : dc.omsMrbApplicable === false ? "No MRB: manual Quality" : "OMS MRB: waiting"}
          </li>
          <li className={`rounded-full px-2.5 py-0.5 font-semibold ${dc.omsScmApprovedAt ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>
            {dc.omsScmApprovedAt ? `Approved by SCM in OMS · ${dc.omsScmApprovedBy || "SCM"}` : "SCM approval (OMS): waiting"}
          </li>
        </ul>
      )}
      {events.length === 0 ? (
        <p className="text-xs text-slate-600">Nothing has been sent to OMS for this DC yet.</p>
      ) : (
        <ul className="space-y-1.5 text-xs">
          {events.map((e) => {
            const gateQty = e.eventType === "vendor-trips" && e.status === "FAILED" ? parseGateQuantityMismatch(e.lastError) : null;
            return (
              <li key={e.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-indigo-100 pb-1">
                <span className="font-semibold text-slate-800">{LABEL[e.eventType] || e.eventType}</span>
                <span className="flex items-center gap-2">
                  <span className={`rounded px-2 py-0.5 text-[10px] font-bold ${CHIP[e.status] || ""}`}>{e.status}</span>
                  <span className="text-slate-500">
                    {e.sentAt ? `sent ${e.sentAt.toLocaleString("en-IN")}` : `${e.attempts} attempt(s)`}
                  </span>
                </span>
                {e.lastError && e.status !== "SENT" && <span className="w-full text-[11px] text-red-700">{e.lastError}</span>}
                {gateQty && isAdmin && enabled && (
                  <span className="w-full">
                    <ReconcileVendorTripButton dcId={dcId} eventId={e.id} gateQty={gateQty} />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {isAdmin && unsent > 0 && enabled && <RetryOmsSyncButton dcId={dcId} />}
      {justQueued && enabled && <OmsSyncRefreshOnce />}
    </div>
  );
}
