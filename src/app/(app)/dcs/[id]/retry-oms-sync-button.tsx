"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { retryOmsSync } from "@/server/dcs/oms-sync-actions";
import { Button } from "@/components/ui/button";

export function RetryOmsSyncButton({ dcId }: { dcId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setMsg(null);
    const res = await retryOmsSync(dcId);
    setBusy(false);
    setMsg(res.ok ? `Sent ${res.sent ?? 0}, failed ${res.failed ?? 0}.` : res.error || "Could not retry.");
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2">
      <Button type="button" variant="secondary" disabled={busy} onClick={retry}>
        {busy ? "Retrying..." : "Retry sync"}
      </Button>
      {msg && <span className="text-xs text-slate-600">{msg}</span>}
    </span>
  );
}
