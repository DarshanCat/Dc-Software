/**
 * Decides whether a receipt batch (Security gate-in or Store verification) completes the DC or leaves it partial.
 *
 * `expected` is what the system believes is still due in total (0 when it is unknown or hidden from the role).
 * The person entering the batch can always say so explicitly: `moreToCome` = more material is still coming,
 * `finalReceipt` = nothing more is coming, close it as it is. Explicit choices win over the arithmetic, so a DC
 * whose expected quantity is missing can still be received in batches.
 */
export function decideReceiptOutcome(input: {
  expected: number;
  cumulative: number;
  moreToCome?: boolean;
  finalReceipt?: boolean;
}): { isPartial: boolean; remaining: number; reason: "explicit-partial" | "explicit-final" | "short" | "complete" | "unknown-expected" } {
  const remaining = Math.max(input.expected - input.cumulative, 0);
  if (input.finalReceipt) return { isPartial: false, remaining, reason: "explicit-final" };
  if (input.moreToCome) return { isPartial: true, remaining, reason: "explicit-partial" };
  if (input.expected <= 0) return { isPartial: false, remaining, reason: "unknown-expected" };
  if (input.cumulative >= input.expected - 0.001) return { isPartial: false, remaining, reason: "complete" };
  return { isPartial: true, remaining, reason: "short" };
}
