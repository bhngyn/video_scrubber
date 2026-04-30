/**
 * Stable per-video hue assignment so all clips from the same source camera
 * share a color regardless of which track they sit on. The user can scan a
 * cut and instantly see "where does cam_north appear?".
 *
 * Hashes the video id into the existing 8-color marker palette so the result
 * fits the app's visual language. Deterministic and stable across reloads.
 */
import { MARKER_PALETTE } from "@/lib/types";

export interface VideoHue {
  bg: string;          // semi-transparent fill for clip body
  border: string;      // solid color
  bandLabel: string;   // text contrast color (white-ish over solid color)
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function hueForVideo(videoId: string): VideoHue {
  const idx = hash(videoId) % MARKER_PALETTE.length;
  const entry = MARKER_PALETTE[idx];
  return {
    bg: hexWithAlpha(entry.color, 0.18),
    border: entry.color,
    bandLabel: "#0a0a0c",
  };
}

function hexWithAlpha(hex: string, alpha: number): string {
  const m = hex.replace("#", "");
  const r = parseInt(m.slice(0, 2), 16);
  const g = parseInt(m.slice(2, 4), 16);
  const b = parseInt(m.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
