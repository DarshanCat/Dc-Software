import { prisma } from "@/lib/db";
import { requireUser } from "@/server/session";
import { hasPermission } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { CreateDcForm } from "./create-dc-form";

export const dynamic = "force-dynamic";

export default async function NewDcPage({ searchParams }: { searchParams?: Promise<{ oms?: string }> }) {
  const user = await requireUser();
  const { oms } = (await searchParams) ?? {};
  const canCreate = await hasPermission(user.id, PERMISSIONS.DC_CREATE);
  if (!canCreate) {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-700">
        You do not have permission to create Delivery Challans.
      </div>
    );
  }

  const [vendors, items, departments, assets, tools, processes, jobWorkPricings] = await Promise.all([
    prisma.vendor.findMany({
      where: { active: true },
      select: {
        id: true,
        vendorCode: true,
        vendorName: true,
        address: true,
        addressLine2: true,
        area: true,
        gstNumber: true,
        city: true,
        state: true,
        pincode: true,
        country: true,
      },
      orderBy: { vendorName: "asc" },
    }),
    prisma.itemMaster.findMany({
      where: { active: true },
      select: {
        id: true,
        partNumber: true,
        partDescription: true,
        pricingBasis: true,
        ratePerQuantity: true,
        uom: true,
      },
      orderBy: { partNumber: "asc" },
    }),
    prisma.department.findMany({
      where: { active: true },
      select: {
        id: true,
        code: true,
        name: true,
      },
      orderBy: { name: "asc" },
    }),
    prisma.assetMaster.findMany({
      where: { active: true },
      select: {
        id: true,
        assetTag: true,
        assetName: true,
        category: true,
        serialNumber: true,
        department: true,
      },
      orderBy: { assetTag: "asc" },
    }),
    prisma.toolMaster.findMany({
      where: { active: true },
      select: {
        id: true,
        toolCode: true,
        toolName: true,
        category: true,
        specification: true,
        uom: true,
        instances: {
          where: { active: true },
          select: {
            id: true,
            serialNumber: true,
            currentStatus: true,
            location: true,
          },
        },
      },
      orderBy: { toolCode: "asc" },
    }),
    prisma.process.findMany({
      where: { active: true },
      select: {
        id: true,
        code: true,
        name: true,
      },
      orderBy: { name: "asc" },
    }),
    prisma.jobWorkPricing.findMany({
      where: { active: true },
      select: {
        id: true,
        vendorId: true,
        processId: true,
        partNumber: true,
        uom: true,
        rate: true,
      },
    }),
  ]);

  // Opened from an OMS vendor request: pre-fill the form from it (nothing is saved until Stores submits).
  let omsPrefill: React.ComponentProps<typeof CreateDcForm>["omsPrefill"];
  if (oms) {
    const request = await prisma.omsWoIntent.findUnique({ where: { id: oms } });
    if (request && request.status === "PENDING") {
      const wanted = (request.vendorName || "").trim().toLowerCase();
      const vendor = wanted ? vendors.find((v) => v.vendorName.trim().toLowerCase() === wanted) : undefined;
      const wantedProcess = (request.processName || "").trim().toLowerCase();
      const process = wantedProcess ? processes.find((p) => p.name.trim().toLowerCase() === wantedProcess) : undefined;
      omsPrefill = {
        omsIntentId: request.omsIntentId,
        processId: process?.id || "",
        woNumber: request.woNumber,
        partNumber: request.partNumber || "",
        partDescription: request.partDescription || "",
        materialGrade: request.materialGrade || "",
        heatNumber: request.heatNumbers[0] || "",
        qty: request.qty,
        vendorId: vendor?.id || "",
        vendorName: request.vendorName || "",
        processName: request.processName || "",
        stage: request.stage || "",
        targetReturnStage: request.targetReturnStage || "",
      };
    }
  }

  const formattedItems = items.map((i) => ({
    id: i.id,
    itemCode: i.partNumber,
    itemName: i.partDescription,
    description: i.partDescription,
    rate: i.ratePerQuantity ? Number(i.ratePerQuantity.toString()) : null,
    uom: i.uom,
  }));

  const formattedDepts = departments.map((d) => ({
    id: d.id,
    code: d.code,
    name: d.name,
  }));

  const formattedAssets = assets.map((a) => ({
    id: a.id,
    assetTag: a.assetTag,
    assetName: a.assetName,
    category: a.category,
    serialNumber: a.serialNumber,
    department: a.department,
  }));

  const formattedTools = tools.map((t) => ({
    id: t.id,
    toolCode: t.toolCode,
    toolName: t.toolName,
    category: t.category,
    specification: t.specification,
    uom: t.uom,
    instances: t.instances.map((ins) => ({
      id: ins.id,
      serialNumber: ins.serialNumber,
      currentStatus: ins.currentStatus,
      location: ins.location,
    })),
  }));

  const formattedJobWorkPricings = jobWorkPricings.map((p) => ({
    id: p.id,
    vendorId: p.vendorId,
    processId: p.processId,
    partNumber: p.partNumber,
    uom: p.uom,
    rate: Number(p.rate),
  }));

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight text-slate-900">Create Outward Delivery Challan</h1>
        <p className="text-sm text-slate-500">
          Security &amp; PPC Outgoing DC Creation form with master data auto-population and snapshot logging.
        </p>
      </div>

      <CreateDcForm
        vendors={vendors}
        items={formattedItems}
        departments={formattedDepts}
        assets={formattedAssets}
        tools={formattedTools}
        processes={processes}
        jobWorkPricings={formattedJobWorkPricings}
        omsPrefill={omsPrefill}
      />
    </div>
  );
}
