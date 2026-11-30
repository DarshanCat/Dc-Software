import { describe, it, expect, vi } from "vitest";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../src/server/dcs/actions", () => ({ createDc: vi.fn() }));
vi.mock("../src/server/dcs/extended-actions", () => ({ createOutwardDc: vi.fn() }));

const vendor = {
  id: "v1", vendorCode: "V-1", vendorName: "Acme HT", address: null, addressLine2: null, area: null,
  gstNumber: null, city: null, state: null, pincode: null, country: null,
};
const prefill = {
  omsIntentId: "intent-1", woNumber: "WO-9201", partNumber: "BRZ-BUSH-100", partDescription: "Bush", materialGrade: "SG 500-7",
  heatNumber: "H-771", qty: 120, vendorId: "v1", vendorName: "Acme HT", processName: "Stress relieving", stage: "F2", targetReturnStage: "FI", processId: "",
};

describe("New DC form pre-filled from an OMS vendor request", () => {
  it("shows the work order data and a banner naming the request", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(React.createElement(CreateDcForm, { vendors: [vendor], omsPrefill: prefill }));
    expect(html).toContain('data-testid="oms-prefill-banner"');
    expect(html).toContain("WO-9201");
    expect(html).toContain('value="BRZ-BUSH-100"');
    expect(html).toContain('value="H-771"');
    expect(html).toContain('value="SG 500-7"');
    expect(html).toContain('value="120"');
    expect(html).toContain("Process: Stress relieving, from F2, returns to FI");
  });

  it("v2: with no vendor or process from OMS it still works, shows the receive gate and heat, and lets Stores pick the process", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(
      React.createElement(CreateDcForm, {
        vendors: [vendor],
        processes: [{ id: "p1", name: "Stress relieving" }, { id: "p2", name: "Normalising" }],
        omsPrefill: { ...prefill, vendorId: "", vendorName: "", processName: "", processId: "" },
      }),
    );
    expect(html).toContain('data-testid="oms-prefill-banner"');
    expect(html).not.toContain("is not in the Supplier Master");     // nothing to match, so no warning
    expect(html).toContain("Pieces will come back to");
    expect(html).toContain("FI");
    expect(html).toContain("H-771");
    expect(html).toContain('data-testid="oms-process-select"');
    expect(html).toContain("Stress relieving");
    expect(html).toContain("Normalising");
  });

  it("preselects the process when OMS did send one that exists", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(
      React.createElement(CreateDcForm, { vendors: [vendor], processes: [{ id: "p1", name: "Stress relieving" }], omsPrefill: { ...prefill, processId: "p1" } }),
    );
    expect(html).toMatch(/<option value="p1" selected/);
  });

  it("a normal New DC form has no process picker", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(React.createElement(CreateDcForm, { vendors: [vendor], processes: [{ id: "p1", name: "X" }] }));
    expect(html).not.toContain("oms-process-select");
  });

  it("tells Stores to choose the supplier when the vendor is not in the master", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(
      React.createElement(CreateDcForm, { vendors: [vendor], omsPrefill: { ...prefill, vendorId: "", vendorName: "New Vendor Ltd" } }),
    );
    expect(html).toContain("New Vendor Ltd");
    expect(html).toContain("is not in the Supplier Master");
  });

  it("a normal New DC form has no banner and no pre-filled work order", async () => {
    const { CreateDcForm } = await import("../src/app/(app)/dcs/new/create-dc-form");
    const html = renderToStaticMarkup(React.createElement(CreateDcForm, { vendors: [vendor] }));
    expect(html).not.toContain("oms-prefill-banner");
    expect(html).not.toContain("WO-9201");
  });
});
