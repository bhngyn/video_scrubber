/**
 * Renders a single tile from a derived `thumbs_1s.jpg` sprite as a CSS
 * background-image / background-position pair. Cheap enough that we can use
 * it freely in lists (Moments tab, scene-match strip, command palette).
 *
 * The query layer caches the manifest+image per (videoId, tier); this
 * component is purely a visual primitive.
 */
import { useThumbs } from "@/timeline/assets";
import { cn } from "@/lib/cn";

interface SpriteThumbnailProps {
  incidentId: string;
  videoId: string;
  fps: number;
  /** Source frame to render. The thumbs_1s sprite holds one tile per source-second. */
  frame: number;
  /** Display width in pixels. Height scales to the tile's aspect ratio. */
  width?: number;
  /** Tile sampling tier. Defaults to "1s" — the right choice for almost everywhere. */
  tier?: "1s" | "5f";
  className?: string;
}

export function SpriteThumbnail({
  incidentId,
  videoId,
  fps,
  frame,
  width = 96,
  tier = "1s",
  className,
}: SpriteThumbnailProps) {
  const thumbs = useThumbs(incidentId, videoId, tier, true);
  const data = thumbs.data;
  if (!data) {
    const aspect = 16 / 9;
    return (
      <div
        className={cn("bg-page rounded-sm", className)}
        style={{
          width,
          height: width / aspect,
        }}
        aria-hidden="true"
      />
    );
  }

  const { manifest, image } = data;
  const idx = data.tileIndexForFrame(frame, fps);
  const col = idx % manifest.cols;
  const row = Math.floor(idx / manifest.cols);
  const scale = width / manifest.tile_w;
  const height = manifest.tile_h * scale;
  return (
    <div
      className={cn("rounded-sm overflow-hidden bg-page", className)}
      style={{
        width,
        height,
        backgroundImage: `url(${image.src})`,
        backgroundRepeat: "no-repeat",
        backgroundPosition: `-${col * manifest.tile_w * scale}px -${row * manifest.tile_h * scale}px`,
        backgroundSize: `${manifest.cols * manifest.tile_w * scale}px ${manifest.rows * manifest.tile_h * scale}px`,
      }}
      role="img"
      aria-label={`thumbnail at frame ${frame}`}
    />
  );
}
