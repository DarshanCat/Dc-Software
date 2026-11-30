"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * A step that was just queued is sent right after the response, so the panel can render a moment before it
 * is marked SENT. Refresh once shortly after to show the real state (no polling loop).
 */
export function OmsSyncRefreshOnce() {
  const router = useRouter();
  useEffect(() => {
    const t = setTimeout(() => router.refresh(), 2500);
    return () => clearTimeout(t);
  }, [router]);
  return null;
}
