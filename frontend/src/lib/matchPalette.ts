/**
 * Deterministic, accessible color per partner videoId.
 *
 * The MatchSummary strip color-codes match bands by *which other clip* they
 * resemble. Same partner ID → same color across every video's strip in an
 * incident, so investigators can recognise "ah, that's the cam-B band again"
 * at a glance. Hash → palette index keeps it stable without any DB.
 *
 * Palette is hand-tuned to:
 *   - stay distinct from the marker palette (which leans warm)
 *   - keep good contrast on the dark canvas background at alpha 0.35
 *   - run cool/neutral so match bands read as "ambient suggestion", not
 *     "authored marker".
 */
const MATCH_PALETTE: readonly string[] = [
  "#4cc9f0", // cyan
  "#3e63dd", // blue
  "#8e4ec6", // violet
  "#46a758", // green
  "#0091a8", // teal
  "#9bb3d4", // pale slate
  "#cd6f3c", // muted orange
  "#b58900", // ochre
] as const;

/** djb2 string hash → palette index. Cheap, stable, no crypto needed. */
function hashString(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return h >>> 0;
}

export function videoIdToColor(videoId: string): string {
  return MATCH_PALETTE[hashString(videoId) % MATCH_PALETTE.length];
}
