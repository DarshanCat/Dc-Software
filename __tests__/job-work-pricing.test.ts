import { describe, it, expect } from "vitest";
import * as XLSX from "xlsx";
import {
  findMatchingJobWorkPricing,
  collectSuggestedPartNumbers,
  resolvePricingUomMode,
  type JobWorkPricingRule,
} from "../src/lib/job-work-pricing";
import { buildJobWorkPricingWorkbook } from "../src/lib/job-work-pricing-excel";

describe("Job Work Pricing Auto-Match, Suggestions, and Excel Export", () => {
  const samplePricings: JobWorkPricingRule[] = [
    {
      id: "1",
      vendorId: "v-steel",
      processId: "p-cut",
      partNumber: "ADN2",
      uom: "NO",
      rate: 600,
    },
    {
      id: "2",
      vendorId: "v-steel",
      processId: "p-cut",
      partNumber: "REJECTION CUTTING",
      uom: "KGS",
      rate: 8,
    },
    {
      id: "3",
      vendorId: "v-shine",
      processId: "p-anneal",
      partNumber: "ALL PARTS",
      uom: "KG",
      rate: 7.5,
    },
    {
      id: "4",
      vendorId: "v-ns",
      processId: "p-zinc",
      partNumber: "HIN21",
      uom: "KG",
      rate: 55,
    },
    {
      id: "5",
      vendorId: "v-anugraha",
      processId: "p-notch",
      partNumber: "WDB33",
      uom: "NO",
      rate: 15,
    },
  ];

  function calculateAmount(pricingUom: string, rate: number, weightKg: number, qtyNos: number) {
    const isKg = resolvePricingUomMode(pricingUom) === "KG";
    const usedQty = isKg ? weightKg : qtyNos;
    return Number((usedQty * rate).toFixed(2));
  }

  it("accurately matches exact vendor + process + part number for piece pricing", () => {
    const res = findMatchingJobWorkPricing({
      pricings: samplePricings,
      vendorId: "v-steel",
      processId: "p-cut",
      partNumber: " adn2 ",
    });
    expect(res?.matchType).toBe("EXACT");
    expect(res?.match.rate).toBe(600);
    expect(res?.match.uom).toBe("NO");
    expect(calculateAmount(res!.match.uom, res!.match.rate, 120, 5)).toBe(3000);
  });

  it("accurately matches exact vendor + process + part number for KG pricing", () => {
    const res = findMatchingJobWorkPricing({
      pricings: samplePricings,
      vendorId: "v-ns",
      processId: "p-zinc",
      partNumber: "HIN21",
    });
    expect(res?.matchType).toBe("EXACT");
    expect(res?.match.rate).toBe(55);
    expect(resolvePricingUomMode(res?.match.uom)).toBe("KG");
    expect(calculateAmount(res!.match.uom, res!.match.rate, 100, 10)).toBe(5500);
  });

  it("accurately falls back to ALL PARTS wildcard for annealing even with custom or empty part", () => {
    const res = findMatchingJobWorkPricing({
      pricings: samplePricings,
      vendorId: "v-shine",
      processId: "p-anneal",
      partNumber: "CUSTOM_PART_999",
    });
    expect(res?.matchType).toBe("WILDCARD");
    expect(res?.match.rate).toBe(7.5);
    expect(res?.match.uom).toBe("KG");
    expect(calculateAmount(res!.match.uom, res!.match.rate, 200, 25)).toBe(1500);
  });

  it("auto-suggests processId and applies pricing when Vendor + Part uniquely identify a rule", () => {
    const res = findMatchingJobWorkPricing({
      pricings: samplePricings,
      vendorId: "v-anugraha",
      processId: "",
      partNumber: "wdb33",
    });
    expect(res?.matchType).toBe("UNIQUE_VENDOR_PART");
    expect(res?.suggestedProcessId).toBe("p-notch");
    expect(res?.match.rate).toBe(15);
    expect(res?.match.uom).toBe("NO");
  });

  it("returns null when vendor or process does not have a matching rule", () => {
    const res = findMatchingJobWorkPricing({
      pricings: samplePricings,
      vendorId: "v-other",
      processId: "p-cut",
      partNumber: "ADN2",
    });
    expect(res).toBeNull();
  });

  it("collects concrete suggested part numbers prioritizing selected vendor and excluding ALL PARTS", () => {
    const parts = collectSuggestedPartNumbers(samplePricings, "v-ns", "p-zinc", ["EXTRA1"]);
    expect(parts[0]).toBe("HIN21");
    expect(parts).toContain("WDB33");
    expect(parts).toContain("EXTRA1");
    expect(parts).not.toContain("ALL PARTS");
  });

  it("builds a valid Excel workbook with Job Work Rates and Part Master Rates sheets", () => {
    const wb = buildJobWorkPricingWorkbook(
      [
        {
          vendorName: "ANUGRAHA ENTERPRISES",
          vendorCode: "V001",
          processName: "For Notching",
          processCode: "NOTCH",
          partNumber: "WDB33",
          uom: "NO",
          rate: 15,
          active: true,
          notes: "Standard rate",
          createdAt: "2026-12-02",
        },
      ],
      [
        {
          partNumber: "PART-101",
          partDescription: "Cast Bracket",
          pricingBasis: "RW",
          ratePerQuantity: 42.5,
          uom: "NOS",
          active: true,
        },
      ]
    );

    expect(wb.SheetNames).toEqual(["Job Work Rates", "Part Master Rates"]);
    const jobWorkRows = XLSX.utils.sheet_to_json<Record<string, any>>(wb.Sheets["Job Work Rates"]);
    expect(jobWorkRows).toHaveLength(1);
    expect(jobWorkRows[0]["Part ID"]).toBe("WDB33");
    expect(jobWorkRows[0]["Rate (INR)"]).toBe(15);

    const partRows = XLSX.utils.sheet_to_json<Record<string, any>>(wb.Sheets["Part Master Rates"]);
    expect(partRows).toHaveLength(1);
    expect(partRows[0]["Part Number"]).toBe("PART-101");
    expect(partRows[0]["Standard Rate (INR)"]).toBe(42.5);
  });
});
