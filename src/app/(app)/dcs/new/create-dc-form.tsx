"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { createDc, CreateDcInput } from "@/server/dcs/actions";
import { Button } from "@/components/ui/button";
import { Loader2, CheckCircle2, AlertCircle, Plus, Trash2, Download, FileSpreadsheet, Sparkles } from "lucide-react";
import { useTallyNavigation } from "@/hooks/use-tally-navigation";
import { formatVendorFullAddress } from "@/lib/vendor-address";
import { parseExcelOrCsvFile, downloadToolItemsTemplate } from "@/lib/tool-excel";
import {
  findMatchingJobWorkPricing,
  collectSuggestedPartNumbers,
  resolvePricingUomMode,
} from "@/lib/job-work-pricing";

interface VendorOption {
  id: string;
  vendorCode: string;
  vendorName: string;
  address: string | null;
  addressLine2: string | null;
  area: string | null;
  gstNumber: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  country: string | null;
}

interface ItemOption {
  id: string;
  itemCode: string;
  itemName: string;
  description: string | null;
  rate: any;
}

interface DepartmentOption {
  id: string;
  code: string;
  name: string;
}

interface AssetOption {
  id: string;
  assetTag: string;
  assetName: string;
  category: string | null;
  serialNumber: string | null;
  department: string | null;
}

interface ToolOption {
  id: string;
  toolCode: string;
  toolName: string;
  category: string | null;
  specification: string | null;
  uom: string;
  instances: Array<{
    id: string;
    serialNumber: string;
    currentStatus: string;
    location: string | null;
  }>;
}

interface ProcessOption {
  id: string;
  code?: string;
  name: string;
}

interface JobWorkPricingOption {
  id: string;
  vendorId: string | null;
  processId: string;
  partNumber: string;
  uom: string;
  rate: number;
}

/** Starting values taken from an OMS vendor request (see /dcs/oms-requests). */
interface OmsPrefill {
  omsIntentId: string;
  woNumber: string;
  partNumber: string;
  partDescription: string;
  materialGrade: string;
  heatNumber: string;
  qty: number;
  vendorId: string;
  vendorName: string;
  processName: string;
  stage: string;
  targetReturnStage: string;
  processId: string;
}

interface Props {
  vendors: VendorOption[];
  items?: ItemOption[];
  departments?: DepartmentOption[];
  assets?: AssetOption[];
  tools?: ToolOption[];
  processes?: ProcessOption[];
  jobWorkPricings?: JobWorkPricingOption[];
  omsPrefill?: OmsPrefill;
}

interface LineItemState {
  itemCode: string;
  itemDescription: string;
  quantity: string;
  uom: string;
  conditionIn: string;
  toolInstanceId?: string;
  assetMasterId?: string;
}

