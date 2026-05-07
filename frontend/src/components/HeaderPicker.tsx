/**
 * Inline picker dropdown for the Mark / Sync view headers. Replaces the
 * static filename / sync-group-name span with a clickable trigger that
 * opens a list of siblings to switch to without leaving the view.
 *
 * Built on Radix Popover (rather than DropdownMenu) so the optional
 * `searchable` mode can mount an `<input>` at the top of the menu without
 * fighting DropdownMenu's keyboard event handling.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";

export interface HeaderPickerItem {
  id: string;
  label: string;
  sublabel?: string;
  preview?: React.ReactNode;
}

interface HeaderPickerProps {
  current: HeaderPickerItem;
  items: HeaderPickerItem[];
  onPick: (id: string) => void;
  searchable?: boolean;
  placeholder?: string;
}

export function HeaderPicker({
  current,
  items,
  onPick,
  searchable = false,
  placeholder = "Switch…",
}: HeaderPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    if (!searchable || query.trim() === "") return items;
    const q = query.toLowerCase();
    return items.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        (it.sublabel?.toLowerCase().includes(q) ?? false),
    );
  }, [items, query, searchable]);

  // Reset highlight when filtered list changes (e.g. typing) so a row is
  // always armed for Enter.
  useEffect(() => {
    setHighlight(0);
  }, [query, open]);

  const commit = (id: string) => {
    onPick(id);
    setOpen(false);
    setQuery("");
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(filtered.length - 1, h + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(0, h - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const it = filtered[highlight];
      if (it) commit(it.id);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center gap-1.5 h-7 px-2 rounded border border-border",
            "bg-card/40 hover:bg-card hover:border-border-strong transition-colors",
            "text-left max-w-full data-[state=open]:bg-card data-[state=open]:border-border-strong",
          )}
          aria-label={`Switch — currently ${current.label}`}
        >
          <span className="font-medium truncate">{current.label}</span>
          {current.sublabel && (
            <span className="text-xs text-ink-tertiary shrink-0">
              {current.sublabel}
            </span>
          )}
          <ChevronDown
            size={14}
            className="text-ink-secondary shrink-0"
            aria-hidden
          />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="bottom"
          align="start"
          sideOffset={4}
          className={cn(
            "z-50 w-[400px] max-w-[calc(100vw-2rem)] rounded-md border border-border",
            "bg-card shadow-[var(--shadow-popover)] overflow-hidden",
          )}
          onOpenAutoFocus={(e) => {
            if (searchable) {
              e.preventDefault();
              inputRef.current?.focus();
            }
          }}
          onKeyDown={onKeyDown}
        >
          {searchable && (
            <div className="border-b border-border p-2">
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={placeholder}
                className={cn(
                  "w-full bg-transparent text-prose-sm",
                  "placeholder:text-ink-tertiary focus:outline-none",
                )}
              />
            </div>
          )}
          <ul
            role="menu"
            className="max-h-[60vh] overflow-y-auto py-1"
          >
            {filtered.length === 0 && (
              <li className="px-3 py-2 text-prose-xs text-ink-tertiary">
                No matches.
              </li>
            )}
            {filtered.map((it, i) => {
              const isCurrent = it.id === current.id;
              const isHighlighted = i === highlight;
              return (
                <li key={it.id} role="none">
                  <button
                    type="button"
                    role="menuitem"
                    onMouseEnter={() => setHighlight(i)}
                    onClick={() => commit(it.id)}
                    className={cn(
                      "w-full text-left px-3 py-2 flex items-center gap-3",
                      "text-prose-sm transition-colors",
                      isHighlighted ? "bg-panel" : "",
                    )}
                  >
                    <Check
                      size={12}
                      className={cn(
                        "shrink-0",
                        isCurrent ? "text-accent-primary" : "text-transparent",
                      )}
                      aria-hidden
                    />
                    {it.preview}
                    <span className="truncate flex-1">{it.label}</span>
                    {it.sublabel && (
                      <span className="text-prose-xs text-ink-tertiary shrink-0">
                        {it.sublabel}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
