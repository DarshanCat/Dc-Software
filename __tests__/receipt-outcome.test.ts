import { describe, it, expect } from "vitest";
import { decideReceiptOutcome } from "@/lib/receipt-outcome";

describe("decideReceiptOutcome", () => {
  it("is partial when fewer pieces than expected have arrived", () => {
    expect(decideReceiptOutcome({ expected: 60, cumulative: 30 })).toEqual({ isPartial: true, remaining: 30, reason: "short" });
  });
  it("is complete when the expected quantity has arrived (also within rounding)", () => {
    expect(decideReceiptOutcome({ expected: 60, cumulative: 60 }).isPartial).toBe(false);
    expect(decideReceiptOutcome({ expected: 60, cumulative: 59.9995 }).isPartial).toBe(false);
    expect(decideReceiptOutcome({ expected: 60, cumulative: 70 }).isPartial).toBe(false);
  });
  it("cannot tell when the expected quantity is unknown, and treats it as complete unless told otherwise", () => {
    expect(decideReceiptOutcome({ expected: 0, cumulative: 30 })).toMatchObject({ isPartial: false, reason: "unknown-expected" });
  });
  it("an explicit 'more to come' makes a batch partial even with no expected quantity, or when the count already matches", () => {
    expect(decideReceiptOutcome({ expected: 0, cumulative: 30, moreToCome: true })).toMatchObject({ isPartial: true, reason: "explicit-partial" });
    expect(decideReceiptOutcome({ expected: 60, cumulative: 60, moreToCome: true }).isPartial).toBe(true);
  });
  it("an explicit 'final' closes a short delivery, and wins over 'more to come'", () => {
    expect(decideReceiptOutcome({ expected: 60, cumulative: 30, finalReceipt: true })).toMatchObject({ isPartial: false, remaining: 30, reason: "explicit-final" });
    expect(decideReceiptOutcome({ expected: 60, cumulative: 30, finalReceipt: true, moreToCome: true }).isPartial).toBe(false);
  });
});
