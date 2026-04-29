import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type Size = "sm" | "md";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

const VARIANTS: Record<Variant, string> = {
  primary:
    "bg-accent text-page hover:bg-accent/90 disabled:bg-accent-dim disabled:text-page/60",
  secondary:
    "bg-card border border-border text-ink-primary hover:bg-card/70",
  ghost:
    "bg-transparent text-ink-secondary hover:text-ink-primary hover:bg-card",
  danger:
    "bg-status-failed/15 border border-status-failed/40 text-status-failed hover:bg-status-failed/25",
};

const SIZES: Record<Size, string> = {
  sm: "h-7 px-2.5 text-xs rounded",
  md: "h-9 px-3.5 text-sm rounded-md",
};

export function Button({
  variant = "secondary",
  size = "md",
  className,
  ...rest
}: ButtonProps) {
  return (
    <button
      className={cn(
        "inline-flex items-center justify-center gap-1.5 font-medium transition-colors",
        "disabled:cursor-not-allowed disabled:opacity-60",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60",
        VARIANTS[variant],
        SIZES[size],
        className
      )}
      {...rest}
    />
  );
}