export function CreateDcForm({ vendors, items = [], departments = [], assets = [], tools = [], processes = [], jobWorkPricings = [], omsPrefill }: Props) {
  const router = useRouter();
  const { containerRef, handleKeyDown } = useTallyNavigation({
    onValidationError: (_el, msg) => setError(msg),
  });

  // DC Category Selection State
  const [movementType, setMovementType] = useState<"MATERIAL" | "TOOL" | "COMPANY_PROPERTY">("MATERIAL");
  const [isCommercialService, setIsCommercialService] = useState(false);
  const [destinationDepartment, setDestinationDepartment] = useState("");
  const [responsibleCustodian, setResponsibleCustodian] = useState("");
  const [returnRequired, setReturnRequired] = useState(true);
  const [expectedReturnDate, setExpectedReturnDate] = useState("");
  const [purpose, setPurpose] = useState<
    "JOB_WORK" | "MACHINING" | "HEAT_TREATMENT" | "SURFACE_TREATMENT" | "REPAIR" | "SAMPLE" | "TRIAL" | "SUBCONTRACTING" | "OTHER"
  >("JOB_WORK");

  // Document Info
  const [selectedVendorId, setSelectedVendorId] = useState(omsPrefill?.vendorId ?? "");
  const [department, setDepartment] = useState("PRODUCTION");
  const [preparedByName, setPreparedByName] = useState("");

  // Material fields
  const [selectedProcessId, setSelectedProcessId] = useState(omsPrefill?.processId ?? "");
  const [woNumber, setWoNumber] = useState(omsPrefill?.woNumber ?? "");
  const [selectedPartId, setSelectedPartId] = useState(() => (omsPrefill ? items.find((i) => i.itemCode === omsPrefill.partNumber)?.id ?? "" : ""));
  const [customPartNumber, setCustomPartNumber] = useState(omsPrefill?.partNumber ?? "");
  const [partDescription, setPartDescription] = useState(omsPrefill?.partDescription ?? "");
  const [heatNumber, setHeatNumber] = useState(omsPrefill?.heatNumber ?? "");
  const [materialGrade, setMaterialGrade] = useState(omsPrefill?.materialGrade ?? "");
  const [materialType, setMaterialType] = useState<"PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "REWORK" | "">("");
  const [outwardQtyRw, setOutwardQtyRw] = useState(omsPrefill ? String(omsPrefill.qty) : "");
  const [returningFgQuantity, setReturningFgQuantity] = useState(omsPrefill ? String(omsPrefill.qty) : "");
  const [returnGatingQty, setReturnGatingQty] = useState("");
  const [outwardWeight, setOutwardWeight] = useState("");
  const [length, setLength] = useState("");
  const [width, setWidth] = useState("");
  const [height, setHeight] = useState("");

  // Pricing fields
  const [pricingBasis, setPricingBasis] = useState<"RM" | "FG">("RM");
  const [pricingUom, setPricingUom] = useState<"NOS" | "KG">("NOS");
  const [autoPricingNotice, setAutoPricingNotice] = useState<string | null>(null);
  const [ratePerQuantity, setRatePerQuantity] = useState(() => {
    if (!omsPrefill) return "";
    const known = items.find((i) => i.itemCode === omsPrefill.partNumber);
    return known?.rate ? String(known.rate) : "";
  });
  const [remarks, setRemarks] = useState(
    omsPrefill
      ? [
          omsPrefill.processName ? `Process: ${omsPrefill.processName}` : "",
          omsPrefill.stage ? `from ${omsPrefill.stage}` : "",
          omsPrefill.targetReturnStage ? `returns to ${omsPrefill.targetReturnStage}` : "",
        ].filter(Boolean).join(", ")
      : "",
  );

  // Line items for Tools / Company Property
  const [lineItems, setLineItems] = useState<LineItemState[]>([
    { itemCode: "", itemDescription: "", quantity: "1", uom: "NOS", conditionIn: "GOOD" },
  ]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploadingFile, setIsUploadingFile] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const selectedVendor = vendors.find((v) => v.id === selectedVendorId);
  const autoAppliedRateRef = useRef<string | null>(null);

  const suggestedPartNumbers = useMemo(
    () =>
      collectSuggestedPartNumbers(
        jobWorkPricings,
        selectedVendorId,
        selectedProcessId,
        items.map((i) => i.itemCode)
      ),
    [jobWorkPricings, selectedVendorId, selectedProcessId, items]
  );

  function handleMovementTypeChange(type: "MATERIAL" | "TOOL" | "COMPANY_PROPERTY") {
    setMovementType(type);
    setError(null);
    if (type === "MATERIAL") {
      setPurpose("JOB_WORK");
      setIsCommercialService(true);
    } else if (type === "TOOL") {
      setPurpose("REPAIR");
      setIsCommercialService(false);
    } else {
      setPurpose("OTHER");
      setIsCommercialService(false);
    }
  }

  useEffect(() => {
    if (movementType !== "MATERIAL") {
      setAutoPricingNotice(null);
      return;
    }

    const activePartNum =
      customPartNumber.trim() ||
      items.find((i) => i.id === selectedPartId)?.itemCode ||
      "";

    const result = findMatchingJobWorkPricing({
      pricings: jobWorkPricings,
      vendorId: selectedVendorId,
      processId: selectedProcessId,
      partNumber: activePartNum,
    });

    if (result) {
      const { match, suggestedProcessId } = result;
      if (suggestedProcessId && !selectedProcessId) {
        setSelectedProcessId(suggestedProcessId);
      }
      const nextRate = String(match.rate);
      autoAppliedRateRef.current = nextRate;
      setRatePerQuantity(nextRate);
      setPricingUom(resolvePricingUomMode(match.uom));
      const vName = vendors.find((v) => v.id === selectedVendorId)?.vendorName || "Vendor";
      const effProcessId = selectedProcessId || suggestedProcessId || match.processId;
      const pName = processes.find((p) => p.id === effProcessId)?.name || "Standard";
      setAutoPricingNotice(
        `✨ Auto-applied job work rate: ₹${match.rate.toFixed(2)} / ${match.uom} (${vName} • ${pName} • ${match.partNumber})`
      );
    } else {
      setAutoPricingNotice(null);
      if (autoAppliedRateRef.current !== null && ratePerQuantity === autoAppliedRateRef.current) {
        autoAppliedRateRef.current = null;
        const itemRate = items.find((i) => i.id === selectedPartId)?.rate;
        setRatePerQuantity(itemRate ? String(itemRate) : "");
      }
    }
  }, [
    movementType,
    selectedVendorId,
    selectedProcessId,
    selectedPartId,
    customPartNumber,
    jobWorkPricings,
    items,
    vendors,
    processes,
  ]);

  function handleVendorChange(vendorId: string) {
    setSelectedVendorId(vendorId);
  }

  function handlePartChange(partId: string) {
    setSelectedPartId(partId);
    if (!partId) {
      setPartDescription("");
      setRatePerQuantity("");
      autoAppliedRateRef.current = null;
      setAutoPricingNotice(null);
      return;
    }
    const foundItem = items.find((i) => i.id === partId);
    const itemCode = foundItem ? foundItem.itemCode : "";
    if (foundItem) {
      setCustomPartNumber(itemCode);
      setPartDescription(foundItem.description || foundItem.itemName || "");
      if (foundItem.rate) {
        autoAppliedRateRef.current = null;
        setRatePerQuantity(String(foundItem.rate));
      }
    }
  }

  function handleAssetSelect(index: number, assetId: string) {
    if (!assetId) return;
    const selectedAsset = assets.find((a) => a.id === assetId);
    if (!selectedAsset) return;

    const updated = [...lineItems];
    updated[index] = {
      ...updated[index],
      itemCode: selectedAsset.assetTag,
      itemDescription: `${selectedAsset.assetName}${selectedAsset.serialNumber ? ` (SN: ${selectedAsset.serialNumber})` : ""}`,
      assetMasterId: selectedAsset.id,
      quantity: "1",
      uom: "NOS",
    };
    setLineItems(updated);
  }

  function handleToolSelect(index: number, toolId: string) {
    if (!toolId) return;
    const selectedTool = tools.find((t) => t.id === toolId);
    if (!selectedTool) return;

    const updated = [...lineItems];
    updated[index] = {
      ...updated[index],
      itemCode: selectedTool.toolCode,
      itemDescription: `${selectedTool.toolName}${selectedTool.specification ? ` - ${selectedTool.specification}` : ""}`,
      uom: selectedTool.uom || "NOS",
      quantity: "1",
    };
    setLineItems(updated);
  }

  function handleToolInstanceSelect(index: number, instanceId: string, tool: ToolOption) {
    const instance = tool.instances.find((ins) => ins.id === instanceId);
    const updated = [...lineItems];
    if (instance) {
      updated[index] = {
        ...updated[index],
        toolInstanceId: instance.id,
        itemDescription: `${tool.toolName} (SN: ${instance.serialNumber})`,
      };
    } else {
      updated[index] = {
        ...updated[index],
        toolInstanceId: undefined,
        itemDescription: tool.toolName,
      };
    }
    setLineItems(updated);
  }

  function addLineItem() {
    setLineItems([...lineItems, { itemCode: "", itemDescription: "", quantity: "1", uom: "NOS", conditionIn: "GOOD" }]);
  }

  function removeLineItem(index: number) {
    if (lineItems.length <= 1) return;
    setLineItems(lineItems.filter((_, i) => i !== index));
  }

  function updateLineItem(index: number, field: keyof LineItemState, value: string) {
    const updated = [...lineItems];
    updated[index] = { ...updated[index], [field]: value };
    setLineItems(updated);
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploadingFile(true);
    setUploadNotice(null);
    setUploadError(null);

    try {
      const result = await parseExcelOrCsvFile(file);
      if (!result.rows || result.rows.length === 0) {
        setUploadError("No valid tool items found in the file. Ensure the Excel or CSV has 'Item Code' or 'Description' columns.");
        return;
      }

      // Check if current lineItems is empty or has only a single blank row
      const isCurrentBlank =
        lineItems.length === 0 ||
        (lineItems.length === 1 && !lineItems[0].itemCode.trim() && !lineItems[0].itemDescription.trim());

      const mappedItems: LineItemState[] = result.rows.map((row) => {
        const matchedTool = tools.find((t) => t.toolCode.toLowerCase() === row.itemCode.toLowerCase());
        return {
          itemCode: row.itemCode,
          itemDescription:
            row.itemDescription ||
            (matchedTool ? `${matchedTool.toolName}${matchedTool.specification ? ` - ${matchedTool.specification}` : ""}` : ""),
          quantity: row.quantity || "1",
          uom: row.uom || (matchedTool?.uom || "NOS"),
          conditionIn: row.conditionIn || "GOOD",
          toolInstanceId: undefined,
        };
      });

      if (isCurrentBlank) {
        setLineItems(mappedItems);
      } else {
        setLineItems([...lineItems, ...mappedItems]);
      }

      setUploadNotice(`Successfully imported ${result.totalParsed} tool item${result.totalParsed === 1 ? "" : "s"} from "${result.filename}". You can review or adjust them below.`);
    } catch (err: any) {
      setUploadError(err.message || "Failed to process uploaded spreadsheet file.");
    } finally {
      setIsUploadingFile(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }

  const isKg = pricingUom === "KG";
  const activePricingQty = isKg
    ? Number(outwardWeight || 0)
    : pricingBasis === "RM"
    ? Number(outwardQtyRw || 0)
    : Number(returningFgQuantity || 0);
  const calculatedAmount = (activePricingQty * Number(ratePerQuantity || 0)).toFixed(2);

  async function handleSubmit(submitForApproval: boolean) {
    setError(null);
    setSuccess(null);

    if (!preparedByName.trim()) return setError("Prepared By Name is required.");

    const partNum = customPartNumber.trim() || (items.find((i) => i.id === selectedPartId)?.itemCode || "");

    if (movementType === "MATERIAL") {
      if (!selectedVendorId) return setError("Supplier (Vendor) is mandatory for Material DCs.");
      if (!woNumber.trim()) return setError("WO ID (Work Order) is mandatory for Material DCs.");
      if (!partNum) return setError("Part Number is mandatory for Material DCs.");
      if (!heatNumber.trim()) return setError("Heat Number is mandatory for Material DCs.");
      if (!materialGrade.trim()) return setError("Material Grade is mandatory for Material DCs.");
      if (!materialType) return setError("Material Type is mandatory for Material DCs.");
      if (!outwardQtyRw || Number(outwardQtyRw) <= 0 || isNaN(Number(outwardQtyRw))) return setError("Outward Qty RM must be > 0 for Material DCs.");
      if (!returningFgQuantity || Number(returningFgQuantity) <= 0 || isNaN(Number(returningFgQuantity))) return setError("Returning FG Qty must be > 0 for Material DCs.");
      if (!outwardWeight || Number(outwardWeight) <= 0 || isNaN(Number(outwardWeight)) || !isFinite(Number(outwardWeight))) return setError("Weight (KG) is mandatory and must be greater than 0 for Material DCs.");
      if (!length || Number(length) <= 0 || isNaN(Number(length)) || !isFinite(Number(length))) return setError("Length (MM) is mandatory and must be greater than 0.");
      if (!width || Number(width) <= 0 || isNaN(Number(width)) || !isFinite(Number(width))) return setError("Width (MM) is mandatory and must be greater than 0.");
      if (!height || Number(height) <= 0 || isNaN(Number(height)) || !isFinite(Number(height))) return setError("Height (MM) is mandatory and must be greater than 0.");
      if (!pricingBasis) return setError("Please select a pricing basis for Material DCs.");
      const rateVal = parseFloat(ratePerQuantity);
      if (isNaN(rateVal) || rateVal <= 0) return setError("Rate Per Quantity must be greater than zero for Material DCs.");
    } else {
      // TOOL or COMPANY_PROPERTY
      if (!destinationDepartment.trim()) return setError("Destination Department is required.");
      if (!responsibleCustodian.trim()) return setError("Responsible Custodian is required.");
      if (isCommercialService && !selectedVendorId) return setError("Supplier / Vendor is required for Commercial Service DCs.");

      const validItems = lineItems.filter((item) => item.itemDescription.trim() !== "");
      if (validItems.length === 0) return setError("At least one item with a valid description is required.");
    }

    setLoading(true);

    const payloadItems = movementType !== "MATERIAL"
      ? lineItems
          .filter((item) => item.itemDescription.trim() !== "")
          .map((item) => ({
            itemCode: item.itemCode.trim() || undefined,
            itemDescription: item.itemDescription.trim(),
            quantity: Number(item.quantity || "1"),
            uom: item.uom.trim() || "NOS",
            conditionIn: item.conditionIn.trim() || undefined,
            toolInstanceId: item.toolInstanceId || undefined,
            assetMasterId: item.assetMasterId || undefined,
          }))
      : undefined;

    const payload: CreateDcInput = {
      movementType,
      isCommercialService: movementType === "MATERIAL" ? true : isCommercialService,
      destinationDepartment: movementType !== "MATERIAL" ? destinationDepartment.trim() : undefined,
      responsibleCustodian: movementType !== "MATERIAL" ? responsibleCustodian.trim() : undefined,
      vendorId: (movementType === "MATERIAL" || isCommercialService) ? selectedVendorId : undefined,
      woNumber: movementType === "MATERIAL" ? woNumber.trim() : undefined,
      partNumber: movementType === "MATERIAL" ? partNum : undefined,
      processId: selectedProcessId || undefined,
      rmQuantity: movementType === "MATERIAL" && outwardQtyRw ? parseFloat(outwardQtyRw) : undefined,
      returnFgQuantity: movementType === "MATERIAL" && returningFgQuantity ? parseFloat(returningFgQuantity) : undefined,
      returnGatingQty: movementType === "MATERIAL" && returnGatingQty !== "" ? parseFloat(returnGatingQty) : undefined,
      outwardWeight: movementType === "MATERIAL" && outwardWeight ? parseFloat(outwardWeight) : undefined,
      length: movementType === "MATERIAL" && length ? parseFloat(length) : undefined,
      width: movementType === "MATERIAL" && width ? parseFloat(width) : undefined,
      height: movementType === "MATERIAL" && height ? parseFloat(height) : undefined,
      dimensionUom: "MM",
      heatNumber: movementType === "MATERIAL" ? heatNumber.trim() : undefined,
      materialGrade: movementType === "MATERIAL" ? materialGrade.trim() : undefined,
      materialType: movementType === "MATERIAL" ? (materialType || undefined) : undefined,
      materialCategory: movementType === "MATERIAL" ? (materialType || undefined) : undefined,
      pricingBasis: movementType === "MATERIAL" ? pricingBasis : undefined,
      pricingUom,
      ratePerQuantity: (movementType === "MATERIAL" || isCommercialService) && ratePerQuantity ? parseFloat(ratePerQuantity) : undefined,
      department: department.trim(),
      preparedByName: preparedByName.trim(),
      purpose: movementType === "MATERIAL" ? "JOB_WORK" : (purpose || "OTHER"),
      expectedReturnDate: (movementType !== "MATERIAL" && returnRequired && expectedReturnDate) ? expectedReturnDate : undefined,
      remarks: remarks.trim() || undefined,
      submitForApproval,
      items: payloadItems,
      ...(omsPrefill ? { omsIntentId: omsPrefill.omsIntentId, ...(selectedProcessId ? { processId: selectedProcessId } : {}) } : {}),
    };

    const res = await createDc(payload);
    setLoading(false);

    if (!res.ok) {
      const fieldErrMsg = res.fieldErrors ? Object.entries(res.fieldErrors).map(([k, v]) => `${k}: ${v}`).join("; ") : "";
      setError(res.error ? (fieldErrMsg ? `${res.error} (${fieldErrMsg})` : res.error) : "An error occurred while creating Delivery Challan.");
    } else {
      if (submitForApproval && movementType === "MATERIAL") {
        setSuccess(`DC ${res.dcNumber} created and submitted for Manager Approval successfully.`);
      } else {
        setSuccess(`DC ${res.dcNumber} created as DRAFT (${movementType}) successfully.`);
      }
      setTimeout(() => router.push(`/dcs/${res.dcId}`), 600);
    }
  }

  return (
    <div className="space-y-6">
      {error && (
        <div className="flex items-center gap-2 rounded-md bg-red-50 p-3 text-sm text-red-700 border border-red-200 font-medium">
          <AlertCircle className="h-5 w-5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {success && (
        <div className="flex items-center gap-2 rounded-md bg-emerald-50 p-3 text-sm text-emerald-700 border border-emerald-200 font-medium">
          <CheckCircle2 className="h-5 w-5 flex-shrink-0" />
          <span>{success}</span>
        </div>
      )}

      {omsPrefill && (
        <div className="rounded-md border border-indigo-200 bg-indigo-50 p-3 text-xs text-indigo-900" data-testid="oms-prefill-banner">
          Pre-filled from the OMS vendor request for <strong>{omsPrefill.woNumber}</strong> ({omsPrefill.qty} pcs
          {omsPrefill.processName ? `, ${omsPrefill.processName}` : ""}).{" "}
          {!omsPrefill.vendorId && omsPrefill.vendorName
            ? `Vendor "${omsPrefill.vendorName}" is not in the Supplier Master, so choose the supplier yourself. `
            : ""}
          Fill in the weight, size and rate, then create the DC.
          <span className="mt-2 block text-slate-700">
            Pieces will come back to <strong>{omsPrefill.targetReturnStage || "the gate SCM chose"}</strong>
            {omsPrefill.heatNumber ? <> · heat <strong>{omsPrefill.heatNumber}</strong></> : null}.
          </span>
          {processes.length > 0 && (
            <label className="mt-2 flex items-center gap-2 text-slate-700">
              <span className="font-semibold">Process</span>
              <select
                data-testid="oms-process-select"
                value={selectedProcessId}
                onChange={(e) => setSelectedProcessId(e.target.value)}
                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs"
              >
                <option value="">-- Select process (reported to OMS) --</option>
                {processes.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      <form
        ref={containerRef as any}
        onKeyDown={handleKeyDown}
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit(true);
        }}
        className="space-y-6"
      >
        {/* SECTION 0: DC MOVEMENT CATEGORY SELECTION */}
        <div className="rounded-lg border-2 border-slate-900 bg-slate-900 text-white p-6 shadow-md space-y-4">
          <h2 className="text-xs font-bold uppercase tracking-widest text-slate-300 border-b border-slate-700 pb-2">
            Section 0: Delivery Challan Movement Category *
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <label
              className={`flex items-center gap-3 rounded-lg border-2 p-4 cursor-pointer transition-all ${
                movementType === "MATERIAL"
                  ? "bg-blue-600 border-white text-white shadow-lg"
                  : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
              }`}
            >
              <input
                type="radio"
                name="movementType"
                value="MATERIAL"
                checked={movementType === "MATERIAL"}
                onChange={() => handleMovementTypeChange("MATERIAL")}
                className="h-4 w-4 text-blue-600"
              />
              <div>
                <span className="block font-bold text-sm">A. MATERIAL / JOB WORK</span>
                <span className="text-[11px] opacity-80 block mt-0.5">
                  RM / FG, Heat No, Vendor Approval &amp; Quality Workflow
                </span>
              </div>
            </label>

            <label
              className={`flex items-center gap-3 rounded-lg border-2 p-4 cursor-pointer transition-all ${
                movementType === "TOOL"
                  ? "bg-indigo-600 border-white text-white shadow-lg"
                  : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
              }`}
            >
              <input
                type="radio"
                name="movementType"
                value="TOOL"
                checked={movementType === "TOOL"}
                onChange={() => handleMovementTypeChange("TOOL")}
                className="h-4 w-4 text-indigo-600"
              />
              <div>
                <span className="block font-bold text-sm">B. TOOLS MOVEMENT</span>
                <span className="text-[11px] opacity-80 block mt-0.5">
                  Fixtures, Dies, Patterns, Gauges &amp; Repair Custody Flow
                </span>
              </div>
            </label>

            <label
              className={`flex items-center gap-3 rounded-lg border-2 p-4 cursor-pointer transition-all ${
                movementType === "COMPANY_PROPERTY"
                  ? "bg-teal-600 border-white text-white shadow-lg"
                  : "bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700"
              }`}
            >
              <input
                type="radio"
                name="movementType"
                value="COMPANY_PROPERTY"
                checked={movementType === "COMPANY_PROPERTY"}
                onChange={() => handleMovementTypeChange("COMPANY_PROPERTY")}
                className="h-4 w-4 text-teal-600"
              />
              <div>
                <span className="block font-bold text-sm">C. COMPANY PROPERTY</span>
                <span className="text-[11px] opacity-80 block mt-0.5">
                  Assets, Instruments, Equipment &amp; Internal Custody
                </span>
              </div>
            </label>
          </div>

          {movementType !== "MATERIAL" && (
            <div className="pt-2 border-t border-slate-800 flex flex-col md:flex-row gap-4 items-start md:items-center justify-between">
              <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-amber-300">
                <input
                  type="checkbox"
                  checked={isCommercialService}
                  onChange={(e) => setIsCommercialService(e.target.checked)}
                  className="h-4 w-4 rounded text-amber-500"
                />
                <span>Is this a Commercial Paid Service / Repair? (Requires External Vendor &amp; Payment Approval)</span>
              </label>
            </div>
          )}
        </div>

        {/* SECTION 1: DC INFORMATION */}
        <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-700 border-b pb-2">
            Section 1: Delivery Challan Information
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Origin Department *</label>
              <select
                data-tally-id="department"
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                required
              >
                {departments.length > 0 ? (
                  departments.map((d) => (
                    <option key={d.id} value={d.name}>
                      {d.name} ({d.code})
                    </option>
                  ))
                ) : (
                  <>
                    <option value="PRODUCTION">PRODUCTION</option>
                    <option value="STORES">STORES</option>
                    <option value="FOUNDRY">FOUNDRY</option>
                    <option value="QUALITY">QUALITY</option>
                    <option value="MACHINING">MACHINING</option>
                    <option value="TOOLING">TOOLING</option>
                    <option value="MAINTENANCE">MAINTENANCE</option>
                  </>
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Prepared By Name *</label>
              <input
                type="text"
                value={preparedByName}
                onChange={(e) => setPreparedByName(e.target.value)}
                placeholder="Employee / User name"
                className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                required
              />
            </div>
          </div>

          {/* OTHER DC CUSTODY FIELDS */}
          {movementType !== "MATERIAL" && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-100">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Destination Department *</label>
                <input
                  type="text"
                  value={destinationDepartment}
                  onChange={(e) => setDestinationDepartment(e.target.value)}
                  placeholder="e.g. Maintenance / Tooling / Unit 2"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Responsible Custodian *</label>
                <input
                  type="text"
                  value={responsibleCustodian}
                  onChange={(e) => setResponsibleCustodian(e.target.value)}
                  placeholder="Custodian employee name"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Movement Purpose</label>
                <select
                  value={purpose}
                  onChange={(e: any) => setPurpose(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                >
                  <option value="REPAIR">REPAIR</option>
                  <option value="SUBCONTRACTING">SUBCONTRACTING</option>
                  <option value="SAMPLE">SAMPLE / DEMO</option>
                  <option value="TRIAL">TRIAL</option>
                  <option value="OTHER">OTHER CUSTODY MOVEMENT</option>
                </select>
              </div>

              <div className="md:col-span-3 flex flex-col sm:flex-row items-start sm:items-center gap-6 pt-2">
                <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-slate-700">
                  <input
                    type="checkbox"
                    checked={returnRequired}
                    onChange={(e) => setReturnRequired(e.target.checked)}
                    className="h-4 w-4 rounded text-blue-600 focus:ring-blue-500"
                  />
                  <span>Return Required (Item expected to return to company)</span>
                </label>

                {returnRequired && (
                  <div className="flex items-center gap-2">
                    <label className="text-xs font-semibold text-slate-700 whitespace-nowrap">Expected Return Date:</label>
                    <input
                      type="date"
                      value={expectedReturnDate}
                      onChange={(e) => setExpectedReturnDate(e.target.value)}
                      className="rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {/* VENDOR SELECTION (ONLY FOR MATERIAL OR COMMERCIAL SERVICES) */}
          {(movementType === "MATERIAL" || isCommercialService) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-slate-100">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Supplier / Vendor <span className="text-red-600">*</span>
                </label>
                <select
                  data-tally-id="supplier"
                  value={selectedVendorId}
                  onChange={(e) => handleVendorChange(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                  required
                >
                  <option value="">-- Select Supplier / Vendor --</option>
                  {vendors.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.vendorName} ({v.vendorCode})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-500 mb-1">Supplier Address (Snapshot)</label>
                <input
                  type="text"
                  readOnly
                  data-tally-skip="true"
                  value={selectedVendor ? formatVendorFullAddress(selectedVendor) : ""}
                  className="w-full rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600 focus:outline-none"
                  placeholder="Snapshot from Master Data"
                />
              </div>
            </div>
          )}
        </div>

        {/* SECTION 2: MATERIAL & WORK ORDER (FOR MATERIAL DCs ONLY) */}
        {movementType === "MATERIAL" && (
          <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm space-y-4">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-700 border-b pb-2">
              Section 2: Material &amp; Work Order Specification
            </h2>

            {/* Row 1: Identification & Process (3 columns) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">WO ID (Work Order Number) *</label>
                <input
                  type="text"
                  data-tally-id="woNumber"
                  value={woNumber}
                  onChange={(e) => setWoNumber(e.target.value)}
                  placeholder="e.g. WO-2026-001"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Part Number *</label>
                {items.length > 0 ? (
                  <select
                    data-tally-id="partNumber"
                    value={selectedPartId}
                    onChange={(e) => handlePartChange(e.target.value)}
                    className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                  >
                    <option value="">-- Select Part from Master --</option>
                    {items.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.itemCode} - {i.itemName}
                      </option>
                    ))}
                  </select>
                ) : (
                  <>
                    <input
                      type="text"
                      list="create-dc-part-suggestions"
                      data-tally-id="partNumber"
                      value={customPartNumber}
                      onChange={(e) => setCustomPartNumber(e.target.value)}
                      placeholder="e.g. WDB33, HIN16, BLV3"
                      className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono uppercase"
                      required
                    />
                    <datalist id="create-dc-part-suggestions">
                      {suggestedPartNumbers.map((part) => (
                        <option key={part} value={part} />
                      ))}
                    </datalist>
                  </>
                )}
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Job Work Standard *</label>
                <select
                  data-tally-id="processId"
                  value={selectedProcessId}
                  onChange={(e) => setSelectedProcessId(e.target.value)}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                >
                  <option value="">-- Select Job Work --</option>
                  {processes.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Row 2: Material & Heat Specifications (3 columns) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Material Type *</label>
                <select
                  data-tally-id="materialType"
                  value={materialType}
                  onChange={(e) => setMaterialType(e.target.value as "PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "REWORK" | "")}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                  required
                >
                  <option value="">-- Select Material Type --</option>
                  <option value="PRODUCTION">Production</option>
                  <option value="CONVERSION">Conversion</option>
                  <option value="CONTINUOUS_CASTING">Continuous Casting</option>
                  <option value="REWORK">Rework</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Material Grade *</label>
                <input
                  type="text"
                  data-tally-id="materialGrade"
                  value={materialGrade}
                  onChange={(e) => setMaterialGrade(e.target.value)}
                  placeholder="e.g. SG 500/7"
                  maxLength={60}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Heat Number *</label>
                <input
                  type="text"
                  value={heatNumber}
                  onChange={(e) => setHeatNumber(e.target.value)}
                  placeholder="e.g. HT-2026-X"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>
            </div>

            {/* Row 3: Quantities in NOS (3 columns) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2 border-t border-slate-100">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Outward Qty RM (NOS) *</label>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  value={outwardQtyRw}
                  onChange={(e) => setOutwardQtyRw(e.target.value)}
                  placeholder="Raw material quantity sent"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Expected Return FG Qty (NOS) *</label>
                <input
                  type="number"
                  step="0.001"
                  min="0"
                  value={returningFgQuantity}
                  onChange={(e) => setReturningFgQuantity(e.target.value)}
                  placeholder="Finished goods expected back"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Return Gattings (NOS)</label>
                <input
                  type="number"
                  step="1"
                  min="0"
                  value={returnGatingQty}
                  onChange={(e) => setReturnGatingQty(e.target.value)}
                  placeholder="e.g. 0 or 6"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                />
              </div>
            </div>

            {/* Row 4: Weight & Dimensions (4 columns) */}
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4 pt-2 border-t border-slate-100">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Weight (KG) *</label>
                <input
                  type="number"
                  step="0.001"
                  min="0.001"
                  data-tally-id="outwardWeight"
                  value={outwardWeight}
                  onChange={(e) => setOutwardWeight(e.target.value)}
                  placeholder="e.g. 150.500"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Length (MM) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  data-tally-id="length"
                  value={length}
                  onChange={(e) => setLength(e.target.value)}
                  placeholder="e.g. 250.00"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Width (MM) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  data-tally-id="width"
                  value={width}
                  onChange={(e) => setWidth(e.target.value)}
                  placeholder="e.g. 180.00"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Height (MM) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  data-tally-id="height"
                  value={height}
                  onChange={(e) => setHeight(e.target.value)}
                  placeholder="e.g. 120.00"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>
            </div>
          </div>
        )}

        {/* SECTION 2B: LINE ITEMS (FOR OTHER DCs: COMPANY PROPERTY & TOOLS) */}
        {movementType !== "MATERIAL" && (
          <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-700">
                    Section 2: {movementType === "COMPANY_PROPERTY" ? "Company Property Items" : "Tool Items"}
                  </h2>
                  <span className="inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-700 border border-slate-200">
                    {lineItems.length} {lineItems.length === 1 ? "Item" : "Items"}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  Add items manually or upload an Excel / CSV sheet for bulk tool transfers (subcontracting, regrinding, calibration).
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {/* Hidden File Input for Excel/CSV */}
                <input
                  type="file"
                  ref={fileInputRef}
                  accept=".xlsx,.xls,.csv"
                  className="hidden"
                  onChange={handleFileUpload}
                />

                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => downloadToolItemsTemplate()}
                  className="text-xs flex items-center gap-1.5 h-8 px-2.5 text-slate-700 hover:text-slate-900 border-slate-300"
                  title="Download sample Excel template (.xlsx)"
                >
                  <Download className="h-3.5 w-3.5 text-slate-500" />
                  <span>Download Template</span>
                </Button>

                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploadingFile}
                  className="text-xs flex items-center gap-1.5 h-8 px-2.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-300 font-medium"
                  title="Upload tool list from Excel (.xlsx/.xls) or CSV"
                >
                  {isUploadingFile ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                  )}
                  <span>Upload Excel / CSV</span>
                </Button>

                <Button
                  type="button"
                  variant="secondary"
                  onClick={addLineItem}
                  className="text-xs flex items-center gap-1 h-8 px-2.5"
                >
                  <Plus className="h-3.5 w-3.5" /> Add Row
                </Button>
              </div>
            </div>

            {/* Upload notifications */}
            {uploadNotice && (
              <div className="flex items-start justify-between rounded-md bg-emerald-50 border border-emerald-200 p-3 text-xs text-emerald-800">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  <span>{uploadNotice}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setUploadNotice(null)}
                  className="text-emerald-700 hover:text-emerald-900 font-bold ml-2 text-sm leading-none"
                  title="Dismiss notification"
                >
                  ✕
                </button>
              </div>
            )}

            {uploadError && (
              <div className="flex items-start justify-between rounded-md bg-red-50 border border-red-200 p-3 text-xs text-red-800">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 text-red-600 shrink-0" />
                  <span>{uploadError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setUploadError(null)}
                  className="text-red-700 hover:text-red-900 font-bold ml-2 text-sm leading-none"
                  title="Dismiss error"
                >
                  ✕
                </button>
              </div>
            )}

            <div className="space-y-4">
              {lineItems.map((item, idx) => (
                <div key={idx} className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
                  {/* MASTER SELECTOR (ASSET OR TOOL) IF AVAILABLE */}
                  {movementType === "COMPANY_PROPERTY" && assets.length > 0 && (
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                        Select Asset from AssetMaster (Optional Auto-Fill)
                      </label>
                      <select
                        value={item.assetMasterId || ""}
                        onChange={(e) => handleAssetSelect(idx, e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="">-- Select Asset from Master Data --</option>
                        {assets.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.assetTag} - {a.assetName} {a.serialNumber ? `(SN: ${a.serialNumber})` : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {movementType === "TOOL" && tools.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                          Select Tool from ToolMaster
                        </label>
                        <select
                          value={tools.find((t) => t.toolCode === item.itemCode)?.id || ""}
                          onChange={(e) => handleToolSelect(idx, e.target.value)}
                          className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium focus:ring-2 focus:ring-indigo-500"
                        >
                          <option value="">-- Select Tool --</option>
                          {tools.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.toolCode} - {t.toolName}
                            </option>
                          ))}
                        </select>
                      </div>

                      {tools.find((t) => t.toolCode === item.itemCode)?.instances.length ? (
                        <div>
                          <label className="block text-[11px] font-bold text-slate-600 uppercase mb-1">
                            Select Serial Number / Instance
                          </label>
                          <select
                            value={item.toolInstanceId || ""}
                            onChange={(e) =>
                              handleToolInstanceSelect(
                                idx,
                                e.target.value,
                                tools.find((t) => t.toolCode === item.itemCode)!
                              )
                            }
                            className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium"
                          >
                            <option value="">-- Select Instance --</option>
                            {tools
                              .find((t) => t.toolCode === item.itemCode)!
                              .instances.map((ins) => (
                                <option key={ins.id} value={ins.id}>
                                  SN: {ins.serialNumber} ({ins.currentStatus})
                                </option>
                              ))}
                          </select>
                        </div>
                      ) : null}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                    <div className="sm:col-span-3">
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Item Code / Tag</label>
                      <input
                        type="text"
                        value={item.itemCode}
                        onChange={(e) => updateLineItem(idx, "itemCode", e.target.value)}
                        placeholder="e.g. AST-001 / TL-99"
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono"
                      />
                    </div>

                    <div className="sm:col-span-4">
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Description *</label>
                      <input
                        type="text"
                        value={item.itemDescription}
                        onChange={(e) => updateLineItem(idx, "itemDescription", e.target.value)}
                        placeholder="Asset or Tool description"
                        className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium"
                        required
                      />
                    </div>

                    <div className="sm:col-span-2">
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Current Condition</label>
                      <select
                        value={item.conditionIn}
                        onChange={(e) => updateLineItem(idx, "conditionIn", e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs"
                      >
                        <option value="GOOD">GOOD</option>
                        <option value="REPAIR_REQUIRED">REPAIR REQUIRED</option>
                        <option value="CALIBRATION_DUE">CALIBRATION DUE</option>
                        <option value="DAMAGED">DAMAGED</option>
                        <option value="SCRAP">SCRAP</option>
                      </select>
                    </div>

                    <div className="sm:col-span-1">
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">Qty *</label>
                      <input
                        type="number"
                        step="0.001"
                        min="0.001"
                        value={item.quantity}
                        onChange={(e) => updateLineItem(idx, "quantity", e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs font-mono"
                        required
                      />
                    </div>

                    <div className="sm:col-span-1">
                      <label className="block text-[10px] font-bold text-slate-500 uppercase mb-0.5">UOM</label>
                      <input
                        type="text"
                        value={item.uom}
                        onChange={(e) => updateLineItem(idx, "uom", e.target.value)}
                        className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs uppercase"
                      />
                    </div>

                    <div className="sm:col-span-1 flex justify-end">
                      {lineItems.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeLineItem(idx)}
                          className="text-red-500 hover:text-red-700 p-1.5 rounded hover:bg-red-50"
                          title="Remove Row"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* SECTION 6: PRICING & COMMERCIAL (MATERIAL OR COMMERCIAL SERVICES) */}
        {(movementType === "MATERIAL" || isCommercialService) && (
          <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-6 shadow-sm space-y-4">
            <h2 className="text-sm font-bold uppercase tracking-wider text-blue-950 border-b border-blue-200 pb-2">
              Section 6: Pricing &amp; Commercial Terms
            </h2>

            {/* Auto-pricing indicator */}
            {autoPricingNotice && (
              <div className="flex items-center gap-2 rounded-lg bg-emerald-50 border border-emerald-300 p-3 text-xs text-emerald-900 font-medium shadow-sm">
                <Sparkles className="h-4 w-4 text-emerald-600 flex-shrink-0" />
                <span>{autoPricingNotice}</span>
              </div>
            )}

            {movementType === "MATERIAL" && (
              <div className="space-y-4">
                <div>
                  <label className="block text-xs font-bold text-slate-900 uppercase tracking-wide mb-1.5">
                    PRICING RATE UNIT / BASIS <span className="text-red-600">*</span>
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <label className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${pricingUom === "NOS" ? "bg-blue-100/70 border-blue-600 text-blue-950 font-bold" : "bg-white border-slate-300 text-slate-700"}`}>
                      <input
                        type="radio"
                        name="pricingUom"
                        value="NOS"
                        checked={pricingUom === "NOS"}
                        onChange={() => setPricingUom("NOS")}
                        className="h-4 w-4 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="text-xs">
                        <span className="block font-semibold">PER PIECE (NOS / NO)</span>
                        <span className="text-[11px] opacity-80">Rate applies per piece based on Outward or FG Qty</span>
                      </div>
                    </label>

                    <label className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${pricingUom === "KG" ? "bg-blue-100/70 border-blue-600 text-blue-950 font-bold" : "bg-white border-slate-300 text-slate-700"}`}>
                      <input
                        type="radio"
                        name="pricingUom"
                        value="KG"
                        checked={pricingUom === "KG"}
                        onChange={() => setPricingUom("KG")}
                        className="h-4 w-4 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="text-xs">
                        <span className="block font-semibold">PER KILOGRAM (₹ / KG)</span>
                        <span className="text-[11px] opacity-80">Rate applies per KG based on Material Weight ({outwardWeight || 0} KG)</span>
                      </div>
                    </label>
                  </div>
                </div>

                {pricingUom === "NOS" && (
                  <div>
                    <label className="block text-xs font-bold text-slate-900 uppercase tracking-wide mb-1.5">
                      PIECE QUANTITY BASIS <span className="text-red-600">*</span>
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <label className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${pricingBasis === "RM" ? "bg-blue-100/70 border-blue-600 text-blue-950 font-bold" : "bg-white border-slate-300 text-slate-700"}`}>
                        <input
                          type="radio"
                          name="pricingBasis"
                          value="RM"
                          checked={pricingBasis === "RM"}
                          onChange={() => setPricingBasis("RM")}
                          className="h-4 w-4 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="text-xs">
                          <span className="block font-semibold">RM QUANTITY</span>
                          <span className="text-[11px] opacity-80">Calculated using Outward Qty RM ({outwardQtyRw || 0} NOS)</span>
                        </div>
                      </label>

                      <label className={`flex items-center gap-3 rounded-lg border p-3 cursor-pointer transition-colors ${pricingBasis === "FG" ? "bg-blue-100/70 border-blue-600 text-blue-950 font-bold" : "bg-white border-slate-300 text-slate-700"}`}>
                        <input
                          type="radio"
                          name="pricingBasis"
                          value="FG"
                          checked={pricingBasis === "FG"}
                          onChange={() => setPricingBasis("FG")}
                          className="h-4 w-4 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="text-xs">
                          <span className="block font-semibold">RETURNING FG QUANTITY</span>
                          <span className="text-[11px] opacity-80">Calculated using Returning FG Qty ({returningFgQuantity || 0} NOS)</span>
                        </div>
                      </label>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Rate Per {pricingUom === "KG" ? "KG" : "Quantity"} (₹) <span className="text-red-600">*</span>
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={ratePerQuantity}
                  onChange={(e) => {
                    autoAppliedRateRef.current = null;
                    setRatePerQuantity(e.target.value);
                  }}
                  placeholder={`Rate in ₹ per ${pricingUom}`}
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  required
                />
              </div>

              {movementType === "MATERIAL" && (
                <div className="rounded-lg bg-white p-3 border border-slate-200 space-y-1">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block">Calculated Commercial Output</span>
                  <div className="text-xs space-y-0.5 font-sans">
                    <p className="text-slate-600">
                      Pricing Unit: <span className="font-bold text-slate-900">{pricingUom === "KG" ? "Weight (KG)" : (pricingBasis === "RM" ? "RM Quantity" : "Returning FG Quantity")}</span>
                    </p>
                    <p className="text-slate-600">
                      Applied Basis:{" "}
                      <span className="font-mono font-bold text-slate-900">
                        {pricingUom === "KG" ? `${outwardWeight || "0"} KG` : `${activePricingQty} NOS`}
                      </span>
                      {" × "}
                      Rate: <span className="font-mono font-bold text-slate-900">₹{ratePerQuantity || "0.00"}</span>
                    </p>
                    <p className="text-sm font-bold text-emerald-800 pt-1">
                      Calculated Amount: <span className="font-mono text-base">₹{calculatedAmount}</span>
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* SECTION 7: REMARKS */}
        <div className="rounded-lg border border-slate-200 bg-white p-6 shadow-sm space-y-4">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-700 border-b pb-2">
            Section 7: Remarks &amp; Instructions
          </h2>
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Remarks / Notes</label>
            <input
              type="text"
              data-tally-id="remarks"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Movement purpose, return instructions, or transport notes"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>
        </div>

        {/* ACTION BUTTONS */}
        <div className="flex flex-col sm:flex-row items-center justify-end gap-3 border-t pt-4">
          <Button
            type="button"
            variant="secondary"
            data-tally-id="cancelBtn"
            onClick={() => router.back()}
            disabled={loading}
            className="w-full sm:w-auto"
          >
            Cancel
          </Button>

          <Button
            type="button"
            variant="secondary"
            disabled={loading}
            data-tally-id="saveDraftBtn"
            onClick={() => handleSubmit(false)}
            className="w-full sm:w-auto border-slate-300 text-slate-700 hover:bg-slate-100 font-semibold px-5"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "SAVE AS DRAFT"}
          </Button>

          <Button
            type="button"
            disabled={loading}
            data-tally-id="submitApprovalBtn"
            onClick={() => handleSubmit(true)}
            className="w-full sm:w-auto bg-blue-700 hover:bg-blue-800 text-white font-bold px-6 shadow-sm"
          >
            {loading ? (
              <span className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                Submitting DC...
              </span>
            ) : (
              movementType === "MATERIAL"
                ? "CREATE & SUBMIT FOR APPROVAL"
                : `CREATE ${movementType} DC`
            )}
          </Button>
        </div>
      </form>
    </div>
  );
}