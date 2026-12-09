import Link from "next/link";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { hasPermission } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { filterDcDataForRole } from "@/server/dcs/sanitizer";
import { getVendorScope } from "@/server/dcs/vendor-scope";
import { ROLE_ALLOWED_STATUSES } from "@/config/dc-visibility";
import { buildDcDateRange } from "@/lib/dc-date";
import { Button } from "@/components/ui/button";
import { DcListRowActions } from "./dc-list-actions";
import { formatQuantity } from "@/lib/quantity-format";

export const dynamic = "force-dynamic";

const STATUS_COLORS: Record<string, string> = {
  DRAFT: "bg-slate-100 text-slate-600 border-slate-300",
  PENDING_APPROVAL: "bg-amber-100 text-amber-800 border-amber-300",
  APPROVED: "bg-blue-100 text-blue-800 border-blue-300",
  DISPATCHED: "bg-indigo-100 text-indigo-800 border-indigo-300",
  AT_VENDOR: "bg-purple-100 text-purple-800 border-purple-300",
  SECURITY_PARTIALLY_RETURNED: "bg-violet-100 text-violet-900 border-violet-400",
  SECURITY_RETURNED: "bg-amber-100 text-amber-900 border-amber-400",
  PARTIALLY_RECEIVED: "bg-orange-100 text-orange-900 border-orange-400",
  STORE_VERIFIED: "bg-cyan-100 text-cyan-900 border-cyan-400",
  CUSTODIAN_VERIFIED: "bg-sky-100 text-sky-900 border-sky-400",
  QUALITY_COMPLETED: "bg-purple-100 text-purple-900 border-purple-400",
  FINAL_APPROVED: "bg-teal-100 text-teal-900 border-teal-400",
  APPROVED_FOR_PAYMENT: "bg-emerald-100 text-emerald-900 border-emerald-400",
  CLOSED: "bg-slate-200 text-slate-800 border-slate-400",
  CANCELLED: "bg-red-100 text-red-700 border-red-300",
};

const OUT_STATUSES = ["APPROVED", "DISPATCHED", "AT_VENDOR", "SECURITY_PARTIALLY_RETURNED", "OUTWARD_CREATED", "MATERIAL_OUT"];
const INWARD_STATUSES = [
  "SECURITY_RETURNED",
  "PARTIALLY_RECEIVED",
  "INWARD_RECEIVED",
  "STORE_VERIFIED",
  "CUSTODIAN_VERIFIED",
  "QUALITY_COMPLETED",
  "FINAL_APPROVED",
  "APPROVED_FOR_PAYMENT",
  "CLOSED",
];

interface SearchParamsProps {
  status?: string;
  overdue?: string;
  flow?: string;
  materialType?: string;
  materialCategory?: string;
  processId?: string;
  woNumber?: string;
  partNumber?: string;
  dcDateFrom?: string;
  dcDateTo?: string;
  dateFrom?: string;
  dateTo?: string;
  q?: string;
}

