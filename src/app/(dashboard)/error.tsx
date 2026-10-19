"use client";

import { TriangleAlert } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";

// Safety net for any dashboard page that still throws while it renders (Next 16 error.js: the boundary hands the
// segment a `retry` function). The message and the stack are never shown: they can carry vendor text or IDs.
export default function DashboardError({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  useEffect(() => {
    console.error("dashboard render failed", error.digest ?? "no digest"); // the digest ties this to the server log; never the message
  }, [error]);

  return (
    <div
      role="alert"
      className="flex flex-col items-start gap-3 rounded-2xl border border-destructive/30 bg-destructive/5 p-5"
    >
      <p className="flex items-center gap-2 font-medium">
        <TriangleAlert className="size-4 text-destructive" aria-hidden /> Something went wrong loading this page
      </p>
      <p className="text-sm text-muted-foreground">
        Nothing was changed. Try again; if it keeps failing, tell an engineer.
      </p>
      <Button variant="outline" size="sm" onClick={() => retry()}>
        Try again
      </Button>
    </div>
  );
}
