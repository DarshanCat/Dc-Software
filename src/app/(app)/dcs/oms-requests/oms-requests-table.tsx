"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Input } from "@/components/ui/input";
import { Search } from "lucide-react";

export interface OmsPendingRequest {
  id: string;
  woNumber: string;
  partNumber: string | null;
  qty: number;
  heatNumbers: string[];
  vendorName: string | null;
  processName: string | null;
  targetReturnStage: string | null;
  plannedBy: string | null;
  plannedAtLabel: string;
}

export function OmsRequestsTable({ pending }: { pending: OmsPendingRequest[] }) {
  const [search, setSearch] = useState("");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return pending;
    return pending.filter((r) =>
      [r.woNumber, r.partNumber, r.vendorName, r.processName, r.targetReturnStage, ...r.heatNumbers]
        .filter(Boolean)
        .some((field) => (field as string).toLowerCase().includes(q))
    );
  }, [pending, search]);

  return (
    <div className="rounded-lg border border-slate-200 bg-white shadow-sm" data-testid="oms-pending">
      <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 className="text-xs font-bold uppercase tracking-wider text-slate-700">
          Waiting for a DC ({filtered.length}{filtered.length !== pending.length ? ` of ${pending.length}` : ""})
        </h2>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search work order, part, vendor, heat..."
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      {pending.length === 0 ? (
        <p className="p-4 text-sm text-slate-500">No pending requests.</p>
      ) : filtered.length === 0 ? (
        <p className="p-4 text-sm text-slate-500">No requests match &quot;{search}&quot;.</p>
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
              {filtered.map((r) => (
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
                    {r.plannedAtLabel}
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
  );
}
