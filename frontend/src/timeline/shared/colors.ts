/**
 * Color helpers used by both renderers.
 *
 * - ``withAlpha`` returns a CSS rgba() string. The 2D canvas renderer uses
 *   this for fillStyle assignments where partial transparency matters
 *   (e.g. the segment-marker band fill).
 * - ``hexToNum`` returns the numeric value Pixi v8's tint API expects.
 *   The marker palette is hex strings; Pixi requires numbers.
 *
 * Both accept ``#rrggbb``. Behavior on malformed input: returns 0/0/0 (parse
 * failures yield ``NaN`` from ``parseInt``, which we coerce to 0).
 */

export function withAlpha(hex: string, a: number): string {
  const r = parseInt(hex.slice(1, 3), 16) || 0;
  const g = parseInt(hex.slice(3, 5), 16) || 0;
  const b = parseInt(hex.slice(5, 7), 16) || 0;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function hexToNum(hex: string): number {
  if (!hex || hex[0] !== "#" || hex.length < 7) return 0;
  const n = parseInt(hex.slice(1, 7), 16);
  return Number.isFinite(n) ? n : 0;
}
