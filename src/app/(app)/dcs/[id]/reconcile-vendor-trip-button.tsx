"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { reconcileVendorTripQuantity } from "@/server/dcs/oms-sync-actions";
import { Button } from "@/components/ui/button";

export function ReconcileVendorTripButton({ dcId, eventId, gateQty }: { dcId: string; eventId: string; gateQty: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function reconcile() {
    setBusy(true);
    setMsg(null);
    const res = await reconcileVendorTripQuantity(dcId, eventId);
    setBusy(false);
    setMsg(res.ok ? `Sent ${res.sent ?? 0}, failed ${res.failed ?? 0}.` : res.error || "Could not reconcile.");
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2">
      <Button type="button" variant="secondary" disabled={busy} onClick={reconcile}>
        {busy ? "Reconciling..." : `Accept OMS quantity (${gateQty}) & retry`}
      </Button>
      {msg && <span className="text-xs text-slate-600">{msg}</span>}
    </span>
  );
}
