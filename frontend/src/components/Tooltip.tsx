/**
 * Thin wrapper around Radix Tooltip with our visual language: dark card
 * surface, hairline border, kbd glyphs inline.
 *
 * `<TooltipRoot>` lives at the App level (provider with a 200 ms delay).
 * Components elsewhere just use `<Tip>` to wrap a trigger.
 */
import * as RT from "@radix-ui/react-tooltip";
import type { ReactNode } from "react";

import { Kbd } from "./Kbd";
import { cn } from "@/lib/cn";

export const TooltipProvider = RT.Provider;

interface TipProps {
  children: ReactNode;
  label: ReactNode;
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
  disabled?: boolean;
}

export function Tip({
  children,
  label,
  shortcut,
  side = "top",
  className,
  disabled,
}: TipProps) {
  if (disabled) return <>{children}</>;
  return (
    <RT.Root>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          className={cn(
            "z-50 rounded-md border border-border bg-card px-2 py-1",
            "text-xs text-ink-secondary",
            "shadow-[var(--shadow-popover)]",
            "data-[state=delayed-open]:animate-in",
            "data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0",
            "data-[state=delayed-open]:fade-in-0",
            className,
          )}
        >
          <span className="inline-flex items-center gap-2">
            <span>{label}</span>
            {shortcut && <Kbd shortcut={shortcut} />}
          </span>
          <RT.Arrow className="fill-card" />
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  );
}
