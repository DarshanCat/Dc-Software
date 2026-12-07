import { getSessionUser } from "@/server/session";
import { getSecurityDispatchQueue } from "@/server/dcs/queries";
import { DispatchTable } from "./dispatch-table";

export const dynamic = "force-dynamic";

export default async function SecurityDispatchPage() {
  const user = await getSessionUser();
  const userRole = user?.roleKeys?.[0] || "SECURITY";

  const dcs = await getSecurityDispatchQueue(userRole);

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-4">
        <h1 className="text-xl font-bold text-slate-900">Security Gate Dispatch Queue</h1>
        <p className="text-xs text-slate-500">
          Delivery Challans approved and awaiting gate physical dispatch verification.
        </p>
      </div>

      <DispatchTable
        dcs={dcs.map((dc) => ({
          id: dc.id,
          dcNumber: dc.dcNumber,
          woNumber: dc.woNumber ?? null,
          dcDate: dc.dcDate.toISOString(),
          vendorName: dc.vendor?.vendorName || null,
          partNumber: dc.partNumber ?? null,
          rmQuantity: dc.rmQuantity != null ? Number(dc.rmQuantity) : null,
          rmUom: dc.rmUom ?? null,
        }))}
      />
    </div>
  );
}
