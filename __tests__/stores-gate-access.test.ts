import { describe, it, expect } from "vitest";
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS } from "@/config/permissions";
import { STORES_NAVIGATION } from "@/config/navigation";

describe("Stores can record gate inward and partial receipts", () => {
  it("has both the gate-return and store-verify permissions", () => {
    expect(DEFAULT_ROLE_PERMISSIONS.STORES).toContain(PERMISSIONS.SECURITY_RETURN);
    expect(DEFAULT_ROLE_PERMISSIONS.STORES).toContain(PERMISSIONS.STORE_VERIFY);
  });
  it("has navigation to the gate inward queue and both partial lists", () => {
    const hrefs = STORES_NAVIGATION.flatMap((s) => s.items.map((i) => i.href));
    expect(hrefs).toContain("/security/material-inward");
    expect(hrefs).toContain("/dcs?status=SECURITY_PARTIALLY_RETURNED");
    expect(hrefs).toContain("/dcs?status=PARTIALLY_RECEIVED");
  });
});
