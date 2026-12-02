export interface JobWorkPricingRule {
  id: string;
  vendorId: string | null;
  processId: string;
  partNumber: string;
  uom: string;
  rate: number;
}

export interface PricingLookupResult {
  match: JobWorkPricingRule;
  matchType: "EXACT" | "WILDCARD" | "UNIQUE_VENDOR_PART";
  suggestedProcessId?: string;
}

export function normalizePricingPart(partNumber?: string | null): string {
  return (partNumber || "").trim().toUpperCase();
}

export function isWildcardPart(partNumber?: string | null): boolean {
  const norm = normalizePricingPart(partNumber);
  return norm === "ALL" || norm === "ALL PARTS" || norm.includes("ALL");
}

export function resolvePricingUomMode(uom?: string | null): "KG" | "NOS" {
  const clean = (uom || "").trim().toUpperCase();
  return clean === "KG" || clean === "KGS" ? "KG" : "NOS";
}

/**
 * Resolves the authoritative JobWorkPricing rule for a DC:
 * 1. Exact (vendorId + processId + partNumber)
 * 2. Wildcard (vendorId + processId + ALL / ALL PARTS)
 * 3. If processId is not yet selected, a unique non-wildcard match for (vendorId + partNumber)
 */
export function findMatchingJobWorkPricing({
  pricings,
  vendorId,
  processId,
  partNumber,
}: {
  pricings: JobWorkPricingRule[];
  vendorId?: string | null;
  processId?: string | null;
  partNumber?: string | null;
}): PricingLookupResult | null {
  if (!vendorId) return null;
  const cleanPart = normalizePricingPart(partNumber);

  if (processId) {
    if (cleanPart) {
      const exact = pricings.find(
        (p) =>
          p.vendorId === vendorId &&
          p.processId === processId &&
          !isWildcardPart(p.partNumber) &&
          normalizePricingPart(p.partNumber) === cleanPart
      );
      if (exact) return { match: exact, matchType: "EXACT" };
    }

    const wildcard = pricings.find(
      (p) =>
        p.vendorId === vendorId &&
        p.processId === processId &&
        isWildcardPart(p.partNumber)
    );
    if (wildcard) return { match: wildcard, matchType: "WILDCARD" };
    return null;
  }

  // If process is not yet picked, auto-resolve when Vendor + Part uniquely identify a single Job Work rule
  if (cleanPart) {
    const vendorPartMatches = pricings.filter(
      (p) =>
        p.vendorId === vendorId &&
        !isWildcardPart(p.partNumber) &&
        normalizePricingPart(p.partNumber) === cleanPart
    );
    if (vendorPartMatches.length === 1) {
      return {
        match: vendorPartMatches[0],
        matchType: "UNIQUE_VENDOR_PART",
        suggestedProcessId: vendorPartMatches[0].processId,
      };
    }
  }

  return null;
}

/**
 * Collects unique concrete Part IDs from JobWorkPricing rules and ItemMaster for form autocomplete.
 */
export function collectSuggestedPartNumbers(
  pricings: JobWorkPricingRule[],
  vendorId?: string,
  processId?: string,
  itemCodes: string[] = []
): string[] {
  const seen = new Set<string>();
  const prioritized: string[] = [];
  const secondary: string[] = [];

  for (const p of pricings) {
    const clean = normalizePricingPart(p.partNumber);
    if (!clean || isWildcardPart(clean)) continue;
    const isPriority =
      (!vendorId || p.vendorId === vendorId) &&
      (!processId || p.processId === processId);
    if (isPriority) {
      if (!seen.has(clean)) {
        seen.add(clean);
        prioritized.push(clean);
      }
    } else {
      secondary.push(clean);
    }
  }

  for (const code of [...secondary, ...itemCodes]) {
    const clean = normalizePricingPart(code);
    if (!clean || isWildcardPart(clean) || seen.has(clean)) continue;
    seen.add(clean);
    prioritized.push(clean);
  }

  return prioritized;
}
