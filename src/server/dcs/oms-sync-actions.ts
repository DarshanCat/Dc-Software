"use server";

import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { flushOmsEvents, isOmsSyncEnabled, parseGateQuantityMismatch } from "@/services/oms-sync.service";

/** Admin "Retry sync" on a DC page: re-send this DC's request events to OMS now, in order. */
export async function retryOmsSync(dcId: string): Promise<{ ok: boolean; error?: string; sent?: number; failed?: number }> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };
  if (!user.roleKeys?.includes("ADMIN")) return { ok: false, error: "Only an admin can retry the OMS sync." };
  if (!isOmsSyncEnabled()) return { ok: false, error: "OMS sync is switched off (OMS_SYNC_ENABLED)." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId }, select: { omsIntentId: true } });
  if (!dc?.omsIntentId) return { ok: false, error: "This DC was not created from an OMS request." };

  const result = await flushOmsEvents({ omsIntentId: dc.omsIntentId, force: true });
  revalidatePath(`/dcs/${dcId}`);
  return { ok: true, sent: result.sent, failed: result.failed };
}

/**
 * Admin "Accept OMS quantity & retry" on a DC page: when OMS's vendor-trips rejection says a different
 * quantity was already recorded at the gate, update this DC's dispatch quantity to match OMS's figure,
 * fix the already-built event payload (retry alone would just resend the same stale number), and retry.
 */
export async function reconcileVendorTripQuantity(dcId: string, eventId: string): Promise<{ ok: boolean; error?: string; sent?: number; failed?: number }> {
  const user = await getSessionUser();
  if (!user) return { ok: false, error: "Not signed in." };
  if (!user.roleKeys?.includes("ADMIN")) return { ok: false, error: "Only an admin can reconcile the OMS quantity." };
  if (!isOmsSyncEnabled()) return { ok: false, error: "OMS sync is switched off (OMS_SYNC_ENABLED)." };

  const event = await prisma.omsIntegrationEvent.findUnique({ where: { id: eventId } });
  if (!event || event.dcId !== dcId || event.eventType !== "vendor-trips") return { ok: false, error: "Event not found." };

  const gateQty = parseGateQuantityMismatch(event.lastError);
  if (!gateQty) return { ok: false, error: "This event's error does not state a gate quantity to reconcile with." };

  const dc = await prisma.deliveryChallan.findUnique({ where: { id: dcId }, select: { omsIntentId: true } });
  if (!dc?.omsIntentId) return { ok: false, error: "This DC was not created from an OMS request." };

  const payload = (event.payload && typeof event.payload === "object" ? event.payload : {}) as Record<string, unknown>;
  await prisma.$transaction([
    prisma.deliveryChallan.update({ where: { id: dcId }, data: { securityDispatchQuantity: new Prisma.Decimal(gateQty) } }),
    prisma.omsIntegrationEvent.update({
      where: { id: eventId },
      data: { payload: { ...payload, dispatched_qty: gateQty } as Prisma.InputJsonValue },
    }),
  ]);

  const result = await flushOmsEvents({ omsIntentId: dc.omsIntentId, force: true });
  revalidatePath(`/dcs/${dcId}`);
  return { ok: true, sent: result.sent, failed: result.failed };
}
