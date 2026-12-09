import { notFound, redirect } from "next/navigation";
import QRCode from "qrcode";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { hasPermission } from "@/server/authorize";
import { PERMISSIONS } from "@/config/permissions";
import { buildDcPublicUrl } from "@/services/dispatch.service";
import { filterDcDataForRole } from "@/server/dcs/sanitizer";
import { formatQuantity } from "@/lib/quantity-format";
import { DcActions } from "./dc-actions";
import { DocumentsPanel } from "@/components/documents-panel";
import { OmsSyncPanel } from "./oms-sync-panel";
import { qualityComesFromOms } from "@/server/dcs/quality-core";

import { canCloseDc } from "@/server/dcs/actions";

export const dynamic = "force-dynamic";

export default async function DcDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await getSessionUser();

  let dcRaw = await prisma.deliveryChallan.findUnique({
    where: { id },
    include: {
      vendor: true,
      process: true,
      items: true,
      statusHistory: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!dcRaw) {
    const byToken = await prisma.deliveryChallan.findUnique({
      where: { qrToken: id },
    });
    if (byToken) {
      redirect(`/dcs/${byToken.id}`);
    }
  }

  if (!dcRaw || (user?.roleKeys?.includes("VENDOR") && (!user.vendorId || user.vendorId !== dcRaw.vendorId))) {
    return (
      <div className="mx-auto max-w-lg rounded-xl border border-amber-200 bg-amber-50 p-6 text-center shadow-sm my-12">
        <h2 className="text-lg font-bold text-amber-900 font-sans">Record Not Available</h2>
        <p className="mt-2 text-sm text-amber-800 font-sans">
          This record is no longer available. It may have been removed or you may have followed an outdated link.
        </p>
        <div className="mt-6">
          <a
            href="/dcs"
            className="inline-flex items-center rounded-md bg-amber-900 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-800 transition-colors font-sans"
          >
            Back to Delivery Challans
          </a>
        </div>
      </div>
    );
  }

  // Server-side payload sanitization
  const userRole = user?.roleKeys?.[0] || "GUEST";
  const dc = filterDcDataForRole(dcRaw, userRole);

  // Permission Checks
  const canSubmit = user ? await hasPermission(user.id, PERMISSIONS.DC_CREATE) : false;
  const canApprove = user ? await hasPermission(user.id, PERMISSIONS.DC_APPROVE) : false;
  const canSecurityDispatch = user ? await hasPermission(user.id, PERMISSIONS.SECURITY_DISPATCH) : false;
  const canConfirmVendor = user ? await hasPermission(user.id, PERMISSIONS.DC_DISPATCH) : false;
  const canSecurityReturn = user ? await hasPermission(user.id, PERMISSIONS.SECURITY_RETURN) : false;
  const canStoreVerify = user ? await hasPermission(user.id, PERMISSIONS.STORE_VERIFY) : false;
  const canManagerFinalApprove = user ? await hasPermission(user.id, PERMISSIONS.MANAGER_FINAL_APPROVE) : false;
  const canPaymentApprove = user ? await hasPermission(user.id, PERMISSIONS.PAYMENT_APPROVE) : false;
  const canAccountsEntry = user ? await hasPermission(user.id, PERMISSIONS.ACCOUNTS_PAYMENT_ENTRY) : false;
  const canClose = user ? await hasPermission(user.id, PERMISSIONS.DC_CLOSE) : false;
  const canViewHistory = user ? await hasPermission(user.id, PERMISSIONS.DC_HISTORY_FULL) : false;
  const canUploadDocs = user ? await hasPermission(user.id, PERMISSIONS.DOCUMENT_UPLOAD) : false;
  const canDeleteDocs = user ? await hasPermission(user.id, PERMISSIONS.DOCUMENT_DELETE) : false;
  const canEditDimensions = user
    ? Boolean(user.roleKeys?.includes("STORES") || (await hasPermission(user.id, PERMISSIONS.STORE_VERIFY)))
    : false;

  const closeEligibility = await canCloseDc(dc.id, user?.id);

  const qrDataUrl = dc.qrToken ? await QRCode.toDataURL(buildDcPublicUrl(dc.qrToken), { margin: 1, width: 160 }) : null;

  const documents = await prisma.document.findMany({
    where: { entityType: "DeliveryChallan", entityId: dc.id },
    orderBy: { uploadedAt: "desc" },
  });

  const invoiceDoc = documents.find(
    (d) =>
      d.fileName.toLowerCase().includes("invoice") ||
      d.fileName.startsWith("Invoice_") ||
      d.fileName.startsWith("Vendor_Invoice_")
  );

  const auditUserIds = [
    ...new Set(
      [
        dc.createdBy,
        dc.approvedBy,
        dc.securityDispatchedBy,
        dc.securityEnteredBy,
        dc.storeVerifiedBy,
        dc.finalApprovedBy,
        dc.approvedForPaymentBy,
        dc.closedBy,
      ].filter((v): v is string => !!v),
    ),
  ];

  const auditUsers = auditUserIds.length
    ? await prisma.user.findMany({ where: { id: { in: auditUserIds } }, select: { id: true, name: true, email: true } })
    : [];
  const auditUserMap = new Map(auditUsers.map((u) => [u.id, u.name || u.email]));

  // Per-batch receipt history. Each role sees only its own side so Security's and Stores' counts stay independent.
  const viewerRoles = user?.roleKeys || [];
  const batchStages: string[] | null = viewerRoles.includes("VENDOR")
    ? null
    : viewerRoles.includes("SECURITY") && !viewerRoles.some((r) => ["ADMIN", "STORES"].includes(r))
      ? ["SECURITY"]
      : ["SECURITY", "STORE"];
  const receiptBatches = batchStages
    ? await prisma.dcReceiptBatch.findMany({ where: { dcId: dcRaw.id, stage: { in: batchStages } }, orderBy: [{ stage: "asc" }, { batchNo: "asc" }] })
    : [];
  const batchUserIds = [...new Set(receiptBatches.map((b) => b.recordedBy).filter((x): x is string => !!x && !auditUserMap.has(x)))];
  if (batchUserIds.length) {
    const extra = await prisma.user.findMany({ where: { id: { in: batchUserIds } }, select: { id: true, name: true, email: true } });
    extra.forEach((u) => auditUserMap.set(u.id, u.name || u.email));
  }

  const isOtherDc = dc.movementType !== "MATERIAL";
  const isNormalOtherDc = isOtherDc && !dc.isCommercialService;

  // Discrepancy Detection
  const secTotal = Number(dc.actualInwardQty ?? dc.securityFgQuantity ?? 0);
  const storeTotal = Number(dc.storeReceivedQty ?? dc.storeVerifiedFgQuantity ?? 0);
  const goodQty = Number(dc.goodQty ?? dc.finalApprovedFgQuantity ?? 0);
  const rejectQty = Number(dc.rejectionQty ?? dc.finalApprovedRejectionQuantity ?? 0);
  const scrapQty = Number(dc.scrapQty ?? dc.finalApprovedScrapQuantity ?? 0);

  // Next required action prompt & owner mapping
  let nextActionPrompt = "";
  let responsibleRoleText = "";

  if (isNormalOtherDc) {
    switch (dc.status) {
      case "DRAFT":
        nextActionPrompt = "Draft DC created. Ready for direct Security Gate Outward Dispatch (No Manager approval).";
        responsibleRoleText = "Security Gate";
        break;
      case "DISPATCHED":
      case "AT_VENDOR":
      case "MATERIAL_OUT":
        nextActionPrompt = "Property dispatched / with custodian. Security Gate Inward required upon return.";
        responsibleRoleText = "Security Gate";
        break;
      case "SECURITY_PARTIALLY_RETURNED":
        nextActionPrompt = "Security has recorded a partial gate inward. Record the remaining quantity when it arrives from the vendor.";
        responsibleRoleText = "Security Gate";
        break;
      case "SECURITY_RETURNED":
      case "INWARD_RECEIVED":
        nextActionPrompt = "Gate Inward completed. Destination Department / Custodian return verification required.";
        responsibleRoleText = "Destination Custodian";
        break;
      case "CUSTODIAN_VERIFIED":
        nextActionPrompt = "Custodian return verification completed. Ready for closure.";
        responsibleRoleText = "Custodian / Admin";
        break;
      case "CLOSED":
        nextActionPrompt = "DC is CLOSED. Property custody return verified.";
        responsibleRoleText = "Completed";
        break;
      default:
        nextActionPrompt = `Current status: ${dc.status.replace(/_/g, " ")}`;
        responsibleRoleText = "Authorized User";
        break;
    }
  } else {
    switch (dc.status) {
      case "DRAFT":
        nextActionPrompt = "Draft DC created. Click 'Submit for Approval' to send for Manager pre-outward approval.";
        responsibleRoleText = "DC Creator";
        break;
      case "PENDING_APPROVAL":
        nextActionPrompt = "Pre-Outward Manager approval pending. Review DC details before outward gate dispatch.";
        responsibleRoleText = "Manager";
        break;
      case "SENT_BACK":
        nextActionPrompt = "DC sent back by Manager for corrections. Review remarks and resubmit.";
        responsibleRoleText = "DC Creator";
        break;
      case "REJECTED":
        nextActionPrompt = "DC was rejected by Manager. Outward dispatch terminated.";
        responsibleRoleText = "DC Creator";
        break;
      case "APPROVED":
      case "OUTWARD_CREATED":
        nextActionPrompt = "Manager approved DC. Material ready for Security Gate dispatch.";
        responsibleRoleText = "Security Gate";
        break;
      case "MATERIAL_OUT":
      case "DISPATCHED":
      case "AT_VENDOR":
      case "INWARD_PENDING":
        nextActionPrompt = "Material at Supplier. Record Physical Inward Receipt when material arrives back.";
        responsibleRoleText = "Security Gate";
        break;
      case "SECURITY_PARTIALLY_RETURNED":
        nextActionPrompt = "Security has recorded a partial gate inward. Record the remaining quantity when it arrives from the vendor — Store verification unlocks once the full quantity is inward.";
        responsibleRoleText = "Security Gate";
        break;
      case "INWARD_RECEIVED":
      case "SECURITY_RETURNED":
        nextActionPrompt = "Material received at gate. Store confirmation required for inventory entry.";
        responsibleRoleText = "Store Department";
        break;
      case "PARTIALLY_RECEIVED":
        nextActionPrompt = "Store has recorded a partial receipt. Record the remaining quantity when it arrives from the vendor — Quality Inspection unlocks once the full quantity is received.";
        responsibleRoleText = "Store Department";
        break;
      case "STORE_CONFIRMED":
      case "STORE_VERIFIED":
      case "QUALITY_PENDING":
        nextActionPrompt = "Store receipt confirmed. Complete Quality Inspection (Good Qty + Rejection Qty + Scrap Qty = Store Received Qty).";
        responsibleRoleText = "Quality Department";
        break;
      case "QUALITY_COMPLETED":
      case "MANAGER_APPROVAL_PENDING":
        nextActionPrompt = "Quality Inspection completed. Manager must review full lifecycle and approve for payment.";
        responsibleRoleText = "Manager";
        break;
      case "PAYMENT_APPROVED":
      case "APPROVED_FOR_PAYMENT":
        nextActionPrompt = "Manager payment approval completed. Accounts must record payment details.";
        responsibleRoleText = "Accounts Department";
        break;
      case "CLOSED":
        nextActionPrompt = "DC is CLOSED. Financial payment verified and lifecycle completed.";
        responsibleRoleText = "Completed";
        break;
      default:
        nextActionPrompt = `Current status: ${dc.status.replace(/_/g, " ")}`;
        responsibleRoleText = "Authorized User";
        break;
    }
  }

  return (
    <div className="max-w-5xl space-y-6">
      {/* 1. HEADER & STATUS */}
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="font-mono text-xl font-bold text-slate-900">{dc.dcNumber}</h1>
            <span className="rounded-full bg-blue-100 px-3 py-0.5 text-xs font-semibold text-blue-800">
              {dc.status.replace(/_/g, " ")}
            </span>
            {dcRaw.omsIntentId && dcRaw.securityEnteredAt && (
              <span
                data-testid="oms-inside-badge"
                title="Security recorded this material inside the gate (reported to OMS as Inside)"
                className="rounded-full bg-violet-100 px-3 py-0.5 text-xs font-semibold text-violet-800"
              >
                INSIDE · {dcRaw.securityEnteredAt.toLocaleString("en-IN")}
              </span>
            )}
          </div>
          {isNormalOtherDc ? (
            <p className="mt-1.5 text-xs text-slate-600 font-sans flex flex-wrap items-center gap-2">
              <span>Type: <strong className="font-bold text-slate-900">{dc.movementType.replace(/_/g, " ")}</strong></span>
              <span>·</span>
              <span>Origin: <strong className="font-semibold text-slate-800">{dc.department || "PRODUCTION"}</strong></span>
              <span>·</span>
              <span>Destination: <strong className="font-semibold text-slate-800">{dc.destinationDepartment || "N/A"}</strong></span>
              <span>·</span>
              <span>Custodian: <strong className="font-semibold text-slate-800">{dc.responsibleCustodian || "N/A"}</strong></span>
              <span>·</span>
              <span>Purpose: <strong className="font-semibold text-slate-800">{dc.purpose.replace(/_/g, " ")}</strong></span>
            </p>
          ) : (
            <p className="mt-1 text-xs text-slate-500 font-sans">
              Supplier: <span className="font-semibold text-slate-900">{dc.vendor?.vendorName || dc.supplierNameSnapshot || "N/A"}</span>
              {" · "}
              WO ID: <span className="font-mono font-semibold text-slate-800">{dc.woNumber}</span>
              {" · "}
              Part: <span className="font-mono font-semibold text-slate-800">{dc.partNumberSnapshot || dc.partNumber || "N/A"}</span>
              {" · "}
              Department: <span className="font-semibold text-slate-800">{dc.department || "PRODUCTION"}</span>
            </p>
          )}
        </div>
        <div className="flex items-center gap-3">
          <a
            href={"/dcs/" + dc.id + "/pdf"}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-md border border-slate-300 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 shadow-sm"
          >
            Print / Download PDF
          </a>
        </div>
      </div>

      {/* LIFECYCLE STAGE VISUALIZER & NEXT ACTION BANNER */}
      <div className="rounded-lg border border-blue-200 bg-blue-50/70 p-4 flex items-center justify-between">
        <div className="space-y-0.5">
          <p className="text-xs font-bold text-blue-900 uppercase tracking-wider">Current Ownership &amp; Next Required Action</p>
          <p className="text-sm font-semibold text-blue-950">{nextActionPrompt}</p>
        </div>
        <div className="text-right">
          <span className="text-[10px] text-blue-600 uppercase block tracking-wider font-semibold">Current Owner</span>
          <span className="rounded bg-blue-200/80 px-2.5 py-1 text-xs font-bold text-blue-900">{responsibleRoleText}</span>
        </div>
      </div>

      {/* ACTION PANEL */}
      <DcActions
        dcId={dc.id}
        status={dc.status}
        userRole={userRole}
        permissions={{
          canSubmit,
          canApprove,
          canSecurityDispatch,
          canConfirmVendor,
          canSecurityReturn,
          canStoreVerify,
          canManagerFinalApprove,
          canPaymentApprove,
          canAccountsEntry,
          canClose,
          canEditDimensions,
        }}
        closeEligibility={closeEligibility}
        hideManualQuality={qualityComesFromOms(dcRaw)}
        dcData={{
          dcNumber: dc.dcNumber,
          movementType: dc.movementType,
          isCommercialService: dc.isCommercialService,
          rmQuantity: dc.outwardQtyRw ? Number(dc.outwardQtyRw) : Number(dc.rmQuantity ?? 0),
          returnFgQuantity: dc.returnFgQuantity ? Number(dc.returnFgQuantity) : null,
          actualInwardQty: dc.actualInwardQty != null ? Number(dc.actualInwardQty) : (dc.securityFgQuantity != null ? Number(dc.securityFgQuantity) : null),
          storeReceivedQty: dc.storeReceivedQty ? Number(dc.storeReceivedQty) : null,
          goodQty: dc.goodQty ? Number(dc.goodQty) : null,
          rejectionQty: dc.rejectionQty ? Number(dc.rejectionQty) : null,
          scrapQty: dc.scrapQty ? Number(dc.scrapQty) : null,
          ratePerQuantity: dc.ratePerQuantity ? Number(dc.ratePerQuantity) : null,
          pricingBasis: dc.pricingBasis || "FG",
          securityDispatchQuantity: dc.outwardWeight ? Number(dc.outwardWeight) : null,
          invoiceNumber: dc.invoiceNumber,
          invoiceDocId: invoiceDoc?.id || null,
          invoiceDocName: invoiceDoc?.fileName || null,
          invoiceDate: dc.invoiceDate ? dc.invoiceDate.toISOString().split("T")[0] : null,
          invoiceAmount: dc.invoiceAmount != null ? Number(dc.invoiceAmount) : (dc.pricingSnapshot ? Number(dc.pricingSnapshot) : 0),
          paymentReferenceNumber: dc.paymentReferenceNumber || dc.paymentReference,
          paymentDate: dc.paymentDate ? dc.paymentDate.toISOString().split("T")[0] : null,
          length: dc.length ? Number(dc.length) : null,
          width: dc.width ? Number(dc.width) : null,
          height: dc.height ? Number(dc.height) : null,
        }}
      />

      {/* 1. DOCUMENT & CUSTODY / SUPPLIER SNAPSHOT */}
      <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
          1. {isNormalOtherDc ? "Delivery Challan & Custody Information" : "Document & Supplier Master Information"}
        </h2>
        {isNormalOtherDc ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs font-sans">
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">DC Number</span>
              <span className="font-mono font-bold text-slate-900 text-sm">{dc.dcNumber}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">DC Date</span>
              <span className="font-semibold text-slate-900">{dc.dcDate.toLocaleDateString()}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Movement Type</span>
              <span className="font-bold text-slate-900">{dc.movementType.replace(/_/g, " ")}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Prepared By</span>
              <span className="font-semibold text-slate-900">{dc.preparedByName || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Origin Department</span>
              <span className="font-semibold text-slate-900">{dc.department || "PRODUCTION"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Destination Department</span>
              <span className="font-semibold text-slate-900">{dc.destinationDepartment || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Responsible Custodian</span>
              <span className="font-semibold text-slate-900">{dc.responsibleCustodian || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Movement Purpose</span>
              <span className="font-semibold text-slate-900">{dc.purpose.replace(/_/g, " ")}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Return Required</span>
              <span className="font-bold text-slate-900">{dc.expectedReturnDate ? "YES" : "NO"}</span>
            </div>
            {dc.expectedReturnDate && (
              <div>
                <span className="text-slate-400 block text-[10px] uppercase font-semibold">Expected Return Date</span>
                <span className="font-mono font-semibold text-slate-900">{dc.expectedReturnDate.toLocaleDateString()}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs font-sans">
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">DC Number</span>
              <span className="font-mono font-bold text-slate-900 text-sm">{dc.dcNumber}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">DC Date</span>
              <span className="font-semibold text-slate-900">{dc.dcDate.toLocaleDateString()}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Supplier Name</span>
              <span className="font-bold text-slate-900">{dc.vendor?.vendorName || dc.supplierNameSnapshot || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">GST Number</span>
              <span className="font-mono font-semibold text-slate-900">{dc.vendor?.gstNumber || dc.supplierGstSnapshot || "N/A"}</span>
            </div>
            <div className="col-span-2">
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Supplier Address</span>
              <span className="text-slate-800">{dc.supplierAddressSnapshot || dc.vendor?.address || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-400 block text-[10px] uppercase font-semibold">Department</span>
              <span className="font-semibold text-slate-900">{dc.department || "PRODUCTION"}</span>
            </div>
          </div>
        )}
      </div>

      {/* 2. ITEM SPECIFICATIONS & CUSTODY ITEMS or MATERIAL WORK ORDER */}
      {isOtherDc ? (
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
            2. {dc.movementType === "COMPANY_PROPERTY" ? "Company Property Items & Condition Out" : "Tool Items & Condition Out"}
          </h2>
          {dc.items && dc.items.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs font-sans">
                <thead className="bg-slate-50 text-[11px] font-bold uppercase text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2">Item Code / Tag</th>
                    <th className="px-3 py-2">Description</th>
                    <th className="px-3 py-2">Condition Out</th>
                    <th className="px-3 py-2 text-right">Outward Qty</th>
                    <th className="px-3 py-2 text-right">Returned Qty</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {dc.items.map((item: any) => (
                    <tr key={item.id} className="hover:bg-slate-50/80">
                      <td className="px-3 py-2 font-mono font-bold text-slate-900">{item.itemCode || "—"}</td>
                      <td className="px-3 py-2 font-medium text-slate-900">{item.itemDescription}</td>
                      <td className="px-3 py-2 font-semibold text-amber-800">{item.conditionIn || "GOOD"}</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-slate-900">{Number(item.quantity)} {item.uom}</td>
                      <td className="px-3 py-2 text-right font-mono font-bold text-emerald-800">
                        {item.returnedQuantity ? `${Number(item.returnedQuantity)} ${item.uom}` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-slate-500 italic">No line items specified.</p>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
              2. Work Order &amp; Outward Quantities
            </h2>
            <div className="grid grid-cols-2 gap-4 text-xs">
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">WO ID</span>
                <span className="font-mono font-bold text-slate-900 text-sm">{dc.woNumber}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Part Number</span>
                <span className="font-mono font-bold text-slate-900 text-sm">{dc.partNumberSnapshot || dc.partNumber || "N/A"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Job Work Standard</span>
                <span className="font-semibold text-slate-900 text-sm">{dc.process?.name || "—"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Heat Number</span>
                <span className="font-mono font-bold text-slate-900 text-sm">{dc.heatNumber || "N/A"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Material Grade</span>
                <span className="font-mono font-bold text-slate-900 text-sm">{dc.materialGrade || "N/A"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Material Type</span>
                {(() => {
                  const cat = dc.materialType || dc.materialCategory || "PRODUCTION";
                  return (
                    <span
                      className={`inline-block mt-0.5 px-2 py-0.5 rounded text-[11px] font-bold ${
                        cat === "CONTINUOUS_CASTING"
                          ? "bg-amber-100 text-amber-800 border border-amber-200"
                          : cat === "CONVERSION"
                          ? "bg-purple-100 text-purple-800 border border-purple-200"
                          : cat === "REWORK"
                          ? "bg-rose-100 text-rose-800 border border-rose-200"
                          : "bg-blue-100 text-blue-800 border border-blue-200"
                      }`}
                    >
                      {cat === "CONTINUOUS_CASTING"
                        ? "Continuous Casting"
                        : cat === "CONVERSION"
                        ? "Conversion Material"
                        : cat === "REWORK"
                        ? "Rework"
                        : "Production Material"}
                    </span>
                  );
                })()}
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Outward Qty RM</span>
                <span className="font-mono font-bold text-blue-900 text-base">
                  {formatQuantity(dc.outwardQtyRw ?? dc.rmQuantity ?? 0, dc.rmUom)}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Returning FG Qty</span>
                <span className="font-mono font-bold text-blue-900 text-base">
                  {formatQuantity(dc.returnFgQuantity, dc.fgUom)}
                </span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Return Gattings</span>
                <span className="font-mono font-bold text-blue-900 text-base">
                  {dc.returnGatingQty != null ? `${Number(dc.returnGatingQty)} NOS` : "—"}
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
              3. Outward Weights &amp; Dimensions
            </h2>
            <div className="grid grid-cols-3 gap-3 text-xs">
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Weight (KG)</span>
                <span className="font-mono font-bold text-slate-900">{dc.outwardWeight != null ? `${Number(dc.outwardWeight)} KG` : "—"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Gating Weight</span>
                <span className="font-mono font-bold text-slate-900">{dc.outwardGatingWeight != null ? `${Number(dc.outwardGatingWeight)} KG` : "—"}</span>
              </div>
              <div>
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Boring Weight</span>
                <span className="font-mono font-bold text-slate-900">{dc.outwardBoringWeight != null ? `${Number(dc.outwardBoringWeight)} KG` : "—"}</span>
              </div>
            </div>
            {(dc.length || dc.width || dc.height) && (
              <div className="pt-2 border-t text-xs">
                <span className="text-slate-500 block text-[10px] uppercase font-semibold">Dimensions (L × W × H)</span>
                <span className="font-mono font-semibold text-slate-800">
                  {dc.length ? `${dc.length} MM` : "—"} × {dc.width ? `${dc.width} MM` : "—"} × {dc.height ? `${dc.height} MM` : "—"}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 3. PHYSICAL GATE INWARD */}
      <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
        <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
          3. Security Physical Gate Inward Receipt
        </h2>
        {dc.actualInwardQty ? (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
            <div>
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">Actual Inward Qty</span>
              <span className="font-mono font-bold text-blue-900 text-base">{Number(dc.actualInwardQty)} NOS</span>
            </div>
            <div>
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">Inward Date</span>
              <span className="font-semibold text-slate-900">{dc.inwardDate ? dc.inwardDate.toLocaleDateString() : "—"}</span>
            </div>
            <div>
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">Inward Doc / Gate Pass</span>
              <span className="font-mono text-slate-800">{dc.inwardDocumentNo || "N/A"}</span>
            </div>
            <div>
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">Vendor Invoice</span>
              {dc.invoiceNumber || invoiceDoc ? (
                <div>
                  <span className="font-mono font-bold text-slate-900 block">{dc.invoiceNumber || "Attached"}</span>
                  {invoiceDoc && (
                    <a
                      href={`/api/documents/${invoiceDoc.id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:text-blue-900 hover:underline mt-0.5"
                    >
                      📄 View Invoice File
                    </a>
                  )}
                </div>
              ) : (
                <span className="text-slate-400 italic">None</span>
              )}
            </div>
            <div>
              <span className="text-slate-500 block text-[10px] uppercase font-semibold">Remarks</span>
              <span className="text-slate-800">{dc.remarks || "None"}</span>
            </div>
          </div>
        ) : (
          <p className="text-xs text-slate-400 italic">Physical inward gate receipt pending.</p>
        )}
      </div>

      {/* 4. MATERIAL STORE & QUALITY OR CUSTODIAN VERIFICATION */}
      {!isNormalOtherDc && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
            <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
              4. Store Receipt Confirmation
            </h2>
            {dc.storeReceivedQty ? (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <span className="text-slate-500 block text-[10px] uppercase font-semibold">Store Received Qty</span>
                  <span className="font-mono font-bold text-emerald-900 text-base">{Number(dc.storeReceivedQty)} NOS</span>
                </div>
                <div>
                  <span className="text-slate-500 block text-[10px] uppercase font-semibold">Store Receipt Date</span>
                  <span className="font-semibold text-slate-900">{dc.storeReceivedDate ? dc.storeReceivedDate.toLocaleDateString() : "—"}</span>
                </div>
                <div className="col-span-2">
                  <span className="text-slate-500 block text-[10px] uppercase font-semibold">Store Remarks</span>
                  <span className="text-slate-800">{dc.storeRemarks || "None"}</span>
                </div>
              </div>
            ) : (
              <p className="text-xs text-slate-400 italic">Store receipt confirmation pending.</p>
            )}
          </div>

          <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-5 space-y-3">
            <h2 className="text-sm font-bold text-emerald-950 uppercase tracking-wider border-b border-emerald-200/60 pb-2">
              5. Quality Inspection Decision
            </h2>
            {goodQty > 0 || rejectQty > 0 || scrapQty > 0 || dc.qualityDecision ? (
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded bg-white p-2.5 border border-emerald-200">
                  <span className="text-emerald-700 block text-[10px] uppercase font-bold">Good Qty</span>
                  <span className="font-mono font-bold text-emerald-950 text-base">{goodQty} NOS</span>
                </div>
                <div className="rounded bg-white p-2.5 border border-red-200">
                  <span className="text-red-700 block text-[10px] uppercase font-bold">Rejection Qty</span>
                  <span className="font-mono font-bold text-red-900 text-base">{rejectQty} NOS</span>
                </div>
              </div>
            ) : (
              <p className="text-xs text-slate-500 italic">Quality inspection pending.</p>
            )}
            {dcRaw.omsIntentId && (
              <div data-testid="oms-quality-note" className="rounded-md border border-indigo-200 bg-indigo-50 p-2.5 text-[11px] text-indigo-900 space-y-1">
                {dcRaw.omsMrbApplicable === true ? (
                  <p className="font-semibold">From OMS MRB (auto): numbers are read only.</p>
                ) : dcRaw.omsMrbApplicable === false ? (
                  <p className="font-semibold">No OMS MRB for these pieces: Quality is entered manually.</p>
                ) : dcRaw.storeVerifiedAt ? (
                  <p className="font-semibold">Waiting for OMS MRB</p>
                ) : (
                  <p>Quality comes from the OMS MRB once Store has verified the pieces.</p>
                )}
                {dcRaw.omsScmApprovedAt ? (
                  <p className="font-semibold text-emerald-800">
                    Approved by SCM in OMS: {dcRaw.omsScmApprovedBy || "SCM"} · {dcRaw.omsScmApprovedAt.toLocaleString("en-IN")}
                  </p>
                ) : dcRaw.omsMrbApplicable === true ? (
                  <p className="font-semibold text-amber-800">Waiting for SCM approval (OMS)</p>
                ) : null}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 5. FINANCIAL PAYMENT & CLOSURE (ONLY FOR MATERIAL OR COMMERCIAL SERVICE) */}
      {(!isOtherDc || dc.isCommercialService) && (
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3">
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider border-b border-slate-100 pb-2">
            Accounts Payment &amp; Closure Verification
          </h2>
          {dc.paymentReference || dc.paymentReferenceNumber || dc.paymentStatus ? (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs font-sans">
              <div>
                <span className="text-slate-400 block text-[10px] uppercase font-semibold">Payment Status</span>
                <span className="font-bold text-emerald-900">{dc.paymentStatus || "COMPLETED"}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase font-semibold">Payment Approved Date</span>
                <span className="font-semibold text-slate-900">{dc.paymentApprovedAt ? dc.paymentApprovedAt.toLocaleDateString() : "—"}</span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase font-semibold">Payable Amount</span>
                <span className="font-mono font-bold text-emerald-800">
                  ₹{dc.pricingSnapshot ? Number(dc.pricingSnapshot).toLocaleString("en-IN", { minimumFractionDigits: 2 }) : "—"}
                </span>
              </div>
              <div>
                <span className="text-slate-400 block text-[10px] uppercase font-semibold">Payment Reference</span>
                <span className="font-mono font-semibold text-slate-900">{dc.paymentReference || dc.paymentReferenceNumber || "N/A"}</span>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-400 italic">Payment details pending completion.</p>
          )}
        </div>
      )}

      {/* DOCUMENTS PANEL */}
      <DocumentsPanel
        entityType="DeliveryChallan"
        entityId={dc.id}
        documents={documents.map((d) => ({
          id: d.id,
          fileName: d.fileName,
          fileType: d.fileType,
          fileSize: d.fileSize,
          uploadedByName: d.uploadedBy ? (auditUserMap.get(d.uploadedBy) ?? null) : null,
          uploadedAt: d.uploadedAt.toISOString(),
        }))}
        canUpload={canUploadDocs}
        canDelete={canDeleteDocs}
        revalidateTo={"/dcs/" + dc.id}
      />

      {/* OMS SYNC: only for a DC created from an OMS vendor request */}
      {dcRaw.omsIntentId && !user?.roleKeys?.includes("VENDOR") && (
        <OmsSyncPanel dcId={dcRaw.id} omsIntentId={dcRaw.omsIntentId} isAdmin={!!user?.roleKeys?.includes("ADMIN")} />
      )}

      {/* PARTIAL RECEIPT HISTORY */}
      {receiptBatches.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-white p-5 space-y-3" data-testid="receipt-batch-history">
          <h2 className="text-xs font-bold text-slate-700 uppercase tracking-wider border-b border-slate-200 pb-2">
            Receipt Batches &amp; Partial History
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[10px] uppercase tracking-wide text-slate-500 border-b border-slate-200">
                  <th className="py-1.5 pr-3">Stage</th>
                  <th className="py-1.5 pr-3">Batch</th>
                  <th className="py-1.5 pr-3">Date</th>
                  <th className="py-1.5 pr-3 text-right">This batch</th>
                  <th className="py-1.5 pr-3 text-right">Total so far</th>
                  <th className="py-1.5 pr-3 text-right">Remaining</th>
                  <th className="py-1.5 pr-3">Result</th>
                  <th className="py-1.5 pr-3">Vehicle / Invoice</th>
                  <th className="py-1.5 pr-3">Remarks</th>
                  <th className="py-1.5">Recorded by</th>
                </tr>
              </thead>
              <tbody>
                {receiptBatches.map((b) => {
                  const exp = b.expectedQty != null ? Number(b.expectedQty) : 0;
                  return (
                    <tr key={b.id} className="border-b border-slate-100">
                      <td className="py-1.5 pr-3 font-semibold">{b.stage === "SECURITY" ? "Security gate" : "Store"}</td>
                      <td className="py-1.5 pr-3 font-mono">#{b.batchNo}</td>
                      <td className="py-1.5 pr-3">{(b.receivedDate ?? b.createdAt).toLocaleDateString("en-IN")}</td>
                      <td className="py-1.5 pr-3 text-right font-mono font-bold">{Number(b.quantity)}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{Number(b.cumulativeQty)}{exp > 0 ? ` / ${exp}` : ""}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">{exp > 0 ? Math.max(exp - Number(b.cumulativeQty), 0) : "—"}</td>
                      <td className="py-1.5 pr-3">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${b.isPartial ? "bg-orange-100 text-orange-900" : "bg-emerald-100 text-emerald-900"}`}>
                          {b.isPartial ? "PARTIAL" : "COMPLETE"}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3">{[b.vehicleNumber, b.invoiceNumber].filter(Boolean).join(" / ") || "—"}</td>
                      <td className="py-1.5 pr-3">{b.remarks || "—"}</td>
                      <td className="py-1.5 text-slate-500">{b.recordedBy ? (auditUserMap.get(b.recordedBy) || b.recordedBy) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* AUDIT TRAIL */}
      {canViewHistory && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-5 space-y-3">
          <h2 className="text-xs font-bold text-slate-700 uppercase tracking-wider border-b border-slate-200 pb-2">
            Audit Trail &amp; Status Lifecycle History
          </h2>
          <ul className="space-y-1.5 text-xs text-slate-600 font-mono">
            {dc.statusHistory.map((h) => (
              <li key={h.id} className="flex items-center justify-between border-b border-slate-100 pb-1">
                <span>
                  {h.createdAt.toLocaleString("en-IN")} — <span className="font-bold text-slate-800">{h.toStatus}</span>
                  {h.reason ? ` (${h.reason})` : ""}
                </span>
                <span className="text-[10px] text-slate-400">{h.changedBy ? (auditUserMap.get(h.changedBy) || h.changedBy) : "System"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}