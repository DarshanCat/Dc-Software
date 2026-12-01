import Link from "next/link";
import { prisma } from "@/lib/db";
import { requireUser } from "@/server/session";
import { hasPermission } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { isOmsSyncEnabled } from "@/services/oms-sync.service";

export const dynamic = "force-dynamic";

const dmy = (d: Date | null) => (d ? d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");

/** Vendor dispatches SCM planned in OMS, waiting for Stores to create the DC. */
export default async function OmsRequestsPage() {
  const user = await requireUser();
  const canCreate = await hasPermission(user.id, PERMISSIONS.DC_CREATE);
  if (!canCreate) {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
        You do not have permission to create Delivery Challans.
      </div>
    );
  }

  const [pending, recent] = await Promise.all([
    prisma.omsWoIntent.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" } }),
    prisma.omsWoIntent.findMany({ where: { status: { not: "PENDING" } }, orderBy: { updatedAt: "desc" }, take: 20 }),
  ]);
  const syncOn = isOmsSyncEnabled();

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight text-slate-900">OMS Vendor Requests</h1>
        <p className="text-sm text-slate-500">
          Work orders SCM has planned to send to a vendor. Click <strong>Create DC</strong>: the work order details are filled in for you.
        </p>
      </div>

      {!syncOn && (
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
          OMS sync is switched off here, so a DC created from a request will not report its steps back to OMS.
        </div>
      )}

      <div className="rounded-lg border border-slate-200 bg-white shadow-sm" data-testid="oms-pending">
        <h2 className="border-b border-slate-200 px-4 py-3 text-xs font-bold uppercase tracking-wider text-slate-700">
          Waiting for a DC ({pending.length})
        </h2>
        {pending.length === 0 ? (
          <p className="p-4 text-sm text-slate-500">No pending requests.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-xs">
              <thead>
                <tr className="text-left uppercase tracking-wider text-slate-500">
                  <th className="px-4 py-2">Work order</th>
                  <th className="px-4 py-2">Part</th>
                  <th className="px-4 py-2 text-right">Pieces</th>
                  <th className="px-4 py-2">Heat</th>
                  <th className="px-4 py-2">Vendor / process</th>
                  <th className="px-4 py-2">Receive gate</th>
                  <th className="px-4 py-2">Planned</th>
                  <th className="px-4 py-2" />
                </tr>
              </thead>
              <tbody>
                {pending.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100">
                    <td className="px-4 py-2 font-mono font-semibold text-slate-900">{r.woNumber}</td>
                    <td className="px-4 py-2 font-mono">{r.partNumber || "—"}</td>
                    <td className="px-4 py-2 text-right font-semibold">{r.qty.toLocaleString("en-IN")}</td>
                    <td className="px-4 py-2 font-mono">{r.heatNumbers.length ? r.heatNumbers.join(", ") : "—"}</td>
                    <td className="px-4 py-2">
                      {r.vendorName || <span className="text-slate-400">Stores choose</span>}
                      {r.processName && <span className="block text-[11px] text-slate-500">{r.processName}</span>}
                    </td>
                    <td className="px-4 py-2">{r.targetReturnStage || "—"}</td>
                    <td className="px-4 py-2 text-slate-500">
                      {dmy(r.plannedAt || r.createdAt)}
                      {r.plannedBy && <span className="block text-[11px]">{r.plannedBy}</span>}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-right">
                      <Link
                        href={`/dcs/new?oms=${r.id}`}
                        className="inline-block whitespace-nowrap rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                      >
                        Create DC
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {recent.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 shadow-sm">
          <h2 className="border-b border-slate-200 px-4 py-3 text-xs font-bold uppercase tracking-wider text-slate-700">Recent</h2>
          <ul className="divide-y divide-slate-100 text-xs">
            {recent.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
                <span>
                  <span className="font-mono font-semibold">{r.woNumber}</span> · {r.qty.toLocaleString("en-IN")} pcs · {r.vendorName || "—"}
                </span>
                <span className="flex items-center gap-3">
                  <span className={`rounded px-2 py-0.5 text-[10px] font-bold ${r.status === "FULFILLED" ? "bg-emerald-100 text-emerald-800" : "bg-slate-200 text-slate-700"}`}>
                    {r.status}
                  </span>
                  {r.dcId && <Link href={`/dcs/${r.dcId}`} className="font-semibold text-blue-700 hover:underline">Open DC</Link>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
