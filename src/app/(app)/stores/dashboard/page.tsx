import Link from "next/link";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { filterDcDataForRole } from "@/server/dcs/sanitizer";
import { getAllDcsForStores } from "@/server/dcs/queries";

export const dynamic = "force-dynamic";

const MY_DC_STATUS_COLORS: Record<string, string> = {
  DRAFT: "bg-slate-100 text-slate-600",
  PENDING_APPROVAL: "bg-amber-100 text-amber-700",
  APPROVED: "bg-blue-100 text-blue-700",
  DISPATCHED: "bg-indigo-100 text-indigo-700",
  AT_VENDOR: "bg-purple-100 text-purple-700",
  SECURITY_RETURNED: "bg-amber-100 text-amber-900",
  PARTIALLY_RECEIVED: "bg-orange-100 text-orange-900",
  STORE_VERIFIED: "bg-cyan-100 text-cyan-900",
  QUALITY_COMPLETED: "bg-purple-100 text-purple-900",
  APPROVED_FOR_PAYMENT: "bg-emerald-100 text-emerald-900",
  CLOSED: "bg-slate-200 text-slate-800",
  CANCELLED: "bg-red-100 text-red-700",
};

export default async function StoreDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{
    dcDateFrom?: string;
    dcDateTo?: string;
    materialType?: string;
    status?: string;
    search?: string;
  }>;
}) {
  const user = await getSessionUser();
  const userRole = user?.roleKeys?.[0] || "STORES";
  const { dcDateFrom, dcDateTo, materialType, status: allDcsStatus, search } = await searchParams;

  const [storeVerifyQueueRaw, pendingApprovalRaw, draftDcsRaw, allDcsResult] = await Promise.all([
    prisma.deliveryChallan.findMany({
      where: { status: { in: ["SECURITY_RETURNED", "PARTIALLY_RECEIVED"] } },
      include: { vendor: true, process: true },
      orderBy: { updatedAt: "desc" },
    }),
    prisma.deliveryChallan.findMany({
      where: { status: "PENDING_APPROVAL" },
      include: { vendor: true, process: true },
      orderBy: { updatedAt: "desc" },
    }),
    prisma.deliveryChallan.findMany({
      where: { status: "DRAFT" },
      include: { vendor: true, process: true },
      orderBy: { updatedAt: "desc" },
    }),
    // Every Delivery Challan in the system, regardless of who created it -
    // Stores must be able to see all DCs, not only the ones it personally
    // created. Creator attribution (createdByName) is preserved, and
    // server-side filters (date range, Material Type, status, search) scope
    // the result set, never the browser.
    getAllDcsForStores({ dcDateFrom, dcDateTo, materialType, status: allDcsStatus, search }, userRole),
  ]);

  const storeVerifyQueue = storeVerifyQueueRaw.map((dc) => filterDcDataForRole(dc, userRole));
  const pendingApproval = pendingApprovalRaw.map((dc) => filterDcDataForRole(dc, userRole));
  const draftDcs = draftDcsRaw.map((dc) => filterDcDataForRole(dc, userRole));
  const allDcs = allDcsResult.dcs;

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between border-b border-slate-200 pb-4 gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Store DC Operations Portal</h1>
          <p className="text-xs text-slate-500">
            Create DCs, verify material returns independently, and manage inventory receipts.
          </p>
        </div>
        <Link
          href="/dcs/new"
          className="inline-flex items-center justify-center rounded-md bg-blue-700 px-4 py-2 text-xs font-bold text-white hover:bg-blue-800 shadow-sm"
        >
          + Create New Delivery Challan
        </Link>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="rounded-lg border border-cyan-200 bg-cyan-50/50 p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-cyan-800">1. Store Verification Queue</p>
          <p className="mt-2 text-3xl font-extrabold text-cyan-950">{storeVerifyQueue.length}</p>
          <p className="mt-1 text-[11px] text-cyan-700">Status: SECURITY_RETURNED / PARTIALLY_RECEIVED</p>
        </div>

        <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-800">2. Pending Approval</p>
          <p className="mt-2 text-3xl font-extrabold text-amber-950">{pendingApproval.length}</p>
          <p className="mt-1 text-[11px] text-amber-700">Status: PENDING_APPROVAL</p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-700">3. Draft DCs</p>
          <p className="mt-2 text-3xl font-extrabold text-slate-900">{draftDcs.length}</p>
          <p className="mt-1 text-[11px] text-slate-500">Status: DRAFT</p>
        </div>
      </div>

      {/* Queue 1: Store Verification Queue */}
      <div className="rounded-lg border border-slate-200 bg-white overflow-hidden shadow-sm">
        <div className="bg-cyan-900 px-4 py-3 text-white flex items-center justify-between">
          <h2 className="text-sm font-bold uppercase tracking-wider">Store Material Verification Queue</h2>
          <span className="rounded bg-cyan-800 px-2 py-0.5 text-xs font-semibold">{storeVerifyQueue.length} Pending</span>
        </div>
        <table className="w-full text-left text-xs">
          <thead className="bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-600 border-b border-slate-200">
            <tr>
              <th className="px-4 py-2.5">DC Number</th>
              <th className="px-4 py-2.5">DC Date</th>
              <th className="px-4 py-2.5">Vendor</th>
              <th className="px-4 py-2.5">Part Number</th>
              <th className="px-4 py-2.5 text-right">Expected FG Qty</th>
              <th className="px-4 py-2.5 text-right">Received So Far</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5 text-center">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {storeVerifyQueue.length === 0 ? (
              <tr>
                <td colSpan={7} className="p-6 text-center text-slate-400 italic">No returned DCs awaiting store verification.</td>
              </tr>
            ) : (
              storeVerifyQueue.map((dc) => (
                <tr key={dc.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3 font-mono font-bold text-slate-900">{dc.dcNumber}</td>
                  <td className="px-4 py-3 text-slate-600">{dc.dcDate.toLocaleDateString()}</td>
                  <td className="px-4 py-3 font-semibold text-slate-800">{dc.vendor?.vendorName}</td>
                  <td className="px-4 py-3 font-mono text-slate-800">{dc.partNumber || "—"}</td>
                  <td className="px-4 py-3 text-right font-mono font-semibold">
                    {dc.returnFgQuantity != null ? Number(dc.returnFgQuantity).toFixed(3) : "—"}
                  </td>
                  <td className="px-4 py-3 text-right font-mono font-semibold">
                    {dc.storeReceivedQty != null ? Number(dc.storeReceivedQty).toFixed(3) : "—"}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${MY_DC_STATUS_COLORS[dc.status] ?? "bg-slate-100 text-slate-600"}`}>
                      {dc.status.replace(/_/g, " ")}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <Link
                      href={`/dcs/${dc.id}`}
                      className="inline-block rounded bg-cyan-700 px-3 py-1 text-xs font-bold text-white hover:bg-cyan-800"
                    >
                      {dc.status === "PARTIALLY_RECEIVED" ? "Record Remaining" : "Store Verify"}
                    </Link>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* All DCs: every Delivery Challan in the system, regardless of creator */}
      <div className="rounded-lg border border-slate-200 bg-white overflow-hidden shadow-sm">
        <div className="bg-slate-900 px-4 py-3 text-white flex items-center justify-between">
          <h2 className="text-sm font-bold uppercase tracking-wider">All Delivery Challans</h2>
          <span className="rounded bg-slate-700 px-2 py-0.5 text-xs font-semibold">{allDcs.length} DC(s)</span>
        </div>

        <form className="flex flex-wrap items-end gap-3 border-b border-slate-200 bg-slate-50 p-4" action="/stores/dashboard">
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">DC Date From</label>
            <input
              type="date"
              name="dcDateFrom"
              defaultValue={dcDateFrom ?? ""}
              className="h-9 rounded-md border border-slate-300 px-2 text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">DC Date To</label>
            <input
              type="date"
              name="dcDateTo"
              defaultValue={dcDateTo ?? ""}
              className="h-9 rounded-md border border-slate-300 px-2 text-sm"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">Material Type</label>
            <select name="materialType" defaultValue={materialType ?? ""} className="h-9 rounded-md border border-slate-300 px-2 text-sm">
              <option value="">All</option>
              <option value="PRODUCTION">Production</option>
              <option value="CONVERSION">Conversion</option>
              <option value="CONTINUOUS_CASTING">Continuous Casting</option>
              <option value="REWORK">Rework</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">Status</label>
            <select name="status" defaultValue={allDcsStatus ?? ""} className="h-9 rounded-md border border-slate-300 px-2 text-sm">
              <option value="">All</option>
              {Object.keys(MY_DC_STATUS_COLORS).map((s) => (
                <option key={s} value={s}>{s.replace(/_/g, " ")}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-slate-700">DC No / WO / Part No</label>
            <input
              type="text"
              name="search"
              defaultValue={search ?? ""}
              placeholder="Search..."
              className="h-9 rounded-md border border-slate-300 px-2 text-sm"
            />
          </div>
          <button type="submit" className="h-9 rounded-md bg-slate-900 px-4 text-sm font-semibold text-white">
            Search
          </button>
          <a href="/stores/dashboard" className="h-9 rounded-md border border-slate-300 px-4 text-sm font-semibold text-slate-700 flex items-center">
            Clear
          </a>
          {allDcsResult.error && (
            <p className="w-full text-xs font-medium text-red-600">{allDcsResult.error} No results are shown below.</p>
          )}
        </form>

        <table className="w-full text-left text-xs">
          <thead className="bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-600 border-b border-slate-200">
            <tr>
              <th className="px-4 py-2.5">DC Number</th>
              <th className="px-4 py-2.5">DC Date</th>
              <th className="px-4 py-2.5">Created By</th>
              <th className="px-4 py-2.5">Vendor</th>
              <th className="px-4 py-2.5">WO ID</th>
              <th className="px-4 py-2.5">Part Number</th>
              <th className="px-4 py-2.5">Material Type</th>
              <th className="px-4 py-2.5 text-right">RM Qty</th>
              <th className="px-4 py-2.5 text-right">Expected FG Qty</th>
              <th className="px-4 py-2.5">Status</th>
              <th className="px-4 py-2.5 text-center">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {allDcs.length === 0 ? (
              <tr>
                <td colSpan={11} className="p-6 text-center text-slate-400 italic">No Delivery Challans match the current filters.</td>
              </tr>
            ) : (
              allDcs.map((dc) => (
                <tr key={dc.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3 font-mono font-bold text-slate-900">{dc.dcNumber}</td>
                  <td className="px-4 py-3 text-slate-600">{dc.dcDate.toLocaleDateString()}</td>
                  <td className="px-4 py-3 font-semibold text-slate-800">{dc.createdByName}</td>
                  <td className="px-4 py-3 font-semibold text-slate-800">{dc.vendor?.vendorName || dc.supplierNameSnapshot || "—"}</td>
                  <td className="px-4 py-3 font-mono text-slate-800">{dc.woNumber || "—"}</td>
                  <td className="px-4 py-3 font-mono text-slate-800">{dc.partNumberSnapshot || dc.partNumber || "—"}</td>
                  <td className="px-4 py-3 text-slate-800">
                    {dc.materialType === "CONTINUOUS_CASTING"
                      ? "Continuous Casting"
                      : dc.materialType === "PRODUCTION"
                      ? "Production"
                      : dc.materialType === "CONVERSION"
                      ? "Conversion"
                      : dc.materialType === "REWORK"
                      ? "Rework"
                      : "—"}
                  </td>
                  <td className="px-4 py-3 text-right font-mono font-semibold">
                    {dc.rmQuantity != null ? Number(dc.rmQuantity).toFixed(3) : "0.000"} {dc.rmUom || "NOS"}
                  </td>
                  <td className="px-4 py-3 text-right font-mono font-semibold">
                    {dc.returnFgQuantity != null ? Number(dc.returnFgQuantity).toFixed(3) : "0.000"} {dc.fgUom || "NOS"}
                  </td>
                  <td className="px-4 py-3">
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${MY_DC_STATUS_COLORS[dc.status] ?? "bg-slate-100 text-slate-600"}`}>
                      {dc.status.replace(/_/g, " ")}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-center">
                    <Link
                      href={`/dcs/${dc.id}`}
                      className="inline-block rounded bg-slate-800 px-3 py-1 text-xs font-bold text-white hover:bg-slate-900"
                    >
                      View
                    </Link>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
