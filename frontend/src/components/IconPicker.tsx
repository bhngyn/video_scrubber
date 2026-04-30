/**
 * Icon picker for the marker categories settings. Renders the curated
 * `CATEGORY_ICON_LIBRARY` as a single-row grid; the chosen icon shows a
 * filled wash matching the category's color, every other tile is plain.
 *
 * Storing `null` means "no icon" — the marker uses a colored dot, exactly
 * as it did before this feature shipped, so existing data stays unchanged.
 */
import { CATEGORY_ICON_LIBRARY } from "./CategoryGlyph";
import { cn } from "@/lib/cn";

interface IconPickerProps {
  value: string | null;
  color: string;
  onChange: (next: string | null) => void;
}

export function IconPicker({ value, color, onChange }: IconPickerProps) {
  return (
    <div
      role="radiogroup"
      aria-label="Category icon"
      className="grid grid-cols-7 gap-1"
    >
      <NoneTile selected={!value} onClick={() => onChange(null)} />
      {CATEGORY_ICON_LIBRARY.map((entry) => {
        const Icon = entry.Icon;
        const selected = value === entry.name;
        return (
          <button
            key={entry.name}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => onChange(entry.name)}
            className={cn(
              "h-8 w-8 rounded-md inline-flex items-center justify-center transition-colors",
              "border focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
              selected
                ? "border-transparent"
                : "border-border text-ink-secondary hover:text-ink-primary hover:border-ink-tertiary",
            )}
            style={
              selected
                ? { backgroundColor: `${color}33`, color }
                : undefined
            }
            title={entry.name}
          >
            <Icon size={14} strokeWidth={1.75} />
          </button>
        );
      })}
    </div>
  );
}

function NoneTile({
  selected,
  onClick,
}: {
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      className={cn(
        "h-8 w-8 rounded-md inline-flex items-center justify-center transition-colors",
        "border focus:outline-none focus-visible:ring-2 focus-visible:ring-accent",
        selected
          ? "border-accent text-ink-primary bg-accent/10"
          : "border-border text-ink-tertiary hover:text-ink-primary hover:border-ink-tertiary",
      )}
      title="No icon (color dot only)"
    >
      <span className="block w-2 h-2 rounded-full bg-current" />
    </button>
  );
}
