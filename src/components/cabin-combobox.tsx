"use client";

import { ChevronsUpDown } from "lucide-react";
import { useId, useState } from "react";

import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cabinChoices } from "@/lib/bridge-links";

interface CabinOption {
  id: number;
  name: string;
  cabinCode?: string;
  siteName?: string;
  onSale?: boolean;
  bridges: number;
}

/**
 * Picks the cabin for a Bridge (Manage devices): search by cabin code or name, grouped by site. Offers only cabins
 * without a Bridge, plus the current one (one Bridge per cabin, user 2026-10-13). `none` adds a "no cabin" choice.
 */
export function CabinCombobox({
  cabins,
  value,
  onChange,
  label,
  none,
  disabled,
}: {
  cabins: CabinOption[];
  value?: number;
  onChange: (cabinId: number | null) => void;
  label: string;
  none?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const current = cabins.find((c) => c.id === value);
  const choose = (id: number | null) => {
    setOpen(false);
    if (id !== (value ?? null)) onChange(id);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={label}
          title={current?.name}
          disabled={disabled}
          className="flex h-9 w-56 max-w-full items-center justify-between gap-2 rounded-lg border border-input bg-background px-2.5 text-left text-sm outline-none transition-shadow focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/40 disabled:opacity-60"
        >
          <span className={current ? "truncate" : "truncate text-muted-foreground"}>
            {current?.name ?? none ?? "Choose a cabin…"}
          </span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent id={listId} className="w-72 p-0" align="start">
        <Command>
          <CommandInput placeholder="Cabin code or name" aria-label={`Search: ${label}`} />
          <CommandList>
            <CommandEmpty>No cabin without a Bridge matches.</CommandEmpty>
            {none && (
              <CommandGroup>
                <CommandItem value={none} data-checked={value === undefined} onSelect={() => choose(null)}>
                  {none}
                </CommandItem>
              </CommandGroup>
            )}
            {cabinChoices(cabins, value).map(([site, list]) => (
              <CommandGroup key={site} heading={site}>
                {list.map((c) => (
                  <CommandItem
                    key={c.id}
                    value={c.name}
                    keywords={c.cabinCode ? [c.cabinCode, site] : [site]}
                    data-checked={c.id === value}
                    onSelect={() => choose(c.id)}
                  >
                    <span className="truncate">{c.name}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
