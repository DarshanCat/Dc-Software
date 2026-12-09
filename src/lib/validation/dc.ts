import { z } from "zod";

// Shared numeric/string guards for DC transition payloads.
// The core goal is fail-closed: NaN, ±Infinity, or unparseable dates must
// NEVER reach `new Prisma.Decimal(...)` / `new Date(...)` inside actions.

export const MAX_QUANTITY = 1_000_000_000;
const MAX_TEXT = 500;

export const positiveQuantity = (message: string) =>
  z
    .number({ invalid_type_error: message })
    .finite(message)
    .min(0, message)
    .max(MAX_QUANTITY, message)
    .refine((n) => n > 0, { message });

export const nonNegativeQuantity = (message: string) =>
  z.number({ invalid_type_error: message }).finite(message).min(0, message).max(MAX_QUANTITY, message);

export const optionalFiniteNumber = (message: string) =>
  z.number({ invalid_type_error: message }).finite(message).max(1e12, message).nullable().optional();

export const optionalText = (message: string, max = MAX_TEXT) =>
  z.string({ invalid_type_error: message }).max(max, message).nullable().optional();

export const optionalDate = (message: string) =>
  z
    .union([
      z.literal(""),
      z.string().refine((s) => !Number.isNaN(Date.parse(s)), { message }),
    ])
    .nullable()
    .optional();

export const requiredDate = (message: string) =>
  z
    .string({ required_error: message, invalid_type_error: message })
    .refine((s) => s.trim().length > 0 && !Number.isNaN(Date.parse(s)), { message });

export const securityDispatchSchema = z.object({
  dispatchQuantity: positiveQuantity("Dispatch quantity must be greater than zero."),
  dispatchDate: optionalDate("Dispatch date is invalid."),
  dispatchTime: optionalText("Dispatch time is invalid.", 50),
  vehicleNumber: optionalText("Vehicle number is invalid.", 50),
  transporter: optionalText("Transporter is invalid.", 120),
  remarks: optionalText("Remarks are invalid."),
});

export const securityReturnSchema = z.object({
  actualInwardQty: positiveQuantity("Actual Inward Quantity must be greater than zero."),
  inwardDate: optionalDate("Inward date is invalid."),
  inwardDocumentNo: optionalText("Inward document number is invalid.", 100),
  invoiceNumber: optionalText("Invoice number is invalid.", 100),
  vehicleNumber: optionalText("Vehicle number is invalid.", 50),
  transporter: optionalText("Transporter is invalid.", 120),
  remarks: optionalText("Remarks are invalid."),
  moreToCome: z.boolean().optional(),
  finalReceipt: z.boolean().optional(),
});

export const storeVerificationSchema = z.object({
  storeReceivedQty: positiveQuantity("Store Received Quantity must be greater than zero."),
  storeReceivedDate: optionalDate("Store Received Date is invalid."),
  storeGatingWeight: optionalFiniteNumber("Store Gating Weight must be a valid number."),
  storeBoringWeight: optionalFiniteNumber("Store Boring Weight must be a valid number."),
  storeRemarks: optionalText("Store remarks are invalid."),
  finalReceipt: z.boolean().optional(),
  moreToCome: z.boolean().optional(),
});

export const custodianVerificationSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1, "Item id is required."),
        returnedQuantity: nonNegativeQuantity("Returned quantity must be a valid number."),
        conditionIn: optionalText("Condition is invalid.", 120),
      }),
    )
    .optional(),
  remarks: optionalText("Remarks are invalid."),
});

export const accountsPaymentEntrySchema = z.object({
  invoiceNumber: optionalText("Invoice Number is invalid.", 100),
  invoiceDate: optionalDate("Invoice Date is invalid."),
  invoiceAmount: optionalFiniteNumber("Invoice Amount must be a valid number.").refine(
    (n) => n === undefined || n === null || n > 0,
    { message: "Invoice Amount must be a valid number greater than zero." },
  ),
  paymentReferenceNumber: optionalText("Payment Reference Number is invalid.", 120),
  paymentDate: optionalDate("Payment Date is invalid."),
  paymentRemarks: optionalText("Payment remarks are invalid."),
});

export const transportDetailsSchema = z.object({
  vehicleNumber: optionalText("Vehicle number is invalid.", 50),
  transporter: optionalText("Transporter is invalid.", 120),
  ewayBillNumber: optionalText("E-Way Bill number is invalid.", 100),
  eSugamNumber: optionalText("E-Sugam number is invalid.", 100),
});

