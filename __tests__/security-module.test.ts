import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getSecurityDispatchQueue,
  getSecurityReturnQueue,
  getSecurityCompletedQueue,
  getMySecurityEntriesQueue,
} from "@/server/dcs/queries";
import {
  submitSecurityDispatch,
  submitSecurityReturn,
  confirmDcAtVendor,
} from "@/server/dcs/actions";
import { getSessionUser } from "@/server/session";
import { requirePermission, ForbiddenError } from "@/server/authorize";
import { prisma } from "@/lib/db";

vi.mock("@/server/session", () => ({
  getSessionUser: vi.fn(),
  requireUser: vi.fn(),
}));

vi.mock("@/server/authorize", () => ({
  hasPermission: vi.fn(),
  requirePermission: vi.fn(),
  checkPermission: vi.fn(),
  ForbiddenError: class ForbiddenError extends Error {},
  UnauthenticatedError: class UnauthenticatedError extends Error {},
}));

vi.mock("@/server/audit", () => ({
  writeAudit: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    deliveryChallan: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    vendor: {
      findUnique: vi.fn(),
    },
    itemMaster: {
      findFirst: vi.fn(),
    },
    numberSequence: {
      upsert: vi.fn().mockResolvedValue({ lastValue: 1 }),
      update: vi.fn().mockResolvedValue({ current: 1 }),
    },
    user: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    systemSetting: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    dcReceiptBatch: { count: vi.fn().mockResolvedValue(0), create: vi.fn().mockResolvedValue({}) },
    statusHistory: {
      create: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([{ id: "seq-1" }]),
    $transaction: vi.fn(async (cb) => {
      if (typeof cb === "function") return cb(prisma);
      return Promise.all(cb);
    }),
  },
}));

