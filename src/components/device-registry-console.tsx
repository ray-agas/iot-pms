"use client";

import {
  BedSingle,
  ChevronDown,
  LoaderCircle,
  PackagePlus,
  Power,
  RadioTower,
  Search,
  ShieldCheck,
  Unplug,
  X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { CabinCombobox } from "@/components/cabin-combobox";
import { RevealId, type RevealIdAction } from "@/components/reveal-id";
import { DeviceGlyph, RelativeTime } from "@/components/visuals";
import { groupByBridge } from "@/lib/bridge-links";
import { DEVICE_ROLES, type DeviceRole } from "@/lib/device-roles";
import { KIND_LABEL } from "@/lib/device-kinds";
import { cn } from "@/lib/utils";
import type { DeviceKind } from "@/server/domain/models";

// Devices → Manage (plans F7, F7b): cabins; adding a Bridge together with everything linked to it; moving,
// disabling and removing devices. Lists Bridges only (user, 2026-10-13): one Bridge per cabin, and the devices linked
// to a Bridge follow it. Built for hundreds of devices: search, filters, "show more".
// Everything here arrives as display IDs; the server resolves full IDs.

interface CabinItem {
  id: number;
  name: string;
  timeZone?: string;
  cabinCode?: string; // from Bobobox PMS
  vendorPropertyName?: string;
  siteName?: string; // the Bobobox PMS site
  onSale?: boolean; // false: off sale in the PMS
  devices: number;
  bridges: number;
}
export interface ManagedItem {
  id: number;
  ref: string;
  name?: string;
  kind: DeviceKind;
  model?: string;
  cabinId?: number;
  role?: DeviceRole;
  status: "enabled" | "disabled";
  onAccount: boolean;
  addedBy: string;
  addedAt: string;
}
export interface CandidateItem {
  ref: string;
  name?: string;
  kind: DeviceKind;
  model?: string;
  linked?: number; // Bridges: linked devices reported by igloohome
}
interface PreviewItem {
  ref: string;
  name?: string;
  kind: string;
  model?: string;
  role: DeviceRole;
  managed: boolean;
  managedIn?: string;
}
type Refused = { ok: false; reason: string };
type Result = { ok: true } | Refused;
type BundleResult = { ok: true; added: number; moved: number } | Refused;
type MoveResult = { ok: true; moved: number } | Refused;
type Preview = { ok: true; bridge: PreviewItem; items: PreviewItem[] } | { ok: false; reason: string };

interface Props {
  cabins: CabinItem[];
  managed: ManagedItem[];
  candidates: CandidateItem[]; // Bridges only: everything else comes along with its Bridge
  /** igloohome's links by display ID: what each Bridge and keypad reports (live list). */
  links: Record<string, string[]>;
  properties: { id: string; name: string; timezone?: string }[];
  events: { id: number; at: string; actor: string; action: string; target?: string; detail?: string }[];
  liveError?: string;
  preview: (ref: string) => Promise<Preview>;
  adoptBridge: (input: {
    ref: string;
    cabinId: number;
    include: string[];
    roles?: Record<string, DeviceRole>;
  }) => Promise<BundleResult>;
  update: (
    id: number,
    change: { cabinId?: number | null; role?: DeviceRole; status?: "enabled" | "disabled" },
  ) => Promise<Result>;
  /** Moves a managed Bridge (null = no cabin) together with the managed devices linked to it. */
  moveBridge: (id: number, cabinId: number | null) => Promise<MoveResult>;
  remove: (id: number) => Promise<Result>;
  revealId: RevealIdAction;
}

type Message = { tone: "ok" | "error"; text: string };

const ROLES = Object.entries(DEVICE_ROLES) as [DeviceRole, string][];
const ease = [0.22, 1, 0.36, 1] as const;
const field =
  "h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm outline-none transition-shadow focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 disabled:opacity-60";
const CANDIDATES_SHOWN = 12;
const GROUPS_SHOWN = 20;

const label = (d: { name?: string; kind: string }) =>
  d.name ?? `Unnamed ${KIND_LABEL[d.kind]?.toLowerCase() ?? "device"}`;
const cabinLabel = (s: CabinItem) => (s.siteName ? `${s.siteName} · ${s.name}` : s.name);

export function DeviceRegistryConsole(props: Props) {
  const { cabins, managed, candidates, events } = props;
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<Message | undefined>();
  const [removing, setRemoving] = useState<ManagedItem | undefined>();
  const [bundleFor, setBundleFor] = useState<CandidateItem | undefined>();
  const [bundlePreview, setBundlePreview] = useState<Preview | undefined>();

  const openBundle = (c: CandidateItem) => {
    setBundleFor(c);
    setBundlePreview(undefined);
    void props.preview(c.ref).then(
      (p) => setBundlePreview(p),
      () => setBundlePreview({ ok: false, reason: "Could not read the Bridge's links" }),
    );
  };

  const run: Run = (fn, success, after) =>
    startTransition(async () => {
      const r = await fn();
      if (!r.ok) return setMessage({ tone: "error", text: (r as Refused).reason });
      setMessage({ tone: "ok", text: success(r) });
      after?.();
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-5">
      <ul className="flex flex-wrap gap-2" aria-label="Summary">
        <Stat
          value={managed.filter((m) => m.status === "enabled").length}
          label="enabled"
          tone="bg-success/12 text-success"
        />
        <Stat
          value={managed.filter((m) => m.status === "disabled").length}
          label="disabled"
          tone="bg-muted text-muted-foreground"
        />
        <Stat value={candidates.length} label="ready to add" tone="bg-primary/12 text-primary" />
        <Stat value={cabins.length} label="cabins" tone="bg-accent text-accent-foreground" />
      </ul>

      <div aria-live="polite">
        <AnimatePresence>
          {message && (
            <motion.p
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className={cn(
                "flex items-center justify-between gap-3 rounded-xl border px-3 py-2 text-sm font-medium",
                message.tone === "ok" && "border-success/40 bg-success/5 text-success",
                message.tone === "error" && "border-destructive/30 bg-destructive/5 text-destructive",
              )}
            >
              <span>{message.text}</span>
              <button
                type="button"
                aria-label="Dismiss"
                onClick={() => setMessage(undefined)}
                className="rounded p-0.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <X className="size-4" />
              </button>
            </motion.p>
          )}
        </AnimatePresence>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex min-w-0 flex-col gap-5">
          <Candidates {...props} pending={pending} onBundle={openBundle} />
          <Managed {...props} pending={pending} run={run} onRemove={setRemoving} />
        </div>

        <aside className="flex flex-col gap-5 self-start">
          <CabinsPanel {...props} />
          <section aria-labelledby="registry-audit" className="flex flex-col gap-2 rounded-2xl border bg-card p-4">
            <h2 id="registry-audit" className="flex items-center gap-2 font-semibold">
              <ShieldCheck className="size-4 text-primary" aria-hidden /> Registry activity
            </h2>
            {events.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nothing yet.</p>
            ) : (
              <ol className="flex flex-col divide-y text-sm">
                {events.map((e) => (
                  <li key={e.id} className="flex flex-col gap-0.5 py-2">
                    <span>
                      <span className="font-medium">{e.actor}</span> ·{" "}
                      <span className="font-mono text-xs">{e.action}</span>
                      {e.target ? (
                        <>
                          {" "}
                          → <span className="font-mono text-xs">{e.target}</span>
                        </>
                      ) : null}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <RelativeTime iso={e.at} />
                      {e.detail ? ` · ${e.detail}` : ""}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </aside>
      </div>

      <BundleDialog
        key={`${bundleFor?.ref}-${bundlePreview ? "loaded" : "loading"}`} // fresh ticks and roles for each preview
        bridge={bundleFor}
        data={bundlePreview}
        cabins={cabins}
        pending={pending}
        onClose={() => setBundleFor(undefined)}
        onConfirm={(input, name) =>
          run(
            () => props.adoptBridge(input),
            (r) => `${name}: ${r.added} added${r.moved ? `, ${r.moved} moved` : ""}`,
            () => setBundleFor(undefined),
          )
        }
      />

      <AlertDialog open={Boolean(removing)} onOpenChange={(open) => !open && setRemoving(undefined)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Stop managing {removing ? label(removing) : "this device"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Nothing changes on the lock or in igloohome, and existing PINs keep working. The Access Platform will
              refuse jobs on it until it is added again. To pause it instead, use Disable.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={pending}
              onClick={() => {
                const m = removing!;
                setRemoving(undefined);
                run(
                  () => props.remove(m.id),
                  () => `${label(m)} is no longer managed`,
                );
              }}
            >
              Remove
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

type Run = <R extends { ok: true }>(
  fn: () => Promise<R | Refused>,
  success: (r: R) => string,
  after?: () => void,
) => void;

function Stat({ value, label, tone }: { value: number; label: string; tone: string }) {
  return (
    <li className="flex items-center gap-2 rounded-full border bg-card py-1 pr-3 pl-1 text-sm">
      <span
        className={cn(
          "flex h-7 min-w-7 items-center justify-center rounded-full px-2 font-semibold tabular-nums",
          tone,
        )}
      >
        {value}
      </span>
      <span className="text-muted-foreground">{label}</span>
    </li>
  );
}

function SearchInput({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <label className="relative min-w-40 flex-1 sm:max-w-64">
      <span className="sr-only">{placeholder}</span>
      <Search
        className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        aria-hidden
      />
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn(field, "pl-8")}
      />
    </label>
  );
}

const matches = (q: string, ...parts: (string | undefined)[]) =>
  !q || parts.some((p) => p?.toLowerCase().includes(q.toLowerCase()));

// --- Ready to add -------------------------------------------------------------------------------

function Candidates({
  candidates,
  liveError,
  pending,
  onBundle,
}: Props & { pending: boolean; onBundle: (c: CandidateItem) => void }) {
  const [q, setQ] = useState("");
  const [all, setAll] = useState(false);
  const found = candidates.filter((c) => matches(q, c.name, c.ref, c.model));
  const shown = all ? found : found.slice(0, CANDIDATES_SHOWN);

  return (
    <section aria-labelledby="candidates" className="flex flex-col gap-3 rounded-2xl border bg-card p-4 md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="candidates" className="flex items-center gap-2 font-semibold">
            <PackagePlus className="size-4 text-primary" aria-hidden /> Ready to add{" "}
            <span className="text-sm font-normal text-muted-foreground">({candidates.length})</span>
          </h2>
          <p className="text-sm text-muted-foreground">
            Add a cabin&apos;s Bridge to bring everything linked to it. Pair new hardware and link it to its Bridge in
            the igloohome app first.
          </p>
        </div>
        {candidates.length > CANDIDATES_SHOWN && <SearchInput value={q} onChange={setQ} placeholder="Search Bridges" />}
      </div>
      {liveError && <p className="text-sm text-destructive">Live device list unavailable: {liveError}</p>}
      {candidates.length === 0 && !liveError ? (
        <p className="rounded-xl border border-dashed p-3 text-sm text-muted-foreground">
          Every Bridge on the account is managed.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          <AnimatePresence initial={false}>
            {shown.map((c, i) => (
              <motion.li
                key={c.ref}
                layout
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0, transition: { delay: Math.min(i, 8) * 0.04, duration: 0.35, ease } }}
                exit={{ opacity: 0, x: 24, transition: { duration: 0.2 } }}
              >
                <BridgeCandidate candidate={c} pending={pending} onBundle={() => onBundle(c)} />
              </motion.li>
            ))}
          </AnimatePresence>
        </ul>
      )}
      {found.length > shown.length && (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>
          Show {found.length - shown.length} more
        </Button>
      )}
    </section>
  );
}

function BridgeCandidate({
  candidate,
  pending,
  onBundle,
}: {
  candidate: CandidateItem;
  pending: boolean;
  onBundle: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-warning/30 bg-linear-to-br from-warning/10 via-card to-card p-3 sm:flex-row sm:items-center">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <DeviceGlyph kind="bridge" />
        <div className="min-w-0">
          <p className="truncate font-medium">{label(candidate)}</p>
          <p className="truncate text-xs text-muted-foreground">
            Bridge · <span className="font-mono">{candidate.ref}</span> · {candidate.linked ?? 0} linked device
            {candidate.linked === 1 ? "" : "s"}
          </p>
        </div>
      </div>
      <Button size="sm" disabled={pending} onClick={onBundle}>
        <RadioTower /> Add with linked devices
      </Button>
    </div>
  );
}

function CabinSelect({
  cabins,
  value,
  onChange,
  empty,
  disabled,
  ...rest
}: {
  cabins: CabinItem[];
  value: string;
  onChange: (v: string) => void;
  empty: string;
  disabled?: boolean;
  "aria-label": string;
}) {
  return (
    <select
      {...rest}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={cn(field, "w-auto max-w-56")}
    >
      <option value="">{empty}</option>
      {/* Only cabins from Bobobox PMS that are on; a device's current place stays listed so the choice is not lost.
          Used for devices linked to no managed Bridge; a Bridge's cabin is picked with CabinCombobox. */}
      {cabins
        .filter((s) => (s.cabinCode && s.onSale !== false) || String(s.id) === value)
        .map((s) => (
          <option key={s.id} value={s.id}>
            {cabinLabel(s)}
          </option>
        ))}
    </select>
  );
}

// --- Add a Bridge with its linked devices ---------------------------------------------------------

function BundleDialog({
  bridge,
  data,
  cabins,
  pending,
  onClose,
  onConfirm,
}: {
  bridge?: CandidateItem;
  data?: Preview;
  cabins: CabinItem[];
  pending: boolean;
  onClose: () => void;
  onConfirm: (
    input: { ref: string; cabinId: number; include: string[]; roles: Record<string, DeviceRole> },
    name: string,
  ) => void;
}) {
  const [cabinId, setCabinId] = useState<number | undefined>();
  // Devices already placed in another cabin start unticked.
  const [include, setInclude] = useState<Set<string>>(
    () => new Set(data?.ok ? data.items.filter((i) => !i.managed).map((i) => i.ref) : []),
  );
  const [roles, setRoles] = useState<Record<string, DeviceRole>>(() =>
    data?.ok ? Object.fromEntries(data.items.map((i) => [i.ref, i.role])) : {},
  );

  const target = cabins.find((s) => s.id === cabinId);
  const toggle = (ref: string) =>
    setInclude((prev) => {
      const next = new Set(prev);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });

  return (
    <AlertDialog open={Boolean(bridge)} onOpenChange={(open) => !open && !pending && onClose()}>
      <AlertDialogContent className="sm:max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle>Add {bridge ? label(bridge) : "Bridge"} with its devices</AlertDialogTitle>
          <AlertDialogDescription>
            Links as igloohome reports them: devices on this Bridge, and what a linked keypad reports. Untick anything
            that belongs elsewhere.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <CabinCombobox
          cabins={cabins}
          value={cabinId}
          onChange={(id) => setCabinId(id ?? undefined)}
          disabled={!data}
          label="Cabin for this Bridge"
        />
        <p className="text-xs text-muted-foreground">
          One Bridge per cabin: only cabins without a Bridge are offered.
          {cabins.length === 0 && " No cabins yet: they come from Bobobox PMS."}
        </p>

        {!data ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" aria-hidden /> Reading links from igloohome…
          </p>
        ) : !data.ok ? (
          <p className="text-sm text-destructive">{data.reason}</p>
        ) : data.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            igloohome reports no linked devices for this Bridge; only the Bridge will be added.
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col gap-1.5 overflow-y-auto">
            {data.items.map((i) => (
              <li key={i.ref} className="flex items-center gap-3 rounded-lg border p-2">
                <input
                  type="checkbox"
                  checked={include.has(i.ref)}
                  onChange={() => toggle(i.ref)}
                  aria-label={`Include ${label(i)}`}
                  className="size-4 accent-primary"
                />
                <DeviceGlyph kind={i.kind} className="size-8 [&_svg]:size-4" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{label(i)}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    <span className="font-mono">{i.ref}</span>
                    {i.managed && <span className="text-warning"> · in {i.managedIn ?? "no cabin"}, moves here</span>}
                  </span>
                </span>
                <select
                  aria-label={`Role of ${label(i)}`}
                  value={roles[i.ref] ?? i.role}
                  onChange={(e) => setRoles({ ...roles, [i.ref]: e.target.value as DeviceRole })}
                  className={cn(field, "h-8 w-auto")}
                >
                  {ROLES.map(([value, text]) => (
                    <option key={value} value={value}>
                      {text}
                    </option>
                  ))}
                </select>
              </li>
            ))}
          </ul>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            disabled={pending || !target || !data?.ok}
            onClick={() =>
              bridge &&
              target &&
              onConfirm({ ref: bridge.ref, cabinId: target.id, include: [...include], roles }, target.name)
            }
          >
            {pending && <LoaderCircle className="animate-spin" />} Add Bridge{data?.ok ? ` + ${include.size}` : ""}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// --- Managed devices ---------------------------------------------------------------------------

function Managed({
  managed,
  cabins,
  links,
  liveError,
  update,
  moveBridge,
  revealId,
  pending,
  run,
  onRemove,
}: Props & { pending: boolean; run: Run; onRemove: (m: ManagedItem) => void }) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [all, setAll] = useState(false);

  const { bridges, unlinked } = useMemo(() => groupByBridge(managed, links), [managed, links]);
  const cabinName = (id?: number) => cabins.find((s) => s.id === id)?.name;
  const found = bridges.filter(
    ({ bridge: b }) =>
      (!status || b.status === status || (status === "missing" && !b.onAccount)) &&
      matches(q, b.name, b.ref, b.model, cabinName(b.cabinId)),
  );
  const shown = all ? found : found.slice(0, GROUPS_SHOWN);
  const row = { cabins, pending, run, update, onRemove, revealId };

  return (
    <section aria-labelledby="managed" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="managed" className="font-semibold">
          Managed Bridges <span className="text-sm font-normal text-muted-foreground">({bridges.length})</span>
        </h2>
        {bridges.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <SearchInput value={q} onChange={setQ} placeholder="Search Bridges or cabins" />
            <select
              aria-label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              className={cn(field, "w-auto")}
            >
              <option value="">Status: all</option>
              <option value="enabled">Enabled</option>
              <option value="disabled">Disabled</option>
              <option value="missing">Not on the account</option>
            </select>
          </div>
        )}
      </div>
      {bridges.length === 0 && (
        <p className="text-sm text-muted-foreground">
          None yet. Add a Bridge above; its linked devices come with it. Only managed, enabled devices can receive jobs.
        </p>
      )}
      {bridges.length > 0 && found.length === 0 && (
        <p className="rounded-xl border border-dashed p-3 text-sm text-muted-foreground">
          Nothing matches these filters.
        </p>
      )}

      <ul className="flex flex-col gap-2">
        {shown.map((g) => (
          <BridgeRow
            key={g.bridge.id}
            bridge={g.bridge}
            linked={g.linked}
            liveError={liveError}
            moveBridge={moveBridge}
            cabinName={cabinName}
            {...row}
          />
        ))}
      </ul>
      {found.length > shown.length && (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>
          Show {found.length - shown.length} more
        </Button>
      )}

      {unlinked.length > 0 && (
        <section aria-labelledby="unlinked" className="mt-2 flex flex-col gap-2">
          <h3 id="unlinked" className="flex items-center gap-2 text-sm font-semibold">
            <Unplug className="size-4 text-muted-foreground" aria-hidden /> Not linked to a Bridge ({unlinked.length})
          </h3>
          <p className="text-xs text-muted-foreground">
            {liveError
              ? "The live device list is down, so links are unknown."
              : "Managed devices that igloohome links to no managed Bridge. Link them in the igloohome app, or remove them."}
          </p>
          <ul className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card">
            {unlinked.map((m) => (
              <ManagedRow key={m.id} m={m} cabinPicker {...row} />
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function BridgeRow({
  bridge: b,
  linked,
  liveError,
  moveBridge,
  cabinName,
  ...row
}: {
  bridge: ManagedItem;
  linked: ManagedItem[];
  liveError?: string;
  moveBridge: Props["moveBridge"];
  cabinName: (id?: number) => string | undefined;
} & Omit<Parameters<typeof ManagedRow>[0], "m" | "cabinPicker" | "note">) {
  const { cabins, pending, run, update, onRemove, revealId } = row;
  const [open, setOpen] = useState(false);
  const panel = `bridge-${b.id}-linked`;
  return (
    <li className={cn("overflow-hidden rounded-xl border bg-card", b.status === "disabled" && "bg-muted/40")}>
      <div className="flex flex-col gap-2.5 px-3 py-2.5 xl:flex-row xl:items-center">
        <div className={cn("flex min-w-0 flex-1 items-center gap-3", b.status === "disabled" && "opacity-60")}>
          <DeviceGlyph kind="bridge" className="size-8 [&_svg]:size-4" />
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
              {label(b)}
              <StatusBadges m={b} />
            </p>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
              <span className="font-mono">{b.ref}</span>
              {b.onAccount && <RevealId deviceRef={b.ref} reveal={revealId} />}
              {b.model && <span className="truncate">· {b.model}</span>}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
            {liveError ? "Links" : `${linked.length} linked`}
            <ChevronDown className={cn("transition-transform", open && "rotate-180")} aria-hidden />
          </Button>
          <CabinCombobox
            cabins={cabins}
            value={b.cabinId}
            disabled={pending}
            label={`Cabin of ${label(b)}`}
            none="No cabin"
            onChange={(cabinId) =>
              run(
                () => moveBridge(b.id, cabinId),
                (r) =>
                  `${label(b)} moved to ${cabinId === null ? "no cabin" : (cabinName(cabinId) ?? "its cabin")}${r.moved ? ` with ${r.moved} linked device${r.moved === 1 ? "" : "s"}` : ""}`,
              )
            }
          />
          <StatusButtons m={b} pending={pending} run={run} update={update} onRemove={onRemove} />
        </div>
      </div>
      <ul id={panel} hidden={!open} className="flex flex-col divide-y border-t bg-background/40">
        {liveError ? (
          <li className="px-3 py-2.5 text-sm text-muted-foreground">
            Links unavailable: the live device list is down ({liveError}).
          </li>
        ) : linked.length === 0 ? (
          <li className="px-3 py-2.5 text-sm text-muted-foreground">
            No linked devices yet; link them in the igloohome app.
          </li>
        ) : (
          linked.map((m) => (
            <ManagedRow
              key={m.id}
              m={m}
              note={m.cabinId === b.cabinId ? undefined : `in ${cabinName(m.cabinId) ?? "no cabin"}, not the Bridge's`}
              {...row}
            />
          ))
        )}
      </ul>
    </li>
  );
}

function StatusBadges({ m }: { m: ManagedItem }) {
  return (
    <>
      {m.status === "disabled" && (
        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">Disabled</span>
      )}
      {!m.onAccount && (
        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">Not on the account</span>
      )}
    </>
  );
}

function StatusButtons({
  m,
  pending,
  run,
  update,
  onRemove,
}: {
  m: ManagedItem;
  pending: boolean;
  run: Run;
  update: Props["update"];
  onRemove: (m: ManagedItem) => void;
}) {
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={() =>
          run(
            () => update(m.id, { status: m.status === "enabled" ? "disabled" : "enabled" }),
            () => `${label(m)} ${m.status === "enabled" ? "disabled: guards refuse it now" : "enabled"}`,
          )
        }
      >
        <Power /> {m.status === "enabled" ? "Disable" : "Enable"}
      </Button>
      <Button
        variant="ghost"
        size="sm"
        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        disabled={pending}
        onClick={() => onRemove(m)}
      >
        <X /> Remove
      </Button>
    </>
  );
}

/** A managed device other than a Bridge: under its Bridge (cabin follows the Bridge), or not linked to one. */
function ManagedRow({
  m,
  cabins,
  pending,
  run,
  update,
  onRemove,
  revealId,
  cabinPicker,
  note,
}: {
  m: ManagedItem;
  cabins: CabinItem[];
  pending: boolean;
  run: Run;
  update: Props["update"];
  onRemove: (m: ManagedItem) => void;
  revealId: RevealIdAction;
  cabinPicker?: boolean;
  note?: string;
}) {
  return (
    <li
      className={cn(
        "flex flex-col gap-2.5 px-3 py-2.5 2xl:flex-row 2xl:items-center",
        m.status === "disabled" && "bg-muted/40",
      )}
    >
      <div className={cn("flex min-w-0 flex-1 items-center gap-3", m.status === "disabled" && "opacity-60")}>
        <DeviceGlyph kind={m.kind} className="size-8 [&_svg]:size-4" />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
            {label(m)}
            <StatusBadges m={m} />
            {note && <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] text-warning">{note}</span>}
          </p>
          <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
            <span className="font-mono">{m.ref}</span>
            {m.onAccount && <RevealId deviceRef={m.ref} reveal={revealId} />}
            <span className="truncate">
              {m.model ? `${m.model} · ` : ""}added by {m.addedBy} <RelativeTime iso={m.addedAt} />
            </span>
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {cabinPicker && (
          <CabinSelect
            cabins={cabins}
            value={m.cabinId ? String(m.cabinId) : ""}
            disabled={pending}
            aria-label={`Cabin of ${label(m)}`}
            empty="No cabin"
            onChange={(v) =>
              run(
                () => update(m.id, { cabinId: v ? Number(v) : null }),
                () => `${label(m)} moved`,
              )
            }
          />
        )}
        <select
          aria-label={`Role of ${label(m)}`}
          value={m.role ?? ""}
          disabled={pending}
          onChange={(e) =>
            run(
              () => update(m.id, { role: e.target.value as DeviceRole }),
              () => `${label(m)} is now a ${DEVICE_ROLES[e.target.value as DeviceRole].toLowerCase()}`,
            )
          }
          className={cn(field, "w-auto")}
        >
          {!m.role && <option value="">Role…</option>}
          {ROLES.map(([value, text]) => (
            <option key={value} value={value}>
              {text}
            </option>
          ))}
        </select>
        <StatusButtons m={m} pending={pending} run={run} update={update} onRemove={onRemove} />
      </div>
    </li>
  );
}

// --- Cabins ------------------------------------------------------------------------------

/**
 * The cabins the Access Platform knows (catalog plan step 6). They come only from Bobobox PMS, which owns sites, room types and
 * cabins; staff here attach devices to them. Read-only: name, code and time zone are PMS's.
 */
function CabinsPanel({ cabins }: Props) {
  const [q, setQ] = useState("");
  const listed = cabins.filter((s) => matches(q, s.name, s.siteName));
  const sites = [...new Set(listed.map((s) => s.siteName ?? "Not from Bobobox PMS"))];
  return (
    <section aria-labelledby="cabins" className="flex flex-col gap-3 rounded-2xl border bg-card p-4">
      <h2 id="cabins" className="font-semibold">
        Cabins <span className="text-sm font-normal text-muted-foreground">({cabins.length})</span>
      </h2>
      <p className="text-xs text-muted-foreground">
        Cabins come from Bobobox PMS (Admin → site → Cabins). Here you attach the Bridge and the locks to them.
      </p>
      {cabins.length > 8 && <SearchInput value={q} onChange={setQ} placeholder="Search cabins" />}
      {cabins.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No cabins yet. Add them to a site in Bobobox PMS; they appear here within seconds.
        </p>
      ) : (
        <div className="flex max-h-96 flex-col gap-3 overflow-y-auto border-t pt-2">
          {sites.map((site) => (
            <div key={site}>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{site}</h3>
              <ul className="flex flex-col divide-y text-sm">
                {listed
                  .filter((s) => (s.siteName ?? "Not from Bobobox PMS") === site)
                  .map((s) => {
                    const Icon = BedSingle;
                    return (
                      <li key={s.id} className="flex items-center gap-2 py-2">
                        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{s.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {s.devices} device{s.devices === 1 ? "" : "s"}
                            {s.bridges ? "" : " · no Bridge"}
                            {s.timeZone ? ` · ${s.timeZone}` : ""}
                          </span>
                        </span>
                        {!s.cabinCode && (
                          <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs">made here (old)</span>
                        )}
                        {s.onSale === false && (
                          <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs">off sale in the PMS</span>
                        )}
                      </li>
                    );
                  })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