export const inwardReceiptSchema = z.object({
  actualInwardQty: positiveQuantity("Actual Inward Quantity must be greater than zero."),
  inwardDate: optionalDate("Inward date is invalid."),
  inwardDocumentNo: optionalText("Inward document number is invalid.", 100),
  invoiceNumber: optionalText("Invoice number is invalid.", 100),
  inwardGatingWeight: optionalFiniteNumber("Inward Gating Weight must be a valid number."),
  inwardBoringWeight: optionalFiniteNumber("Inward Boring Weight must be a valid number."),
  remarks: optionalText("Remarks are invalid."),
});

export const storeReceiptConfirmSchema = z.object({
  storeReceivedQty: positiveQuantity("Store Received Quantity must be greater than zero."),
  storeReceivedDate: optionalDate("Store Received Date is invalid."),
  storeGatingWeight: optionalFiniteNumber("Store Gating Weight must be a valid number."),
  storeBoringWeight: optionalFiniteNumber("Store Boring Weight must be a valid number."),
  storeRemarks: optionalText("Store remarks are invalid."),
  finalReceipt: z.boolean().optional(),
  moreToCome: z.boolean().optional(),
});

export const qualityInspectionSchema = z.object({
  goodQty: nonNegativeQuantity("Quality quantities (Good, Rejection, Scrap) cannot be negative."),
  rejectionQty: nonNegativeQuantity("Quality quantities (Good, Rejection, Scrap) cannot be negative."),
  scrapQty: nonNegativeQuantity("Quality quantities (Good, Rejection, Scrap) cannot be negative."),
  qualityDecision: z.enum(["PASSED", "PARTIAL_ACCEPTANCE", "REJECTED", "SCRAPPED"], {
    errorMap: () => ({ message: "Invalid quality decision." }),
  }),
  inspectionRemarks: optionalText("Inspection remarks are invalid."),
});

export const outwardDcSchema = z.object({
  movementType: z.enum(["MATERIAL", "TOOL", "COMPANY_PROPERTY"]).nullable().optional(),
  isCommercialService: z.boolean().nullable().optional(),
  destinationDepartment: optionalText("Destination department is invalid.", 120),
  responsibleCustodian: optionalText("Responsible custodian is invalid.", 120),
  vendorId: z.string().min(1, "Supplier (Vendor) is mandatory.").optional(),
  department: optionalText("Department is invalid.", 120),
  woNumber: optionalText("Work Order number is invalid.", 100),
  partNumber: optionalText("Part number is invalid.", 100),
  partDescription: optionalText("Part description is invalid."),
  materialGrade: optionalText("Material Grade is invalid.", 60),
  processId: optionalText("Process ID is invalid.", 50),
  materialType: z.enum(["PRODUCTION", "CONVERSION", "CONTINUOUS_CASTING", "REWORK"], { invalid_type_error: "Material Type must be Production, Conversion, Continuous Casting, or Rework." }).nullable().optional(),
  materialCategory: z.enum(["PRODUCTION", "CONVERSION", "CONTINUOUS_CASTING", "REWORK"]).default("PRODUCTION").optional(),
  pricingBasis: z.enum(["RW", "FG"]).nullable().optional(),
  ratePerQuantity: optionalFiniteNumber("Rate Per Quantity must be a valid number.").refine(
    (n) => n === undefined || n === null || n > 0,
    { message: "Rate Per Quantity must be greater than zero." },
  ),
  outwardWeight: optionalFiniteNumber("Outward Weight must be a valid number.").refine(
    (n) => n === undefined || n === null || n > 0,
    { message: "Outward Weight must be a valid number greater than zero." },
  ),
  outwardGatingWeight: optionalFiniteNumber("Outward Gating Weight must be a valid number."),
  outwardQtyRw: optionalFiniteNumber("Outward Qty (RW) must be a valid number.").refine(
    (n) => n === undefined || n === null || n > 0,
    { message: "Outward Qty RW must be greater than zero when Price Based On is RW Quantity." },
  ),
  returningFgQuantity: optionalFiniteNumber("Returning FG Qty must be a valid number.").refine(
    (n) => n === undefined || n === null || n > 0,
    { message: "Returning FG Qty must be greater than zero when Price Based On is Returning FG Quantity." },
  ),
  returnGatingQty: optionalFiniteNumber("Return Gattings must be a valid number."),
  rmUom: optionalText("RM UOM is invalid.", 20),
  fgUom: optionalText("FG UOM is invalid.", 20),
  dimensionUom: optionalText("Dimension UOM is invalid.", 20),
  length: optionalFiniteNumber("Length must be a valid number."),
  width: optionalFiniteNumber("Width must be a valid number."),
  height: optionalFiniteNumber("Height must be a valid number."),
  outwardBoringWeight: optionalFiniteNumber("Outward Boring Weight must be a valid number."),
  remarks: optionalText("Remarks are invalid."),
  purpose: optionalText("Purpose is invalid.", 40),
  submitForApproval: z.boolean().nullable().optional(),
});

