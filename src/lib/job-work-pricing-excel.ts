import * as XLSX from "xlsx";

export interface ExportJobWorkPricingRow {
  vendorName: string;
  vendorCode: string;
  processName: string;
  processCode: string;
  partNumber: string;
  uom: string;
  rate: number;
  active: boolean;
  notes?: string | null;
  createdAt?: string;
}

export interface ExportPartMasterRateRow {
  partNumber: string;
  partDescription: string;
  pricingBasis: "RW" | "FG";
  ratePerQuantity: number | null;
  uom: string;
  active: boolean;
}

export function buildJobWorkPricingWorkbook(
  jobWorkRates: ExportJobWorkPricingRow[],
  partMasterRates: ExportPartMasterRateRow[] = []
): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();

  const jobWorkSheetRows = jobWorkRates.map((r, idx) => ({
    "S.No": idx + 1,
    "Vendor / Supplier": r.vendorName,
    "Vendor Code": r.vendorCode || "",
    "Job Work Standard": r.processName,
    "Standard Code": r.processCode || "",
    "Part ID": r.partNumber,
    "UOM": r.uom,
    "Rate (INR)": Number(r.rate.toFixed(2)),
    "Status": r.active ? "Active" : "Inactive",
    "Notes": r.notes || "",
    "Created Date": r.createdAt || "",
  }));

  const wsJobWork = XLSX.utils.json_to_sheet(
    jobWorkSheetRows.length > 0
      ? jobWorkSheetRows
      : [
          {
            "S.No": "",
            "Vendor / Supplier": "",
            "Vendor Code": "",
            "Job Work Standard": "",
            "Standard Code": "",
            "Part ID": "",
            "UOM": "",
            "Rate (INR)": "",
            "Status": "",
            "Notes": "",
            "Created Date": "",
          },
        ]
  );

  wsJobWork["!cols"] = [
    { wch: 6 },
    { wch: 32 },
    { wch: 14 },
    { wch: 28 },
    { wch: 16 },
    { wch: 20 },
    { wch: 8 },
    { wch: 12 },
    { wch: 10 },
    { wch: 28 },
    { wch: 14 },
  ];
  XLSX.utils.book_append_sheet(wb, wsJobWork, "Job Work Rates");

  const partSheetRows = partMasterRates.map((item, idx) => ({
    "S.No": idx + 1,
    "Part Number": item.partNumber,
    "Part Description": item.partDescription,
    "Price Based On": item.pricingBasis === "RW" ? "RM Quantity" : "Returning FG Quantity",
    "Standard Rate (INR)": item.ratePerQuantity != null ? Number(item.ratePerQuantity.toFixed(2)) : "",
    "UOM": item.uom,
    "Status": item.active ? "Active" : "Inactive",
  }));

  const wsParts = XLSX.utils.json_to_sheet(
    partSheetRows.length > 0
      ? partSheetRows
      : [
          {
            "S.No": "",
            "Part Number": "",
            "Part Description": "",
            "Price Based On": "",
            "Standard Rate (INR)": "",
            "UOM": "",
            "Status": "",
          },
        ]
  );

  wsParts["!cols"] = [
    { wch: 6 },
    { wch: 18 },
    { wch: 36 },
    { wch: 22 },
    { wch: 18 },
    { wch: 10 },
    { wch: 10 },
  ];
  XLSX.utils.book_append_sheet(wb, wsParts, "Part Master Rates");

  return wb;
}

export function downloadJobWorkPricingExcel(
  jobWorkRates: ExportJobWorkPricingRow[],
  partMasterRates: ExportPartMasterRateRow[] = [],
  filenamePrefix = "job_work_pricing_master"
) {
  const wb = buildJobWorkPricingWorkbook(jobWorkRates, partMasterRates);
  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `${filenamePrefix}_${stamp}.xlsx`);
}
