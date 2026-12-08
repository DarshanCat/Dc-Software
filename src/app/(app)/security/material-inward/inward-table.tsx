"use client";

import { useMemo, useState } from "react";
import { Input } from "@/components/ui/input";
import { Search } from "lucide-react";
import { SecurityInwardForm } from "../security-inward-form";
import { formatQuantity } from "@/lib/quantity-format";

export interface InwardQueueRow {
  id: string;
  dcNumber: string;
  woNumber: string | null;
  vendorName: string | null;
  partNumber: string | null;
  rmQuantity: number | null;
  rmUom: string | null;
  returnFgQuantity: number | null;
  fgUom: string | null;
  actualInwardQty: number | null;
  status: string;
}

export function InwardTable({ dcs }: { dcs: InwardQueueRow[] }) {
  const [search, setSearch] = useState("");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return dcs;
    return dcs.filter((dc) =>
      [dc.dcNumber, dc.woNumber, dc.vendorName, dc.partNumber]
        .filter(Boolean)
        .some((field) => (field as string).toLowerCase().includes(q))
    );
  }, [dcs, search]);

  return (
    <div className="rounded-lg border border-slate-200 bg-white overflow-hidden shadow-sm">
      <div className="bg-amber-900 px-4 py-3 text-white flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-bold uppercase tracking-wider">Material Inward Pending Queue (DISPATCHED / AT_VENDOR)</h2>
          <span className="rounded bg-amber-800 px-2 py-0.5 text-xs font-semibold whitespace-nowrap">
            {filtered.length}{filtered.length !== dcs.length ? ` of ${dcs.length}` : ""} Eligible
          </span>
        </div>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-amber-300" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search DC number, WO number, vendor, part..."
            className="h-8 pl-8 text-xs text-slate-900"
          />
        </div>
      </div>
      <table className="w-full text-left text-xs">
        <thead className="bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-600 border-b border-slate-200">
          <tr>
            <th className="px-4 py-2.5">DC Number</th>
            <th className="px-4 py-2.5">WO Number</th>
            <th className="px-4 py-2.5">Vendor</th>
            <th className="px-4 py-2.5">Part Number</th>
            <th className="px-4 py-2.5 text-right">RM Qty Sent</th>
            <th className="px-4 py-2.5 text-right">Exp FG Qty</th>
            <th className="px-4 py-2.5">Current Status</th>
            <th className="px-4 py-2.5 text-center">Action</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {dcs.length === 0 ? (
            <tr>
              <td colSpan={8} className="p-8 text-center text-slate-400 italic text-sm">
                No Delivery Challans currently waiting for Security Material Inward return entry.
              </td>
            </tr>
          ) : filtered.length === 0 ? (
            <tr>
              <td colSpan={8} className="p-8 text-center text-slate-400 italic text-sm">
                No entries match &quot;{search}&quot;.
              </td>
            </tr>
          ) : (
            filtered.map((dc) => (
              <tr key={dc.id} className="hover:bg-slate-50 transition-colors">
                <td className="px-4 py-3 font-mono font-bold text-slate-900">{dc.dcNumber}</td>
                <td className="px-4 py-3 font-mono text-slate-800">{dc.woNumber || "—"}</td>
                <td className="px-4 py-3 font-semibold text-slate-800">{dc.vendorName || "—"}</td>
                <td className="px-4 py-3 font-mono text-slate-800">{dc.partNumber || "—"}</td>
                <td className="px-4 py-3 text-right font-mono font-semibold">
                  {formatQuantity(dc.rmQuantity, dc.rmUom)}
                </td>
                <td className="px-4 py-3 text-right font-mono font-semibold">
                  {formatQuantity(dc.returnFgQuantity, dc.fgUom)}
                </td>
                <td className="px-4 py-3">
                  <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900 border border-amber-300">
                    {dc.status.replace(/_/g, " ")}
                  </span>
                </td>
                <td className="px-4 py-3 text-center">
                  <SecurityInwardForm
                    dc={{
                      id: dc.id,
                      dcNumber: dc.dcNumber,
                      partNumber: dc.partNumber,
                      rmQuantity: dc.rmQuantity,
                      returnFgQuantity: dc.returnFgQuantity,
                      rmUom: dc.rmUom,
                      fgUom: dc.fgUom,
                      actualInwardQty: dc.actualInwardQty,
                      vendorName: dc.vendorName ?? undefined,
                    }}
                  />
                </td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