/**
 * Weight (KG) is mandatory for MATERIAL Delivery Challans, entered by STORES at DC
 * creation time. It is NOT mandatory for TOOL/COMPANY_PROPERTY DCs, and it is a
 * distinct concept from the later Store/Security inward/gating/boring weights
 * (`storeGatingWeight`, `inwardGatingWeight`, etc.) - this only validates the
 * DC-level `outwardWeight` snapshot captured at creation.
 * Shared by both DC creation flows (createDc, createOutwardDc/updateOutwardDc) so
 * the rule cannot drift between them.
 */
export function validateMaterialWeightKg(
  movementType: string | null | undefined,
  outwardWeight: number | null | undefined,
): string | null {
  if (movementType !== "MATERIAL") return null;
  const message = "Weight (KG) is required and must be a positive number for Material DCs.";
  if (outwardWeight === undefined || outwardWeight === null) return message;
  if (!Number.isFinite(outwardWeight) || outwardWeight <= 0) return message;
  return null;
}

export const MAX_MATERIAL_GRADE_LENGTH = 60;

/**
 * Material Grade is mandatory for MATERIAL Delivery Challans (e.g. "SG 500/7",
 * "EN-GJS-500-7", "GG 25", "FG 260"). Not mandatory for TOOL/COMPANY_PROPERTY DCs.
 * Trims surrounding whitespace only - no format restriction on the grade text itself.
 */
export function validateMaterialGrade(
  movementType: string | null | undefined,
  materialGrade: string | null | undefined,
): string | null {
  if (movementType !== "MATERIAL") return null;
  const trimmed = (materialGrade ?? "").trim();
  if (!trimmed) return "Material Grade is required for Material DCs.";
  if (trimmed.length > MAX_MATERIAL_GRADE_LENGTH) {
    return `Material Grade cannot exceed ${MAX_MATERIAL_GRADE_LENGTH} characters.`;
  }
  return null;
}

export const MATERIAL_TYPES = ["PRODUCTION", "CONVERSION", "CONTINUOUS_CASTING", "REWORK"] as const;

/**
 * Material Type (PRODUCTION / CONVERSION / CONTINUOUS_CASTING / REWORK) is a business classification mandatory
 * for MATERIAL Delivery Challans, orthogonal to movementType. Not mandatory for
 * TOOL/COMPANY_PROPERTY DCs, mirroring validateMaterialGrade/validateMaterialWeightKg.
 */
export function validateMaterialType(
  movementType: string | null | undefined,
  materialType: string | null | undefined,
): string | null {
  if (movementType !== "MATERIAL") return null;
  if (!materialType) return "Material Type is required for Material DCs.";
  if (!(MATERIAL_TYPES as readonly string[]).includes(materialType)) {
    return "Material Type must be Production, Conversion, Continuous Casting, or Rework.";
  }
  return null;
}

