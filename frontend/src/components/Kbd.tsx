/**
 * Single-glyph keyboard hint, rendered inside a tooltip or status strip.
 *
 * The shortcut string is split on `+` so multi-key chords ("Shift+Enter")
 * render with each key in its own pill. `?` and `/` are passed through
 * verbatim — `Shift+?` is what the help overlay uses, but on most keyboard
 * layouts the user just presses `?`.
 */
import { cn } from "@/lib/cn";

export function Kbd({
  shortcut,
  className,
}: {
  shortcut: string;
  className?: string;
}) {
  const keys = shortcut
    .split("+")
    .map((k) => k.trim())
    .filter(Boolean);
  return (
    <span className={cn("inline-flex items-center gap-1", className)}>
      {keys.map((k, i) => (
        <kbd
          key={i}
          className={cn(
            "inline-flex items-center justify-center min-w-[1.25rem] px-1 h-5",
            "rounded border border-border bg-page/50",
            "font-mono text-[10px] leading-none text-ink-secondary",
          )}
        >
          {k.length === 1 ? k.toUpperCase() : k}
        </kbd>
      ))}
    </span>
  );
}