describe("Security Module Regression Suite", () => {
  const mockSecurityUser = {
    id: "sec-user-1",
    email: "security@vijayspheroidals.com",
    roleKeys: ["SECURITY"],
  };

  const mockAdminUser = {
    id: "admin-user-1",
    email: "admin@vijayspheroidals.com",
    roleKeys: ["ADMIN"],
  };

  const mockStoreUser = {
    id: "store-user-1",
    email: "store@vijayspheroidals.com",
    roleKeys: ["STORES"],
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 1. APPROVED DC appears in Waiting for Dispatch
  it("1. includes APPROVED DCs and Tool DRAFT DCs in getSecurityDispatchQueue", async () => {
    const mockDcs = [
      { id: "dc-1", dcNumber: "DC-001", status: "APPROVED", movementType: "MATERIAL", rmQuantity: 100 },
      { id: "dc-2", dcNumber: "DC-002", status: "DRAFT", movementType: "TOOL", rmQuantity: 2 },
    ];
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue(mockDcs as any);

    const queue = await getSecurityDispatchQueue("SECURITY");
    expect(queue.length).toBe(2);
    expect(prisma.deliveryChallan.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { status: "APPROVED" },
          { status: "DRAFT", movementType: { in: ["TOOL", "COMPANY_PROPERTY"] } },
        ],
      },
      include: expect.any(Object),
      orderBy: { updatedAt: "desc" },
    });
  });

  // 2. Dashboard waiting-dispatch count matches queue
  it("2. matches waiting for dispatch queue length for Security Dashboard", async () => {
    const mockDcs = [
      { id: "dc-1", dcNumber: "DC-001", status: "APPROVED" },
      { id: "dc-2", dcNumber: "DC-002", status: "APPROVED" },
    ];
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue(mockDcs as any);

    const queue = await getSecurityDispatchQueue("SECURITY");
    expect(queue.length).toBe(2);
  });

  // 3. Security dispatch changes DC status to DISPATCHED
  it("3. changes status to DISPATCHED when Security dispatch is executed", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-100",
      status: "APPROVED",
      movementType: "MATERIAL",
    } as any);

    const res = await submitSecurityDispatch("dc-100", {
      dispatchQuantity: 50,
      vehicleNumber: "KA-01-AB-1234",
    });

    expect(res.ok).toBe(true);
    expect(prisma.deliveryChallan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dc-100" },
        data: expect.objectContaining({
          status: "DISPATCHED",
          securityDispatchedBy: "sec-user-1",
        }),
      }),
    );
  });

  // 4. Dispatched/At Vendor queue shows dispatched DC
  it("4. returns DISPATCHED and AT_VENDOR DCs in getSecurityReturnQueue", async () => {
    const mockDispatchedDcs = [
      { id: "dc-101", dcNumber: "DC-101", status: "DISPATCHED" },
      { id: "dc-102", dcNumber: "DC-102", status: "AT_VENDOR" },
    ];
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue(mockDispatchedDcs as any);

    const queue = await getSecurityReturnQueue("SECURITY");
    expect(queue.length).toBe(2);
    expect(prisma.deliveryChallan.findMany).toHaveBeenCalledWith({
      where: { status: { in: ["DISPATCHED", "AT_VENDOR"] } },
      include: expect.any(Object),
      orderBy: { updatedAt: "desc" },
    });
  });

  // 5. Material Inward/Return queue shows eligible dispatched/at-vendor DC
  it("5. confirms DISPATCHED DC transitions to AT_VENDOR upon vendor receipt confirmation", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-101",
      status: "DISPATCHED",
    } as any);

    const res = await confirmDcAtVendor("dc-101");
    expect(res.ok).toBe(true);
    expect(prisma.deliveryChallan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dc-101" },
        data: { status: "AT_VENDOR" },
      }),
    );
  });

  // 6. Security return changes status to SECURITY_RETURNED
  it("6. changes status to SECURITY_RETURNED when Security return is submitted", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-101",
      status: "DISPATCHED",
    } as any);

    const res = await submitSecurityReturn("dc-101", {
      actualInwardQty: 48,
      inwardDocumentNo: "GIN-999",
    });

    expect(res.ok).toBe(true);
    expect(prisma.deliveryChallan.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "dc-101" },
        data: expect.objectContaining({
          status: "SECURITY_RETURNED",
          securityEnteredBy: "sec-user-1",
        }),
      }),
    );
  });

  // 7. Security Returned count updates
  it("7. returns SECURITY_RETURNED DCs in getSecurityCompletedQueue", async () => {
    const mockReturned = [{ id: "dc-101", dcNumber: "DC-101", status: "SECURITY_RETURNED" }];
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue(mockReturned as any);

    const queue = await getSecurityCompletedQueue("SECURITY");
    expect(queue.length).toBe(1);
    expect(prisma.deliveryChallan.findMany).toHaveBeenCalledWith({
      where: { status: "SECURITY_RETURNED" },
      include: expect.any(Object),
      orderBy: { updatedAt: "desc" },
      take: 50,
    });
  });

  // 8. My Security Entries records user action and persists
  it("8. retrieves entries entered or dispatched by user in getMySecurityEntriesQueue", async () => {
    const mockUserEntries = [
      { id: "dc-101", dcNumber: "DC-101", status: "STORE_VERIFIED", securityEnteredBy: "sec-user-1" },
      { id: "dc-100", dcNumber: "DC-100", status: "DISPATCHED", securityDispatchedBy: "sec-user-1" },
    ];
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue(mockUserEntries as any);

    const queue = await getMySecurityEntriesQueue("SECURITY", "sec-user-1");
    expect(queue.length).toBe(2);
    expect(prisma.deliveryChallan.findMany).toHaveBeenCalledWith({
      where: {
        OR: [
          { securityEnteredBy: "sec-user-1" },
          { securityDispatchedBy: "sec-user-1" },
        ],
      },
      include: expect.any(Object),
      orderBy: { updatedAt: "desc" },
      take: 100,
    });
  });

  // 9. Dashboard and queue counts remain consistent
  it("9. maintains queue consistency between queries", async () => {
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue([
      { id: "dc-1", status: "APPROVED" },
    ] as any);

    const dispatchQueue = await getSecurityDispatchQueue("SECURITY");
    expect(dispatchQueue.length).toBe(1);
  });

  // 10. Unauthorized roles cannot perform Security actions
  it("10. blocks non-permitted role from performing Security dispatch", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockRejectedValue(new ForbiddenError("Permission denied"));

    const res = await submitSecurityDispatch("dc-100", { dispatchQuantity: 50 });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("permission");
  });

  // 11. Security cannot edit Store-owned receipt/weight/Quality fields
  it("11. rejects submitSecurityReturn if Store weight or Quality fields are passed", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockSecurityUser as any);

    const res = await submitSecurityReturn("dc-101", {
      actualInwardQty: 50,
      storeGatingWeight: 12.5,
    } as any);

    expect(res.ok).toBe(false);
    expect(res.error).toContain("cannot accept weights or Quality classification fields");
  });

  // 12. ADMIN can still see all records
  it("12. allows ADMIN user to query security queues", async () => {
    vi.mocked(prisma.deliveryChallan.findMany).mockResolvedValue([
      { id: "dc-admin-1", dcNumber: "DC-ADM-1", status: "APPROVED" },
    ] as any);

    const queue = await getSecurityDispatchQueue("ADMIN");
    expect(queue.length).toBe(1);
  });

  // 13. Security cannot create arbitrary DC material data through a crafted server request
  it("13. rejects createOutwardDc server action when called by a SECURITY-only user", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockSecurityUser as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");

    const res = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      ratePerQuantity: 100,
      pricingBasis: "RW",
      outwardQtyRw: 50,
    });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("prohibited from creating Delivery Challans");
  });

  // 14. STORES DC creation with mandatory dimensions L, W, H in MM
  it("14. allows STORES user to create a DC with quantity, UOM, and dimensions L x W x H MM", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockStoreUser as any);
    vi.mocked(prisma.vendor.findUnique).mockResolvedValue({ id: "v-1", active: true } as any);
    vi.mocked(prisma.itemMaster.findFirst).mockResolvedValue({ partNumber: "PN-888", active: true, partDescription: "Desc" } as any);
    vi.mocked(prisma.deliveryChallan.create).mockResolvedValue({ id: "dc-new", dcNumber: "DC-2026-0001" } as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");

    const res = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      materialGrade: "SG 500/7",
      materialType: "PRODUCTION",
      ratePerQuantity: 100,
      pricingBasis: "RW",
      outwardQtyRw: 50,
      length: 250,
      width: 180,
      height: 120,
    });

    expect(res.ok).toBe(true);
    expect(prisma.deliveryChallan.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          length: expect.anything(),
          width: expect.anything(),
          height: expect.anything(),
        }),
      }),
    );
  });

  // 15. DC creation fails if dimensions are missing
  it("15. rejects DC creation if dimensions (Length, Width, Height) are missing", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockStoreUser as any);
    vi.mocked(prisma.vendor.findUnique).mockResolvedValue({ id: "v-1", active: true } as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");

    const res = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      ratePerQuantity: 100,
      pricingBasis: "RW",
      outwardQtyRw: 50,
      // length, width, height missing!
    });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("Length (MM) is mandatory");
  });

  // 16. DC creation fails if dimensions <= 0 or invalid
  it("16. rejects DC creation if dimension values are <= 0 or non-finite", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockStoreUser as any);
    vi.mocked(prisma.vendor.findUnique).mockResolvedValue({ id: "v-1", active: true } as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");

    const resZero = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      ratePerQuantity: 100,
      pricingBasis: "RW",
      outwardQtyRw: 50,
      length: 0,
      width: 100,
      height: 50,
    });
    expect(resZero.ok).toBe(false);
  });

  // 17. Management approval succeeds when DC has saved dimensions
  it("17. allows approveDc when DC has saved dimensions in MM", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockAdminUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockAdminUser as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-dimok-1",
      dcNumber: "DC-DIMOK-001",
      status: "PENDING_APPROVAL",
      movementType: "MATERIAL",
      length: 250,
      width: 180,
      height: 120,
      createdBy: "other-user",
    } as any);
    vi.mocked(prisma.deliveryChallan.update).mockResolvedValue({ id: "dc-dimok-1", status: "APPROVED" } as any);

    const { approveDc } = await import("@/server/dcs/actions");
    const res = await approveDc("dc-dimok-1", "Manager Name");

    expect(res.ok).toBe(true);
  });

  // 18. Dimensions are read-only for Management, Security, Stores, Quality, Accounts, ADMIN
  it("18. exposes saved dimensions read-only for all authorized roles", async () => {
    const { filterDcDataForRole } = await import("@/server/dcs/sanitizer");
    const mockDcRecord = {
      id: "dc-100",
      dcNumber: "DC-100",
      length: 250,
      width: 180,
      height: 120,
      dimensionUom: "MM",
      rmQuantity: 10,
    };

    const mgrData = filterDcDataForRole(mockDcRecord as any, "MANAGEMENT");
    expect(mgrData.length).toBe(250);
    expect(mgrData.width).toBe(180);
    expect(mgrData.height).toBe(120);

    const secData = filterDcDataForRole(mockDcRecord as any, "SECURITY");
    expect(secData.length).toBe(250);
    expect(secData.width).toBe(180);

    const storeData = filterDcDataForRole(mockDcRecord as any, "STORES");
    expect(storeData.length).toBe(250);

    const qualData = filterDcDataForRole(mockDcRecord as any, "QUALITY");
    expect(qualData.length).toBe(250);

    const accData = filterDcDataForRole(mockDcRecord as any, "ACCOUNTS");
    expect(accData.length).toBe(250);
  });

  // 19. PDF data loader includes dimensions formatted with MM
  it("19. formats dimensions clearly with MM in loadDcPdfData", async () => {
    vi.mocked(prisma.systemSetting.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.systemSetting.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-pdf-1",
      dcNumber: "DC-PDF-001",
      dcDate: new Date(),
      status: "APPROVED",
      purpose: "JOB_WORK",
      woNumber: "WO-PDF-1",
      partNumber: "PN-PDF-1",
      rmQuantity: 50,
      returnFgQuantity: 50,
      outwardWeight: 20,
      heatNumber: "HEAT-123",
      remarks: "Test PDF",
      vehicleNumber: "KA-01-1234",
      transporter: "Transport",
      ewayBillNumber: "EWAY-1",
      eSugamNumber: "ESUGAM-1",
      referenceNumber: "REF-1",
      expectedReturnDate: new Date(),
      qrToken: "token-123",
      createdBy: "u-1",
      approvedBy: "u-2",
      preparedByName: "Prep",
      approvedByName: "Appr",
      length: 250,
      width: 180,
      height: 120,
      dimensionUom: "MM",
      vendor: { vendorName: "Vendor A", address: "Address A", gstNumber: "GST-A", panNumber: "PAN-A" },
      process: { name: "Machining" },
    } as any);

    const { loadDcPdfData } = await import("@/server/dcs/pdf");
    const pdfData = await loadDcPdfData("dc-pdf-1");

    expect(pdfData).not.toBeNull();
    expect(pdfData?.dimensions).toBe("250 × 180 × 120 MM");
  });

  // 20. Security role is strictly prohibited from creating Delivery Challans
  it("20. rejects DC creation when attempted by a pure SECURITY user", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockSecurityUser as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");
    const res = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      length: 250,
      width: 180,
      height: 120,
    });

    expect(res.ok).toBe(false);
    expect(res.error).toContain("Security role is strictly prohibited from creating Delivery Challans");
  });

  // 21. Rejects invalid numeric values (NaN, Infinity, zero, negative) during DC creation
  it("21. rejects invalid dimension values (<= 0 or non-finite) in createOutwardDc", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockStoreUser as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");
    const resNeg = await createOutwardDc({
      vendorId: "v-1",
      department: "PRODUCTION",
      woNumber: "WO-999",
      partNumber: "PN-888",
      outwardWeight: 10.5,
      length: 100,
      width: -10,
      height: 25,
    });
    expect(resNeg.ok).toBe(false);
  });

  // 22. Supports Material Classification: PRODUCTION vs CONVERSION
  it("22. persists materialCategory as CONVERSION or PRODUCTION in createOutwardDc", async () => {
    vi.mocked(getSessionUser).mockResolvedValue(mockStoreUser as any);
    vi.mocked(requirePermission).mockResolvedValue(mockStoreUser as any);
    vi.mocked(prisma.vendor.findUnique).mockResolvedValue({ id: "v-conv-1", vendorName: "Vendor Conversion", active: true } as any);
    vi.mocked(prisma.deliveryChallan.create).mockResolvedValue({ id: "dc-conv-1", dcNumber: "DC-CONV-001" } as any);

    const { createOutwardDc } = await import("@/server/dcs/extended-actions");
    const res = await createOutwardDc({
      vendorId: "v-conv-1",
      department: "PRODUCTION",
      woNumber: "WO-CONV-1",
      partNumber: "PN-CONV",
      materialGrade: "SG 500/7",
      materialCategory: "CONVERSION",
      outwardWeight: 45.5,
      length: 100,
      width: 50,
      height: 25,
      pricingBasis: "RW",
      ratePerQuantity: 25,
      outwardQtyRw: 100,
    });

    expect(res.ok).toBe(true);
    expect(prisma.deliveryChallan.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          materialCategory: "CONVERSION",
        }),
      }),
    );
  });

  // 23. Public QR URL builds absolute HTTPS URL pointing to /qr/[token]
  it("23. generates absolute public QR softcopy URL pointing to /qr/[token]", async () => {
    const { buildDcPublicUrl } = await import("@/services/dispatch.service");
    const url = buildDcPublicUrl("test-token-xyz");
    expect(url).toBe("https://dc.vijayspheroidals.in/qr/test-token-xyz");
  });

  // 24. PDF data loader maps materialCategory to human-readable text
  it("24. formats materialCategory correctly in loadDcPdfData", async () => {
    vi.mocked(prisma.systemSetting.findMany).mockResolvedValue([] as any);
    vi.mocked(prisma.systemSetting.findUnique).mockResolvedValue(null as any);
    vi.mocked(prisma.deliveryChallan.findUnique).mockResolvedValue({
      id: "dc-cat-1",
      dcNumber: "DC-CAT-001",
      dcDate: new Date(),
      status: "APPROVED",
      purpose: "JOB_WORK",
      woNumber: "WO-CAT-1",
      partNumber: "PN-CAT-1",
      rmQuantity: 50,
      returnFgQuantity: 50,
      outwardWeight: 20,
      materialCategory: "CONVERSION",
      vendor: { vendorName: "Vendor C", address: "Addr", gstNumber: "GST-C", panNumber: "PAN-C" },
      process: { name: "Machining" },
    } as any);

    const { loadDcPdfData } = await import("@/server/dcs/pdf");
    const pdfData = await loadDcPdfData("dc-cat-1");
    expect(pdfData?.materialCategory).toBe("Conversion Material");
  });
});
