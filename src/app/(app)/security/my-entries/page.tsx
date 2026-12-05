import { getSessionUser } from "@/server/session";
import { getMySecurityEntriesQueue } from "@/server/dcs/queries";
import { MyEntriesTable } from "./my-entries-table";

export const dynamic = "force-dynamic";

export default async function SecurityMyEntriesPage() {
  const user = await getSessionUser();
  const userRole = user?.roleKeys?.[0] || "SECURITY";

  const dcs = await getMySecurityEntriesQueue(userRole, user?.id);

  return (
    <div className="space-y-6">
      <div className="border-b border-slate-200 pb-4">
        <h1 className="text-xl font-bold text-slate-900">My Security Gate Return Entries</h1>
        <p className="text-xs text-slate-500">
          History of material return gate entries recorded by Security.
        </p>
      </div>

      <MyEntriesTable
        dcs={dcs.map((dc) => ({
          id: dc.id,
          dcNumber: dc.dcNumber,
          vendorName: (dc as any).vendor?.vendorName || (dc as any).supplierNameSnapshot || null,
          partNumber: dc.partNumber,
          securityFgQuantity: dc.securityFgQuantity != null ? Number(dc.securityFgQuantity) : null,
          securityRejectionQuantity: dc.securityRejectionQuantity != null ? Number(dc.securityRejectionQuantity) : null,
          securityScrapQuantity: dc.securityScrapQuantity != null ? Number(dc.securityScrapQuantity) : null,
          status: dc.status,
        }))}
      />
    </div>
  );
}
