"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { createOutwardDc, CreateOutwardDcInput } from "@/server/dcs/extended-actions";
import { Button } from "@/components/ui/button";
import { Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { useTallyNavigation } from "@/hooks/use-tally-navigation";
import { formatVendorFullAddress } from "@/lib/vendor-address";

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

interface Props {
  vendors: VendorOption[];
  processes: { id: string; code: string; name: string }[];
}

export function OutwardDcForm({ vendors, processes }: Props) {
  const router = useRouter();
  const { containerRef, handleKeyDown } = useTallyNavigation({
    onValidationError: (_el, msg) => setError(msg),
  });

  const [selectedVendorId, setSelectedVendorId] = useState("");
  const [department, setDepartment] = useState("PRODUCTION");
  const [woNumber, setWoNumber] = useState("");
  const [partNumber, setPartNumber] = useState("");
  const [partDescription, setPartDescription] = useState("");
  const [materialGrade, setMaterialGrade] = useState("");
  const [materialType, setMaterialType] = useState<"PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "">("");
  const [pricingBasis, setPricingBasis] = useState<"RW" | "FG">("RW");
  const [ratePerQuantity, setRatePerQuantity] = useState<string>("");
  const [outwardWeight, setOutwardWeight] = useState<string>("");
  const [outwardGatingWeight, setOutwardGatingWeight] = useState<string>("");
  const [outwardQtyRw, setOutwardQtyRw] = useState<string>("");
  const [returningFgQuantity, setReturningFgQuantity] = useState<string>("");
  const [returnGatingQty, setReturnGatingQty] = useState<string>("");
  const [outwardBoringWeight, setOutwardBoringWeight] = useState<string>("");
  const [length, setLength] = useState<string>("");
  const [width, setWidth] = useState<string>("");
  const [height, setHeight] = useState<string>("");
  const [remarks, setRemarks] = useState("");

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const selectedVendor = vendors.find((v) => v.id === selectedVendorId);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    if (!selectedVendorId) return setError("Supplier (Vendor) is mandatory.");
    if (!woNumber.trim()) return setError("WO ID is mandatory.");
    if (!materialGrade.trim()) return setError("Material Grade is mandatory for Material DCs.");
    if (!materialType) return setError("Material Type is mandatory for Material DCs.");
    const weightVal = parseFloat(outwardWeight);
    if (!outwardWeight || !Number.isFinite(weightVal) || weightVal <= 0) {
      return setError("Weight (KG) is required and must be a positive number for Material DCs.");
    }
    if (!length || Number(length) <= 0 || isNaN(Number(length)) || !isFinite(Number(length))) return setError("Length (MM) is mandatory and must be greater than 0.");
    if (!width || Number(width) <= 0 || isNaN(Number(width)) || !isFinite(Number(width))) return setError("Width (MM) is mandatory and must be greater than 0.");
    if (!height || Number(height) <= 0 || isNaN(Number(height)) || !isFinite(Number(height))) return setError("Height (MM) is mandatory and must be greater than 0.");
    if (!pricingBasis) return setError("Please select a pricing basis: RW Quantity or Returning FG Quantity.");
    const rateVal = parseFloat(ratePerQuantity);
    if (isNaN(rateVal) || rateVal <= 0) return setError("Rate Per Quantity must be greater than zero.");
    if (pricingBasis === "RW") {
      const rwVal = parseFloat(outwardQtyRw);
      if (isNaN(rwVal) || rwVal <= 0) return setError("Outward Qty RW must be greater than zero when Price Based On is RW Quantity.");
    } else if (pricingBasis === "FG") {
      const fgVal = parseFloat(returningFgQuantity);
      if (isNaN(fgVal) || fgVal <= 0) return setError("Returning FG Qty must be greater than zero when Price Based On is Returning FG Quantity.");
    }

    setLoading(true);

    const payload: CreateOutwardDcInput = {
      vendorId: selectedVendorId,
      department,
      woNumber: woNumber.trim(),
      partNumber: partNumber.trim(),
      partDescription: partDescription.trim() || undefined,
      materialGrade: materialGrade.trim(),
      materialType: materialType || undefined,
      materialCategory: materialType || undefined,
      pricingBasis,
      ratePerQuantity: ratePerQuantity ? parseFloat(ratePerQuantity) : undefined,
      outwardWeight: outwardWeight ? parseFloat(outwardWeight) : undefined,
      outwardGatingWeight: outwardGatingWeight ? parseFloat(outwardGatingWeight) : undefined,
      outwardQtyRw: outwardQtyRw ? parseFloat(outwardQtyRw) : undefined,
      returningFgQuantity: returningFgQuantity ? parseFloat(returningFgQuantity) : undefined,
      returnGatingQty: returnGatingQty !== "" ? parseFloat(returnGatingQty) : undefined,
      outwardBoringWeight: outwardBoringWeight ? parseFloat(outwardBoringWeight) : undefined,
      length: length ? parseFloat(length) : undefined,
      width: width ? parseFloat(width) : undefined,
      height: height ? parseFloat(height) : undefined,
      dimensionUom: "MM",
      remarks: remarks.trim() || undefined,
    };

    const res = await createOutwardDc(payload);
    setLoading(false);

    if (!res.ok) {
      setError(res.error || "An error occurred while creating Outward DC.");
    } else {
      setSuccess(`Outward DC ${res.dcNumber} created successfully.`);
      setTimeout(() => router.push(`/dcs/${res.dcId}`), 1200);
    }
  }

  return (
    <form
      ref={containerRef as any}
      onKeyDown={handleKeyDown}
      onSubmit={handleSubmit}
      className="space-y-6 rounded-lg border border-slate-200 bg-white p-6 shadow-sm"
    >
      {error && (
        <div className="flex items-center gap-2 rounded-md bg-red-50 p-3 text-sm text-red-700 border border-red-200">
          <AlertCircle className="h-5 w-5 flex-shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {success && (
        <div className="flex items-center gap-2 rounded-md bg-emerald-50 p-3 text-sm text-emerald-700 border border-emerald-200">
          <CheckCircle2 className="h-5 w-5 flex-shrink-0" />
          <span>{success}</span>
        </div>
      )}

      {/* SECTION: SUPPLIER MASTER */}
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 mb-3 border-b pb-1">Supplier Master</h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Supplier Name *</label>
            <select
              data-tally-id="supplier"
              value={selectedVendorId}
              onChange={(e) => setSelectedVendorId(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            >
              <option value="">-- Select Supplier --</option>
              {vendors.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.vendorName} ({v.vendorCode})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Supplier Address (Auto-filled)</label>
            <input
              type="text"
              readOnly
              data-tally-skip="true"
              value={selectedVendor ? formatVendorFullAddress(selectedVendor) : ""}
              className="w-full rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600 focus:outline-none"
              placeholder="Auto-populated snapshot"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">GST Number (Auto-filled)</label>
            <input
              type="text"
              readOnly
              data-tally-skip="true"
              value={selectedVendor ? selectedVendor.gstNumber || "N/A" : ""}
              className="w-full rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600 focus:outline-none"
              placeholder="Auto-populated snapshot"
            />
          </div>
        </div>
      </div>

      {/* SECTION: WO & PART MASTER */}
      <div className="space-y-4">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 border-b pb-1">WO & Part Information</h2>

        {/* Material Classification: Production vs Conversion */}
        <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-2">
          <label className="block text-xs font-bold uppercase tracking-wider text-slate-700">
            Material Classification for Vendor *
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label
              className={`flex items-center gap-3 p-3 rounded-md border-2 cursor-pointer transition-all ${
                materialCategory === "PRODUCTION"
                  ? "bg-blue-50 border-blue-600 text-blue-900 font-bold shadow-sm"
                  : "bg-white border-slate-200 text-slate-700 hover:border-slate-300"
              }`}
            >
              <input
                type="radio"
                name="materialCategory"
                value="PRODUCTION"
                checked={materialCategory === "PRODUCTION"}
                onChange={() => setMaterialCategory("PRODUCTION")}
                className="h-4 w-4 text-blue-600"
              />
              <div>
                <span className="block text-xs font-bold">Production Material</span>
                <span className="text-[11px] text-slate-500 block">Standard production material sent for processing</span>
              </div>
            </label>

            <label
              className={`flex items-center gap-3 p-3 rounded-md border-2 cursor-pointer transition-all ${
                materialCategory === "CONVERSION"
                  ? "bg-purple-50 border-purple-600 text-purple-900 font-bold shadow-sm"
                  : "bg-white border-slate-200 text-slate-700 hover:border-slate-300"
              }`}
            >
              <input
                type="radio"
                name="materialCategory"
                value="CONVERSION"
                checked={materialCategory === "CONVERSION"}
                onChange={() => setMaterialCategory("CONVERSION")}
                className="h-4 w-4 text-purple-600"
              />
              <div>
                <span className="block text-xs font-bold">Conversion Material</span>
                <span className="text-[11px] text-slate-500 block">Conversion material sent for vendor transformation</span>
              </div>
            </label>

            <label
              className={`flex items-center gap-3 p-3 rounded-md border-2 cursor-pointer transition-all ${
                materialCategory === "CONTINUOUS_CASTING"
                  ? "bg-amber-50 border-amber-600 text-amber-900 font-bold shadow-sm"
                  : "bg-white border-slate-200 text-slate-700 hover:border-slate-300"
              }`}
            >
              <input
                type="radio"
                name="materialCategory"
                value="CONTINUOUS_CASTING"
                checked={materialCategory === "CONTINUOUS_CASTING"}
                onChange={() => setMaterialCategory("CONTINUOUS_CASTING")}
                className="h-4 w-4 text-amber-600"
              />
              <div>
                <span className="block text-xs font-bold">Continuous Casting</span>
                <span className="text-[11px] text-slate-500 block">Continuous casting material sent for vendor transformation</span>
              </div>
            </label>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Department *</label>
            <select
              data-tally-id="department"
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            >
              <option value="PRODUCTION">PRODUCTION</option>
              <option value="STORES">STORES</option>
              <option value="FOUNDRY">FOUNDRY</option>
              <option value="QUALITY">QUALITY</option>
              <option value="MACHINING">MACHINING</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">WO ID (Work Order) *</label>
            <input
              type="text"
              data-tally-id="woNumber"
              value={woNumber}
              onChange={(e) => setWoNumber(e.target.value)}
              placeholder="e.g. WO-2026-001"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Part Number *</label>
            <input
              type="text"
              data-tally-id="partNumber"
              value={partNumber}
              onChange={(e) => setPartNumber(e.target.value)}
              placeholder="e.g. PN-9988"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-500 mb-1">Part Description (Auto-filled)</label>
            <input
              type="text"
              readOnly
              disabled
              data-tally-skip="true"
              value={partDescription}
              placeholder="Auto-filled from Part Master"
              className="w-full rounded-md border border-slate-200 bg-slate-100 px-3 py-2 text-sm text-slate-700 focus:outline-none cursor-not-allowed font-medium"
            />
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
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Material Type *</label>
            <select
              data-tally-id="materialType"
              value={materialType}
              onChange={(e) => setMaterialType(e.target.value as "PRODUCTION" | "CONVERSION" | "CONTINUOUS_CASTING" | "")}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
              required
            >
              <option value="">-- Select Material Type --</option>
              <option value="PRODUCTION">Production</option>
              <option value="CONVERSION">Conversion</option>
                <option value="CONTINUOUS_CASTING">Continuous Casting</option>
            </select>
          </div>
        </div>
      </div>

      {/* SECTION: QUANTITY & WEIGHT DETAILS */}
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-500 mb-3 border-b pb-1">Quantity & Weight Details</h2>
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Outward Qty RW</label>
            <input
              type="number"
              step="0.001"
              min="0"
              data-tally-id="outwardQtyRw"
              value={outwardQtyRw}
              onChange={(e) => setOutwardQtyRw(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Returning FG Qty</label>
            <input
              type="number"
              step="0.001"
              min="0"
              data-tally-id="returningFgQuantity"
              value={returningFgQuantity}
              onChange={(e) => setReturningFgQuantity(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Return Gattings (NOS)</label>
            <input
              type="number"
              step="1"
              min="0"
              data-tally-id="returnGatingQty"
              value={returnGatingQty}
              onChange={(e) => setReturnGatingQty(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
              placeholder="e.g. 0 or 6"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Weight (KG) *</label>
            <input
              type="number"
              step="0.001"
              min="0.001"
              data-tally-id="outwardWeight"
              value={outwardWeight}
              onChange={(e) => setOutwardWeight(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Price Based On *</label>
            <select
              data-tally-id="pricingBasis"
              value={pricingBasis}
              onChange={(e) => setPricingBasis(e.target.value as "RW" | "FG")}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            >
              <option value="RW">RW Quantity</option>
              <option value="FG">Returning FG Quantity</option>
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Rate Per Quantity *</label>
            <input
              type="number"
              step="0.01"
              min="0.01"
              data-tally-id="ratePerQuantity"
              value={ratePerQuantity}
              onChange={(e) => setRatePerQuantity(e.target.value)}
              placeholder="e.g. 45.50"
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              required
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Outward Gating Weight (KG)</label>
            <input
              type="number"
              step="0.001"
              min="0"
              data-tally-id="outwardGatingWeight"
              value={outwardGatingWeight}
              onChange={(e) => setOutwardGatingWeight(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mt-4">
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">Outward Boring Weight (KG)</label>
            <input
              type="number"
              step="0.001"
              min="0"
              data-tally-id="outwardBoringWeight"
              value={outwardBoringWeight}
              onChange={(e) => setOutwardBoringWeight(e.target.value)}
              className="w-full rounded-md border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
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

      {/* SUBMIT BUTTON */}
      <div className="flex justify-end gap-3 border-t pt-4">
        <Button
          type="button"
          variant="secondary"
          data-tally-id="cancelBtn"
          onClick={() => router.back()}
          disabled={loading}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={loading}
          data-tally-id="submitBtn"
          className="bg-blue-600 hover:bg-blue-700 text-white font-medium px-6"
        >
          {loading ? (
            <span className="flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Creating Outward DC...
            </span>
          ) : (
            "Submit Outward DC"
          )}
        </Button>
      </div>
    </form>
  );
}
