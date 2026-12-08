import Link from "next/link";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { hasPermission } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import type { DcStatus } from "@prisma/client";

export const dynamic = "force-dynamic";

const DISPATCHED_ONWARD: DcStatus[] = [
  "DISPATCHED", "AT_VENDOR", "SECURITY_PARTIALLY_RETURNED", "PARTIALLY_RETURNED", "MATERIAL_RETURNED",
  "SCRAP_PENDING", "RECONCILIATION", "RECONCILED",
];

export default async function MaterialOutsidePage() {
  const user = await getSessionUser();
  const canView = user ? await hasPermission(user.id, PERMISSIONS.DASHBOARD_VIEW) : false;

  if (!canView) {
    return <div className="rounded-lg border border-slate-200 p-6 text-sm text-slate-600">You do not have permission to view this.</div>;
  }

  const [dcs, partiallyReceivedDcs] = await Promise.all([
    prisma.deliveryChallan.findMany({
      where: { status: { in: DISPATCHED_ONWARD } },
      include: { vendor: true, receipts: { include: { items: true } } },
      orderBy: { dcDate: "desc" },
    }),
    prisma.deliveryChallan.findMany({
      where: { status: "PARTIALLY_RECEIVED" },
      include: { vendor: true },
      orderBy: { updatedAt: "desc" },
    }),
  ]);

  const rows = dcs
    .map((dc) => {
      const totalInput = Number(dc.rmQuantity ?? 0);
      const totalReceivedNet = dc.receipts.reduce(
        (sum, r) => sum + r.items.reduce((s, l) => s + (Number(l.weightReceived) - Number(l.rejectedWeight)), 0),
        0,
      );
      const outstanding = Math.max(totalInput - totalReceivedNet, 0);
      return { dcId: dc.id, dcNumber: dc.dcNumber, vendorName: dc.vendor?.vendorName || dc.supplierNameSnapshot || "N/A", status: dc.status, outstanding };
    })
    .filter((r) => r.outstanding > 0)
    .sort((a, b) => b.outstanding - a.outstanding);

  const total = rows.reduce((s, r) => s + r.outstanding, 0);

  const partialRows = partiallyReceivedDcs
    .map((dc) => {
      const expected = Number(dc.actualInwardQty ?? dc.securityFgQuantity ?? 0);
      const received = Number(dc.storeReceivedQty ?? 0);
      const remaining = Math.max(expected - received, 0);
      return {
        dcId: dc.id,
        dcNumber: dc.dcNumber,
        vendorName: dc.vendor?.vendorName || dc.supplierNameSnapshot || "N/A",
        expected,
        received,
        remaining,
      };
    })
    .filter((r) => r.remaining > 0)
    .sort((a, b) => b.remaining - a.remaining);

  const partialTotal = partialRows.reduce((s, r) => s + r.remaining, 0);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold text-slate-900">Material Outside</h1>
        <p className="text-sm text-slate-500">{rows.length} DC(s), {total.toFixed(3)} kg total outstanding</p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2 font-medium">DC No</th>
              <th className="px-3 py-2 font-medium">Vendor</th>
              <th className="px-3 py-2 font-medium">Status</th>
              <th className="px-3 py-2 text-right font-medium">Outstanding</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 ? (
              <tr><td colSpan={4} className="px-3 py-8 text-center text-slate-400">No material currently outside.</td></tr>
            ) : (
              rows.map((r) => (
                <tr key={r.dcId} className="hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <Link href={"/dcs/" + r.dcId} className="font-mono text-blue-700 hover:underline">{r.dcNumber}</Link>
                  </td>
                  <td className="px-3 py-2 text-slate-900">{r.vendorName}</td>
                  <td className="px-3 py-2">
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-700">{r.status.replace(/_/g, " ")}</span>
                  </td>
                  <td className="px-3 py-2 text-right font-mono">{r.outstanding.toFixed(3)} kg</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div>
        <h2 className="text-base font-semibold text-slate-900">Partial Store Receipts — Remaining Qty Awaited</h2>
        <p className="text-sm text-slate-500">
          {partialRows.length} DC(s), {partialTotal.toFixed(3)} NOS still expected from vendors after a short Store Verification receipt.
        </p>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th className="px-3 py-2 font-medium">DC No</th>
              <th className="px-3 py-2 font-medium">Vendor</th>
              <th className="px-3 py-2 text-right font-medium">Expected</th>
              <th className="px-3 py-2 text-right font-medium">Received So Far</th>
              <th className="px-3 py-2 text-right font-medium">Remaining</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {partialRows.length === 0 ? (
              <tr><td colSpan={5} className="px-3 py-8 text-center text-slate-400">No partial store receipts pending.</td></tr>
            ) : (
              partialRows.map((r) => (
                <tr key={r.dcId} className="hover:bg-slate-50">
                  <td className="px-3 py-2">
                    <Link href={"/dcs/" + r.dcId} className="font-mono text-blue-700 hover:underline">{r.dcNumber}</Link>
                  </td>
                  <td className="px-3 py-2 text-slate-900">{r.vendorName}</td>
                  <td className="px-3 py-2 text-right font-mono">{r.expected.toFixed(3)} NOS</td>
                  <td className="px-3 py-2 text-right font-mono">{r.received.toFixed(3)} NOS</td>
                  <td className="px-3 py-2 text-right font-mono font-semibold text-orange-700">{r.remaining.toFixed(3)} NOS</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}