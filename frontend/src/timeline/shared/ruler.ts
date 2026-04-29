/**
 * Ruler tick math. Used by both 2D and WebGL renderers.
 *
 * ``pickNiceInterval`` rounds a desired interval (in seconds) up to the next
 * "nice" value — sub-second fractions, then 0.5s, 1s, 2s, 5s, 10s, 15s, 30s,
 * 1min, 2min, 5min, 10min, 30min, 1hr.
 *
 * ``formatTickLabel`` formats a major-tick label given the chosen interval —
 * sub-second intervals get decimals, second-and-larger get HH:MM:SS or MM:SS.
 */

export function pickNiceInterval(seconds: number): number {
  if (seconds <= 0) return 1;
  const candidates = [
    1 / 60,
    1 / 30,
    1 / 10,
    0.5,
    1,
    2,
    5,
    10,
    15,
    30,
    60,
    120,
    300,
    600,
    1800,
    3600,
  ];
  for (const c of candidates) if (c >= seconds) return c;
  return candidates[candidates.length - 1];
}

export function formatTickLabel(seconds: number, intervalSec: number): string {
  if (intervalSec < 1) {
    return `${seconds.toFixed(intervalSec < 0.1 ? 2 : 1)}s`;
  }
  const total = Math.round(seconds);
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pp = (n: number) => String(n).padStart(2, "0");
  if (h > 0) return `${pp(h)}:${pp(m)}:${pp(s)}`;
  return `${pp(m)}:${pp(s)}`;
}
