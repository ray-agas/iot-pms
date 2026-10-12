import { ExternalLink, LockKeyhole } from "lucide-react";
import type { Metadata } from "next";

import { FilterBar } from "@/components/filter-bar";
import { FadeIn } from "@/components/motion";
import { pinsByCabin, type StayPin } from "@/server/application/stay-pins";
import { getPmsAdminUrl } from "@/server/config";

export const metadata: Metadata = { title: "PINs · Access Platform" };

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const STATUS: Record<string, string> = {
  pending: "Waiting to be sent",
  installed: "On the lock",
  updating: "Window changing",
  revoking: "Being removed",
  revoked: "Removed",
  failed: "Failed",
  unknown: "Unknown",
};
const METHOD = { standard: "Custom PIN · Bridge", offline: "algoPIN · offline" } as const;
const REASON: Record<string, string> = {
  checkout: "check-out",
  cancel: "cancelled",
  lost_pin: "lost PIN",
  other: "other",
};
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// R5 (the user, 2026-10-09): the PINs Bobobox PMS asked for, by cabin, then booking code. Read-only: removing a PIN is the
// PMS's (or, in an emergency, the PIN vault's on the Access page).
export default async function PinsPage({ searchParams }: { searchParams: Promise<Params> }) {
  const q = one((await searchParams).q);
  const { cabins, truncated } = await pinsByCabin(undefined, { q, pmsAdminUrl: getPmsAdminUrl() });

  return (
    <div className="flex flex-col gap-6">
      <FadeIn>
        <p className="flex items-center gap-2 text-sm font-medium text-primary">
          <LockKeyhole className="size-4" aria-hidden /> From Bobobox PMS
        </p>
        <h1 className="text-2xl font-semibold tracking-tight md:text-3xl">PINs</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Each stay&apos;s PIN, by cabin and booking code: where it is, its window, and how often it opened the door.
        </p>
      </FadeIn>

      <FilterBar placeholder="Booking code or cabin code" selects={[]} />

      {truncated && (
        <p role="status" className="text-sm text-muted-foreground">
          Showing the newest 200 PINs. Search by booking code or cabin code to find an older one.
        </p>
      )}

      {cabins.length === 0 ? (
        <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
          {q ? "No PIN for this code." : "No PINs yet."}
        </p>
      ) : (
        cabins.map((c) => (
          <section key={c.cabinId} aria-labelledby={`cabin-${c.cabinId}`} className="flex flex-col gap-3">
            <h2 id={`cabin-${c.cabinId}`} className="font-semibold">
              {c.cabinName} · {c.cabinCode}
              {c.siteName && <span className="ml-2 text-sm font-normal text-muted-foreground">{c.siteName}</span>}
            </h2>
            <ul className="flex flex-col gap-3">
              {c.bookings.map((b) => (
                <li key={b.bookingCode} className="rounded-2xl border bg-card p-4">
                  <h3 className="flex flex-wrap items-center gap-2 font-mono font-semibold">
                    {b.bookingCode}
                    {b.pmsUrl && (
                      <a
                        href={b.pmsUrl}
                        className="inline-flex items-center gap-1 font-sans text-sm font-normal text-primary underline-offset-4 hover:underline"
                      >
                        In Bobobox PMS <ExternalLink className="size-3.5" aria-hidden />
                      </a>
                    )}
                  </h3>
                  {b.pins.map((p) => (
                    <Pin key={p.credentialId} pin={p} timeZone={c.timeZone} />
                  ))}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function Pin({ pin, timeZone }: { pin: StayPin; timeZone: string }) {
  const at = (iso: string) =>
    new Date(iso).toLocaleString("en-AU", {
      timeZone,
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
    });
  return (
    <div className="mt-3 flex flex-col gap-1.5 border-t pt-3 text-sm first-of-type:border-t-0 first-of-type:pt-0">
      <p>
        <span className="font-medium">{STATUS[pin.status] ?? pin.status}</span>
        <span className="text-muted-foreground">
          {" "}
          · {at(pin.validFrom)} to {at(pin.validUntil)} ({timeZone})
        </span>
      </p>
      <ul className="flex flex-col gap-1">
        {pin.accessPoints.map((a) => (
          <li key={a.accessPoint} className="text-muted-foreground">
            <span className="font-medium text-foreground">{a.accessPoint === "door" ? "Door" : "Bed"}</span> ·{" "}
            {METHOD[a.method]} · {STATUS[a.status] ?? a.status} · {plural(a.attempts, "attempt")}
            {a.failures > 0 && `, ${plural(a.failures, "failure")}`} · {plural(a.uses, "use")}
            {a.lastUsedAt && ` (last ${at(a.lastUsedAt)})`}
          </li>
        ))}
      </ul>
      {(pin.revokedAt || pin.revokeAt) && (
        <p className="text-muted-foreground">
          {pin.revokedAt ? `Removed ${at(pin.revokedAt)}` : `Removed at the stay's end, ${at(pin.revokeAt!)}`}
          {pin.revokeReason && ` · ${REASON[pin.revokeReason] ?? pin.revokeReason}`}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        Asked for by {pin.createdBy} on {at(pin.createdAt)}
      </p>
    </div>
  );
}