export default async function DcsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsProps>;
}) {
  const params = await searchParams;
  const {
    status,
    overdue,
    flow = "ALL",
    materialType,
    materialCategory,
    processId,
    woNumber,
    partNumber,
    q,
  } = params;

  const dateFrom = params.dcDateFrom || params.dateFrom;
  const dateTo = params.dcDateTo || params.dateTo;
  const rawMaterialType = (materialType || materialCategory || "ALL").toUpperCase();

  const user = await getSessionUser();
  const canCreate = user ? await hasPermission(user.id, PERMISSIONS.DC_CREATE) : false;
  const userRole = user?.roleKeys?.[0] || "GUEST";
  const roleKeys = user?.roleKeys || [];
  const isAdmin = roleKeys.includes("ADMIN");

  const dateRange = buildDcDateRange(dateFrom, dateTo);
  const dcDateCondition = dateRange.error ? { gte: new Date(8640000000000000) } : dateRange.where;

  const where: Record<string, any> = {
    ...getVendorScope(user),
    ...(dcDateCondition ? { dcDate: dcDateCondition } : {}),
  };

  // Base role permission status filtering
  if (!isAdmin) {
    let allowed: string[] = [];
    for (const r of roleKeys) {
      if (ROLE_ALLOWED_STATUSES[r]) {
        allowed = [...allowed, ...ROLE_ALLOWED_STATUSES[r]];
      }
    }
    if (allowed.length > 0) {
      const uniqueAllowed = [...new Set(allowed)];
      if (status && uniqueAllowed.includes(status)) {
        where.status = status;
      } else {
        where.status = { in: uniqueAllowed };
      }
    }
  } else if (status) {
    where.status = status;
  }

  // Material Flow Filter: OUT vs INWARD
  const upperFlow = (flow || "ALL").toUpperCase();
  if (upperFlow === "OUT") {
    if (where.status && typeof where.status === "object" && Array.isArray(where.status.in)) {
      where.status.in = where.status.in.filter((s: string) => OUT_STATUSES.includes(s));
    } else if (typeof where.status === "string") {
      if (!OUT_STATUSES.includes(where.status)) {
        where.status = "__NO_MATCH__";
      }
    } else {
      where.status = { in: OUT_STATUSES };
    }
  } else if (upperFlow === "INWARD") {
    if (where.status && typeof where.status === "object" && Array.isArray(where.status.in)) {
      where.status.in = where.status.in.filter((s: string) => INWARD_STATUSES.includes(s));
    } else if (typeof where.status === "string") {
      if (!INWARD_STATUSES.includes(where.status)) {
        where.status = "__NO_MATCH__";
      }
    } else {
      where.status = { in: INWARD_STATUSES };
    }
  }

  // Material Type / Category Filter
  if (rawMaterialType === "PRODUCTION" || rawMaterialType === "CONVERSION") {
    where.OR = [
      { materialType: rawMaterialType },
      { materialCategory: rawMaterialType },
    ];
  } else if (rawMaterialType === "CONTINUOUS_CASTING" || rawMaterialType === "REWORK") {
    where.OR = [
      { materialType: rawMaterialType },
      { materialCategory: rawMaterialType },
    ];
  }

  // Job Work Standard (Process) Filter
  if (processId && processId !== "ALL") {
    where.processId = processId;
  }

  // WO Number Filter
  if (woNumber && woNumber.trim()) {
    where.woNumber = { contains: woNumber.trim(), mode: "insensitive" };
  }

  // Part Number Filter
  if (partNumber && partNumber.trim()) {
    const pTerm = partNumber.trim();
    const partFilter = {
      OR: [
        { partNumber: { contains: pTerm, mode: "insensitive" } },
        { partNumberSnapshot: { contains: pTerm, mode: "insensitive" } },
      ],
    };
    if (where.AND) {
      where.AND.push(partFilter);
    } else if (where.OR) {
      where.AND = [{ OR: where.OR }, partFilter];
      delete where.OR;
    } else {
      where.AND = [partFilter];
    }
  }

  // General Search Filter
  if (q && q.trim()) {
    const term = q.trim();
    const searchConditions = [
      { dcNumber: { contains: term, mode: "insensitive" } },
      { woNumber: { contains: term, mode: "insensitive" } },
      { partNumber: { contains: term, mode: "insensitive" } },
      { supplierNameSnapshot: { contains: term, mode: "insensitive" } },
      { vendor: { vendorName: { contains: term, mode: "insensitive" } } },
    ];
    if (where.OR) {
      where.AND = [{ OR: where.OR }, { OR: searchConditions }];
      delete where.OR;
    } else {
      where.OR = searchConditions;
    }
  }

  if (overdue === "1") {
    where.expectedReturnDate = { lt: new Date() };
    where.status = { notIn: ["CLOSED", "CANCELLED", "RECONCILED"] };
  }

  const [rawDcs, processes] = await Promise.all([
    prisma.deliveryChallan.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { vendor: true, process: true },
      take: 200,
    }),
    prisma.process.findMany({
      where: { active: true },
      select: { id: true, name: true, code: true },
      orderBy: { name: "asc" },
    }),
  ]);

  // Role sanitized DCs
  const dcs = rawDcs.map((dc) => filterDcDataForRole(dc, userRole));

  // Compute summary KPI counts over currently retrieved records
  const totalCount = dcs.length;
  const outCount = dcs.filter((d) => OUT_STATUSES.includes(d.status)).length;
  const inwardCount = dcs.filter((d) => INWARD_STATUSES.includes(d.status)).length;
  const productionCount = dcs.filter((d) => d.materialType === "PRODUCTION" || (!d.materialType && (!d.materialCategory || d.materialCategory === "PRODUCTION"))).length;
  const conversionCount = dcs.filter((d) => d.materialType === "CONVERSION" || d.materialCategory === "CONVERSION").length;
  const continuousCastingCount = dcs.filter((d) => d.materialType === "CONTINUOUS_CASTING" || d.materialCategory === "CONTINUOUS_CASTING").length;
  const reworkCount = dcs.filter((d) => d.materialType === "REWORK" || d.materialCategory === "REWORK").length;

  // Construct Export query string
  const exportParams = new URLSearchParams();
  if (dateFrom) exportParams.set("dcDateFrom", dateFrom);
  if (dateTo) exportParams.set("dcDateTo", dateTo);
  if (woNumber) exportParams.set("woNumber", woNumber);
  if (partNumber) exportParams.set("partNumber", partNumber);
  if (processId && processId !== "ALL") exportParams.set("processId", processId);
  if (rawMaterialType !== "ALL") exportParams.set("materialType", rawMaterialType);
  if (upperFlow !== "ALL") exportParams.set("flow", upperFlow);
  if (q) exportParams.set("q", q);
  if (status) exportParams.set("status", status);
  const exportUrl = `/dcs/export?${exportParams.toString()}`;

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-slate-200 pb-4">
        <div>
          <h1 className="text-xl font-bold text-slate-900 tracking-tight">Delivery Challans</h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Real-time material movement tracking, vendor work orders &amp; digital softcopy generation
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <a
            href={exportUrl}
            download
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 shadow-sm hover:bg-slate-50 hover:text-slate-900 transition-colors"
            title="Download CSV report of currently filtered Delivery Challans"
          >
            <svg className="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
            </svg>
            Export Filtered CSV
          </a>
          {canCreate && (
            <Link href="/dcs/new">
              <Button className="bg-blue-700 hover:bg-blue-800 text-white font-bold text-xs shadow-sm">
                + Create DC
              </Button>
            </Link>
          )}
        </div>
      </div>

      {/* KPI Metric Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="rounded-lg border border-slate-200 bg-white p-3.5 shadow-sm">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Total Filtered</p>
          <p className="text-2xl font-bold text-slate-900 mt-1">{totalCount}</p>
          <span className="text-[10px] text-slate-400">Matching records</span>
        </div>

        <div className="rounded-lg border border-indigo-100 bg-indigo-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700">Material Out</p>
            <span className="h-2 w-2 rounded-full bg-indigo-500" />
          </div>
          <p className="text-2xl font-bold text-indigo-900 mt-1">{outCount}</p>
          <span className="text-[10px] text-indigo-600 font-medium">Dispatched / At Vendor</span>
        </div>

        <div className="rounded-lg border border-emerald-100 bg-emerald-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-700">Material Inward</p>
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
          </div>
          <p className="text-2xl font-bold text-emerald-900 mt-1">{inwardCount}</p>
          <span className="text-[10px] text-emerald-600 font-medium">Returned / Inwarded</span>
        </div>

        <div className="rounded-lg border border-blue-100 bg-blue-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-blue-700">Production</p>
            <span className="h-2 w-2 rounded-full bg-blue-500" />
          </div>
          <p className="text-2xl font-bold text-blue-900 mt-1">{productionCount}</p>
          <span className="text-[10px] text-blue-600 font-medium">Standard Material</span>
        </div>

        <div className="rounded-lg border border-purple-100 bg-purple-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-purple-700">Conversion</p>
            <span className="h-2 w-2 rounded-full bg-purple-500" />
          </div>
          <p className="text-2xl font-bold text-purple-900 mt-1">{conversionCount}</p>
          <span className="text-[10px] text-purple-600 font-medium">Conversion Material</span>
        </div>

        <div className="rounded-lg border border-amber-100 bg-amber-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-700">Cont. Casting</p>
            <span className="h-2 w-2 rounded-full bg-amber-500" />
          </div>
          <p className="text-2xl font-bold text-amber-900 mt-1">{continuousCastingCount}</p>
          <span className="text-[10px] text-amber-600 font-medium">Continuous Casting</span>
        </div>

        <div className="rounded-lg border border-rose-100 bg-rose-50/50 p-3.5 shadow-sm">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-700">Rework</p>
            <span className="h-2 w-2 rounded-full bg-rose-500" />
          </div>
          <p className="text-2xl font-bold text-rose-900 mt-1">{reworkCount}</p>
          <span className="text-[10px] text-rose-600 font-medium">Rework Material</span>
        </div>
      </div>

      {/* Filter and Search Panel */}
      <form method="GET" action="/dcs" className="rounded-lg border border-slate-200 bg-white p-4 shadow-sm space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
          {/* 1. Date From */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              DC Date From
            </label>
            <input
              type="date"
              name="dcDateFrom"
              defaultValue={dateFrom || ""}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* 2. Date To */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              DC Date To
            </label>
            <input
              type="date"
              name="dcDateTo"
              defaultValue={dateTo || ""}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* 3. Work Order ID */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              WO ID (Work Order)
            </label>
            <input
              type="text"
              name="woNumber"
              defaultValue={woNumber || ""}
              placeholder="e.g. WO-17789"
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
            />
          </div>

          {/* 4. Part Number */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Part Number
            </label>
            <input
              type="text"
              name="partNumber"
              defaultValue={partNumber || ""}
              placeholder="e.g. TMI 11"
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
            />
          </div>

          {/* 5. Material Type / Category */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Material Type
            </label>
            <select
              name="materialType"
              defaultValue={rawMaterialType}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
            >
              <option value="ALL">All Types</option>
              <option value="PRODUCTION">Production Material</option>
              <option value="CONVERSION">Conversion Material</option>
              <option value="CONTINUOUS_CASTING">Continuous Casting</option>
              <option value="REWORK">Rework</option>
            </select>
          </div>

          {/* 6. Job Work Standard (Process) */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Job Work Standard
            </label>
            <select
              name="processId"
              defaultValue={processId || "ALL"}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
            >
              <option value="ALL">All Job Works</option>
              {processes.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          {/* 7. Material Movement Flow */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Movement Flow
            </label>
            <select
              name="flow"
              defaultValue={upperFlow}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
            >
              <option value="ALL">All Movements</option>
              <option value="OUT">Material Out (At Vendor)</option>
              <option value="INWARD">Material Inward (Returned)</option>
            </select>
          </div>

          {/* 8. Status */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Status
            </label>
            <select
              name="status"
              defaultValue={status || ""}
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
            >
              <option value="">All Statuses</option>
              <option value="DRAFT">Draft</option>
              <option value="PENDING_APPROVAL">Pending Approval</option>
              <option value="APPROVED">Approved</option>
              <option value="DISPATCHED">Dispatched</option>
              <option value="AT_VENDOR">At Vendor</option>
              <option value="SECURITY_PARTIALLY_RETURNED">Partially Returned (Gate)</option>
              <option value="SECURITY_RETURNED">Security Returned</option>
              <option value="PARTIALLY_RECEIVED">Partially Received</option>
              <option value="STORE_VERIFIED">Store Verified</option>
              <option value="QUALITY_COMPLETED">Quality Completed</option>
              <option value="CLOSED">Closed</option>
            </select>
          </div>

          {/* 9. Keyword Search */}
          <div>
            <label className="block text-[11px] font-bold text-slate-700 uppercase tracking-wide mb-1">
              Search DC / Vendor
            </label>
            <input
              type="text"
              name="q"
              defaultValue={q || ""}
              placeholder="DC No, Vendor, Part..."
              className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center justify-between pt-2 border-t border-slate-100">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span>Showing <strong>{dcs.length}</strong> matching Delivery Challan(s)</span>
            {dateRange.error && (
              <span className="text-xs font-semibold text-red-600">({dateRange.error})</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Link
              href="/dcs"
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 transition-colors"
            >
              Reset
            </Link>
            <button
              type="submit"
              className="rounded-md bg-slate-900 px-4 py-1.5 text-xs font-bold text-white shadow-sm hover:bg-slate-800 transition-colors"
            >
              Apply Filters
            </button>
          </div>
        </div>
      </form>

      {/* DC Table List */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm">
        <table className="w-full text-sm">
          <thead className="bg-slate-100 text-left text-xs uppercase tracking-wide text-slate-600 border-b border-slate-200">
            <tr>
              <th className="px-3.5 py-2.5 font-bold">DC No</th>
              <th className="px-3 py-2.5 font-bold">Date</th>
              <th className="px-3 py-2.5 font-bold">WO ID</th>
              <th className="px-3 py-2.5 font-bold">Part Number</th>
              <th className="px-3.5 py-2.5 font-bold">Vendor</th>
              <th className="px-3 py-2.5 font-bold">Process</th>
              <th className="px-3 py-2.5 font-bold">Material Type</th>
              <th className="px-3 py-2.5 font-bold text-right">RM Qty</th>
              <th className="px-3 py-2.5 font-bold text-right">Exp FG Qty</th>
              <th className="px-3 py-2.5 font-bold text-right">Weight (KG)</th>
              <th className="px-3 py-2.5 font-bold">Status</th>
              <th className="px-3.5 py-2.5 font-bold">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {dcs.length === 0 ? (
              <tr>
                <td colSpan={12} className="px-4 py-8 text-center text-slate-400 italic">
                  No Delivery Challans found for your role or requested queue.
                </td>
              </tr>
            ) : (
              dcs.map((dc) => {
                const rmQty = Number(dc.rmQuantity ?? 0);
                const expFg = Number(dc.returnFgQuantity ?? 0);
                const rmUom = dc.rmUom || "NOS";
                const fgUom = dc.fgUom || "NOS";
                const weightKg = dc.outwardWeight != null ? Number(dc.outwardWeight) : null;
                const matTypeDisplay =
                  dc.materialType === "PRODUCTION"
                    ? "Production"
                    : dc.materialType === "CONVERSION"
                    ? "Conversion"
                    : (dc.materialType === "CONTINUOUS_CASTING" || dc.materialCategory === "CONTINUOUS_CASTING")
                    ? "Continuous Casting"
                    : (dc.materialType === "REWORK" || dc.materialCategory === "REWORK")
                    ? "Rework"
                    : dc.materialCategory === "CONVERSION"
                    ? "Conversion"
                    : dc.materialCategory === "PRODUCTION"
                    ? "Production"
                    : "—";

                return (
                  <tr key={dc.id} className="hover:bg-slate-50 transition-colors">
                    <td className="px-3.5 py-2.5">
                      <Link href={`/dcs/${dc.id}`} className="font-mono font-bold text-blue-700 hover:underline whitespace-nowrap">
                        {dc.dcNumber}
                      </Link>
                    </td>
                    <td className="px-3 py-2.5 text-slate-600 whitespace-nowrap">{dc.dcDate.toLocaleDateString()}</td>
                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-800 whitespace-nowrap">
                      {dc.woNumber && dc.woNumber !== "N/A" ? dc.woNumber : "—"}
                    </td>
                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {dc.partNumberSnapshot || dc.partNumber || "—"}
                    </td>
                    <td className="px-3.5 py-2.5 font-semibold text-slate-900">
                      {dc.vendor?.vendorName || dc.supplierNameSnapshot || (dc.destinationDepartment ? `${dc.destinationDepartment} (${dc.responsibleCustodian || ''})` : "Internal Custody")}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">{dc.process?.name ?? "—"}</td>
                    <td className="px-4 py-2.5 text-slate-600">
                      {matTypeDisplay}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono font-semibold text-slate-900">{formatQuantity(rmQty, rmUom)}</td>
                    <td className="px-4 py-2.5 text-right font-mono font-semibold text-slate-900">{formatQuantity(expFg, fgUom)}</td>
                    <td className="px-4 py-2.5 text-right font-mono font-semibold text-slate-900">{weightKg != null ? `${weightKg.toFixed(3)} KG` : "—"}</td>
                    <td className="px-4 py-2.5">
                      <span className={`rounded border px-2 py-0.5 text-[11px] font-bold ${STATUS_COLORS[dc.status] ?? "bg-slate-100 text-slate-600"}`}>
                        {dc.status.replace(/_/g, " ")}
                      </span>
                    </td>
                    <td className="px-4 py-2.5">
                      <DcListRowActions
                        dcId={dc.id}
                        dcNumber={dc.dcNumber}
                        status={dc.status}
                        canEdit={canCreate}
                      />
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
