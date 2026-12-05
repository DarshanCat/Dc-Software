"use client";

import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { Search } from "lucide-react";

export interface MySecurityEntryRow {
  id: string;
  dcNumber: string;
  vendorName: string | null;
  partNumber: string | null;
  securityFgQuantity: number | null;
  securityRejectionQuantity: number | null;
  securityScrapQuantity: number | null;
  status: string;
}

export function MyEntriesTable({ dcs }: { dcs: MySecurityEntryRow[] }) {
  const [search, setSearch] = useState("");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return dcs;
    return dcs.filter((dc) =>
      [dc.dcNumber, dc.vendorName, dc.partNumber]
        .filter(Boolean)
        .some((field) => (field as string).toLowerCase().includes(q))
    );
  }, [dcs, search]);

  return (
    <div className="rounded-lg border border-slate-200 bg-white overflow-hidden shadow-sm">
      <div className="bg-emerald-900 px-4 py-3 text-white flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-bold uppercase tracking-wider">Completed Security Inward Entries (SECURITY_RETURNED)</h2>
          <span className="rounded bg-emerald-800 px-2 py-0.5 text-xs font-semibold whitespace-nowrap">
            {filtered.length}{filtered.length !== dcs.length ? ` of ${dcs.length}` : ""} Entries
          </span>
        </div>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-emerald-300" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search DC number, vendor, part..."
            className="h-8 pl-8 text-xs text-slate-900"
          />
        </div>
      </div>
      <table className="w-full text-left text-xs">
        <thead className="bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-600 border-b border-slate-200">
          <tr>
            <th className="px-4 py-2.5">DC Number</th>
            <th className="px-4 py-2.5">Vendor</th>
            <th className="px-4 py-2.5">Part Number</th>
            <th className="px-4 py-2.5 text-right">Sec FG Qty</th>
            <th className="px-4 py-2.5 text-right">Sec Rejection</th>
            <th className="px-4 py-2.5 text-right">Sec Scrap</th>
            <th className="px-4 py-2.5">Status</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {dcs.length === 0 ? (
            <tr>
              <td colSpan={7} className="p-8 text-center text-slate-400 italic text-sm">
                No completed Security gate return entries recorded yet.
              </td>
            </tr>
          ) : filtered.length === 0 ? (
            <tr>
              <td colSpan={7} className="p-8 text-center text-slate-400 italic text-sm">
                No entries match &quot;{search}&quot;.
              </td>
            </tr>
          ) : (
            filtered.map((dc) => (
              <tr key={dc.id} className="hover:bg-slate-50 transition-colors">
                <td className="px-4 py-3 font-mono font-bold text-slate-900">{dc.dcNumber}</td>
                <td className="px-4 py-3 font-semibold text-slate-800">{dc.vendorName || "—"}</td>
                <td className="px-4 py-3 font-mono text-slate-800">{dc.partNumber || "—"}</td>
                <td className="px-4 py-3 text-right font-mono font-bold text-emerald-900">
                  {dc.securityFgQuantity != null ? dc.securityFgQuantity.toFixed(3) : "—"} kg
                </td>
                <td className="px-4 py-3 text-right font-mono font-semibold text-slate-700">
                  {dc.securityRejectionQuantity != null ? dc.securityRejectionQuantity.toFixed(3) : "—"} kg
                </td>
                <td className="px-4 py-3 text-right font-mono font-semibold text-slate-700">
                  {dc.securityScrapQuantity != null ? dc.securityScrapQuantity.toFixed(3) : "—"} kg
                </td>
                <td className="px-4 py-3">
                  <span className="rounded bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-900 border border-emerald-300">
                    {dc.status.replace(/_/g, " ")}
                  </span>
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
