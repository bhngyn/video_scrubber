/**
 * Visual representation of a marker category — a small chip combining the
 * category color and (optionally) a lucide icon stroke. Used everywhere
 * markers are listed so accessibility (icon shape) and personality (color)
 * are paired.
 *
 * Icon names are stored on `MarkerCategory.icon` as kebab-case lucide-react
 * exports (e.g., "user-round", "audio-waveform"). Unknown values fall back
 * to a plain dot.
 */
import * as L from "lucide-react";
import { cn } from "@/lib/cn";

interface CategoryGlyphProps {
  color: string;
  icon: string | null | undefined;
  size?: "sm" | "md";
  className?: string;
}

const SIZE_PX: Record<NonNullable<CategoryGlyphProps["size"]>, number> = {
  sm: 18,
  md: 22,
};

export function CategoryGlyph({
  color,
  icon,
  size = "md",
  className,
}: CategoryGlyphProps) {
  const px = SIZE_PX[size];
  const Icon = resolveIcon(icon);
  if (!Icon) {
    return (
      <span
        className={cn("inline-block rounded-full shrink-0", className)}
        style={{ width: px / 2, height: px / 2, background: color }}
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className={cn(
        "inline-flex items-center justify-center rounded-full shrink-0",
        className,
      )}
      style={{
        width: px,
        height: px,
        backgroundColor: `${color}26`, // ~15% alpha for the wash
        color,
      }}
      aria-hidden="true"
    >
      <Icon size={Math.round(px * 0.6)} strokeWidth={1.75} />
    </span>
  );
}

/** Minimal allow-list of icon names so we can ship an icon picker without
 *  bloating bundle size. The names are kebab-case so they round-trip cleanly
 *  through the database without case-folding. */
export const CATEGORY_ICON_LIBRARY: Array<{ name: string; Icon: typeof L.Circle }> = [
  { name: "user-round", Icon: L.UserRound },
  { name: "users-round", Icon: L.UsersRound },
  { name: "car", Icon: L.Car },
  { name: "audio-waveform", Icon: L.AudioWaveform },
  { name: "alert-triangle", Icon: L.AlertTriangle },
  { name: "siren", Icon: L.Siren },
  { name: "flag", Icon: L.Flag },
  { name: "key-round", Icon: L.KeyRound },
  { name: "footprints", Icon: L.Footprints },
  { name: "eye", Icon: L.Eye },
  { name: "package", Icon: L.Package },
  { name: "map-pin", Icon: L.MapPin },
  { name: "circle", Icon: L.Circle },
];

const ICON_BY_NAME = new Map(
  CATEGORY_ICON_LIBRARY.map((entry) => [entry.name, entry.Icon] as const),
);

function resolveIcon(name: string | null | undefined): typeof L.Circle | null {
  if (!name) return null;
  return ICON_BY_NAME.get(name) ?? null;
}
