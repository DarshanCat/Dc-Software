import { getSessionUser } from "@/server/session";
import { getSecurityReturnQueue } from "@/server/dcs/queries";
import { DispatchedTable } from "./dispatched-table";

export const dynamic = "force-dynamic";

export default async function SecurityDispatchedPage() {
  const user = await getSessionUser();
  const userRole = user?.roleKeys?.[0] || "SECURITY";

  const dcs = await getSecurityReturnQueue(userRole);

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-4">
        <h1 className="text-xl font-bold text-slate-900">Dispatched / At Vendor Material Status</h1>
        <p className="text-xs text-slate-500">
          Delivery Challans currently outside factory gates at vendor locations.
        </p>
      </div>

      <DispatchedTable
        dcs={dcs.map((dc) => ({
          id: dc.id,
          dcNumber: dc.dcNumber,
          woNumber: dc.woNumber ?? null,
          vendorName: dc.vendor?.vendorName || null,
          partNumber: dc.partNumber ?? null,
          rmQuantity: dc.rmQuantity != null ? Number(dc.rmQuantity) : null,
          rmUom: dc.rmUom ?? null,
          returnFgQuantity: dc.returnFgQuantity != null ? Number(dc.returnFgQuantity) : null,
          fgUom: dc.fgUom ?? null,
          status: dc.status,
        }))}
      />
    </div>
  );
}
