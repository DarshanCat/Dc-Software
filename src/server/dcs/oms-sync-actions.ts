"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/db";
import { getSessionUser } from "@/server/session";
import { flushOmsEvents, isOmsSyncEnabled } from "@/services/oms-sync.service";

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
