/**
 * Loaders for the derived assets the timeline renders. All paths are served
 * by nginx at /data/incidents/<incident>/derived/<video_id>/...
 */
import { useQuery } from "@tanstack/react-query";
import { parseWaveform, type WaveformData } from "@/util/waveform";
import { thumbTileIndex } from "./shared/tiers";

export interface ThumbsManifest {
  tile_w: number;
  tile_h: number;
  cols: number;
  rows: number;
  count: number;
  interval: "1s" | "5f";
  fps: number | null;
  duration_seconds: number | null;
  /**
   * Actual sampling stride for the 1s tier in seconds. Null on the 5f tier.
   * Long videos use a wider stride so the sprite stays within the tile cap;
   * absent on manifests produced before this field was added (fall back to 1.0).
   */
  interval_seconds: number | null;
  /**
   * Actual sampling stride for the 5f tier in frames. Null on the 1s tier.
   * Absent on legacy manifests (fall back to 5).
   */
  interval_frames: number | null;
}

export interface ThumbsResource {
  manifest: ThumbsManifest;
  image: HTMLImageElement;
  /** Returns 0-based tile index for a given frame. */
  tileIndexForFrame: (frame: number, fps: number) => number;
}

function derivedUrl(
  incidentId: string,
  videoId: string,
  filename: string
): string {
  // Filenames are well-known, ASCII; no encoding needed.
  return `/data/incidents/${incidentId}/derived/${videoId}/${filename}`;
}

export function useThumbs(
  incidentId: string,
  videoId: string,
  tier: "1s" | "5f",
  enabled: boolean
) {
  return useQuery<ThumbsResource>({
    queryKey: ["thumbs", videoId, tier],
    enabled: enabled && Boolean(incidentId && videoId),
    staleTime: Infinity,
    // Backend reports the job `ready` then the worker writes the file; on a
    // cold open the asset query can fire in that window and 404. Retry with
    // backoff so the lane self-heals instead of staying empty until refresh.
    retry: 8,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
    queryFn: async () => {
      const manifestUrl = derivedUrl(incidentId, videoId, `thumbs_${tier}.json`);
      const spriteUrl = derivedUrl(incidentId, videoId, `thumbs_${tier}.jpg`);

      try {
        const manifestRes = await fetch(manifestUrl);
        if (!manifestRes.ok)
          throw new Error(`thumbs ${tier} manifest ${manifestRes.status}`);
        const manifest = (await manifestRes.json()) as ThumbsManifest;

        const image = await new Promise<HTMLImageElement>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = () => reject(new Error("thumbs sprite failed to load"));
          img.src = spriteUrl;
        });

        const tileIndexForFrame = (frame: number, fps: number) =>
          thumbTileIndex(
            frame,
            fps,
            tier,
            manifest.count,
            manifest.interval_seconds,
            manifest.interval_frames,
          );

        return { manifest, image, tileIndexForFrame };
      } catch (err) {
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn(`[timeline] thumbs ${tier} load failed`, { videoId, err });
        }
        throw err;
      }
    },
  });
}

export function useWaveform(
  incidentId: string,
  videoId: string,
  tier: "1s" | "100ms" | "10ms",
  enabled: boolean
) {
  return useQuery<WaveformData>({
    queryKey: ["waveform", videoId, tier],
    enabled: enabled && Boolean(incidentId && videoId),
    staleTime: Infinity,
    retry: 8,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
    queryFn: async () => {
      const url = derivedUrl(incidentId, videoId, `waveform_${tier}.bin`);
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`waveform ${tier} ${res.status}`);
        const buf = await res.arrayBuffer();
        return parseWaveform(buf);
      } catch (err) {
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn(`[timeline] waveform ${tier} load failed`, { videoId, err });
        }
        throw err;
      }
    },
  });
}

export function proxyUrl(incidentId: string, videoId: string): string {
  // Always served from /proxy-data/, which nginx aliases at the proxy mount.
  // When PROXY_DATA_ROOT is unset that resolves to the same host dir as /data;
  // when set, it points at the external drive. Either way the URL is stable.
  return `/proxy-data/incidents/${incidentId}/derived/${videoId}/proxy.mp4`;
}

export interface MotionData {
  interval_s: number;
  duration: number;
  fps: number | null;
  samples: number[];
}

export function useMotion(incidentId: string, videoId: string, enabled: boolean) {
  return useQuery<MotionData>({
    queryKey: ["motion", videoId],
    enabled: enabled && Boolean(incidentId && videoId),
    staleTime: Infinity,
    retry: 8,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
    queryFn: async () => {
      const url = derivedUrl(incidentId, videoId, "motion.json");
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`motion ${res.status}`);
        return (await res.json()) as MotionData;
      } catch (err) {
        if (import.meta.env.DEV) {
          // eslint-disable-next-line no-console
          console.warn(`[timeline] motion load failed`, { videoId, err });
        }
        throw err;
      }
    },
  });
}