export const createDcSchema = z.object({
  movementType: z.enum(["MATERIAL", "TOOL", "COMPANY_PROPERTY"]).default("MATERIAL"),
  isCommercialService: z.boolean().default(false),
  department: z.string().optional(),
  destinationDepartment: z.string().optional(),
  responsibleCustodian: z.string().optional(),
  woNumber: z.string().max(60).optional(),
  partNumber: z.string().trim().max(60).optional(),
  rmQuantity: z.coerce.number().optional(),
  returnFgQuantity: z.coerce.number().optional(),
  returnGatingQty: z.coerce
    .number({ invalid_type_error: "Return Gattings must be a valid number." })
    .finite("Return Gattings must be a valid, finite number.")
    .min(0, "Return Gattings must be greater than or equal to 0.")
    .optional(),
  outwardWeight: z.coerce
    .number({ invalid_type_error: "Weight (KG) must be a valid number." })
    .finite("Weight (KG) must be a valid, finite number.")
    .max(MAX_QUANTITY, "Weight (KG) is unreasonably large.")
    .optional(),
  length: z.coerce.number({ invalid_type_error: "Length (MM) must be a valid number." }).optional(),
  width: z.coerce.number({ invalid_type_error: "Width (MM) must be a valid number." }).optional(),
  height: z.coerce.number({ invalid_type_error: "Height (MM) must be a valid number." }).optional(),
  dimensionUom: z.string().default("MM"),
  heatNumber: z.string().trim().max(60).optional(),
  materialGrade: z.string().trim().max(MAX_MATERIAL_GRADE_LENGTH, `Material Grade cannot exceed ${MAX_MATERIAL_GRADE_LENGTH} characters.`).optional(),
  materialType: z.enum(MATERIAL_TYPES, { invalid_type_error: "Material Type must be Production, Conversion, Continuous Casting, or Rework." }).optional(),
  materialCategory: z.enum(["PRODUCTION", "CONVERSION", "CONTINUOUS_CASTING", "REWORK"]).default("PRODUCTION").optional(),
  submitForApproval: z.boolean().default(false).optional(),
  vendorId: z.string().optional(),
  processId: z.string().optional(),
  purpose: z.enum([
    "JOB_WORK", "MACHINING", "HEAT_TREATMENT", "SURFACE_TREATMENT",
    "REPAIR", "SAMPLE", "TRIAL", "SUBCONTRACTING", "OTHER",
  ]),
  pricingBasis: z.enum(["RM", "FG"]).optional(),
  pricingUom: z.string().optional(),
  ratePerQuantity: z.coerce.number().optional(),
  preparedByName: z.string().trim().min(1, "Prepared By Name is required.").max(100, "Prepared By Name cannot exceed 100 characters."),
  expectedReturnDate: z.string().optional(),
  ewayBillNumber: z.string().max(60).optional(),
  eSugamNumber: z.string().max(60).optional(),
  remarks: z.string().max(500).optional(),
  // Set when the DC is created from an OMS vendor request (see services/oms-sync.service.ts).
  omsIntentId: z.string().max(100).optional(),
  items: z.array(z.object({
    itemCode: z.string().optional(),
    itemDescription: z.string().min(1, "Item description is required"),
    quantity: z.coerce.number().positive("Quantity must be > 0"),
    weight: z.coerce.number({ invalid_type_error: "Weight (KG) must be a valid number." })
      .finite("Weight (KG) must be a valid finite number.")
      .gt(0, "Weight (KG) must be greater than 0.")
      .optional(),
    uom: z.string().default("NOS"),
    conditionIn: z.string().optional(),
    toolInstanceId: z.string().optional(),
    assetMasterId: z.string().optional(),
  })).optional(),
}).superRefine((val, ctx) => {
  if (val.movementType === "MATERIAL") {
    if (!val.vendorId || !val.vendorId.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Supplier / Vendor is required for Material DCs.", path: ["vendorId"] });
    }
    if (!val.woNumber || !val.woNumber.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "WO ID is required for Material DCs.", path: ["woNumber"] });
    }
    if (!val.partNumber || !val.partNumber.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Part Number is required for Material DCs.", path: ["partNumber"] });
    }
    if (!val.rmQuantity || val.rmQuantity <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "RM Qty must be > 0 for Material DCs.", path: ["rmQuantity"] });
    }
    if (!val.returnFgQuantity || val.returnFgQuantity <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Expected Return FG Qty must be > 0 for Material DCs.", path: ["returnFgQuantity"] });
    }
    if (!val.heatNumber || !val.heatNumber.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Heat Number is required for Material DCs.", path: ["heatNumber"] });
    }
    const gradeError = validateMaterialGrade(val.movementType, val.materialGrade);
    if (gradeError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: gradeError, path: ["materialGrade"] });
    }
    const effMaterialType = val.materialType || val.materialCategory;
    const materialTypeError = validateMaterialType(val.movementType, effMaterialType);
    if (materialTypeError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: materialTypeError, path: ["materialType"] });
    }
    const weightError = validateMaterialWeightKg(val.movementType, val.outwardWeight);
    if (weightError) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: weightError, path: ["outwardWeight"] });
    }
    if (!val.length || !Number.isFinite(val.length) || val.length <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Length (MM) is required and must be greater than 0.", path: ["length"] });
    }
    if (!val.width || !Number.isFinite(val.width) || val.width <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Width (MM) is required and must be greater than 0.", path: ["width"] });
    }
    if (!val.height || !Number.isFinite(val.height) || val.height <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Height (MM) is required and must be greater than 0.", path: ["height"] });
    }
    if (!val.pricingBasis) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Please select a pricing basis: RM Quantity or FG Quantity.", path: ["pricingBasis"] });
    }
    if (!val.ratePerQuantity || val.ratePerQuantity <= 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Rate Per Quantity must be greater than zero.", path: ["ratePerQuantity"] });
    }
  } else if (val.isCommercialService) {
    if (!val.vendorId || !val.vendorId.trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Supplier / Vendor is required for Commercial Service DCs.", path: ["vendorId"] });
    }
  }
});

export function firstIssueMessage(schema: z.ZodTypeAny, data: unknown): string | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    return result.error.issues[0]?.message ?? "Please review the submitted details.";
  }
  return null;
}