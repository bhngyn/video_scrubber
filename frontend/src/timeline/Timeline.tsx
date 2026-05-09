/**
 * WebGL/PixiJS timeline.
 *
 * Architecture (per CLAUDE.md):
 *
 * - Single PixiJS ``Application`` with two child Containers:
 *   - ``staticLayer`` — retained scene; rebuilt on viewport / marker /
 *     selection / size / asset / tier change.
 *   - ``overlayLayer`` — single ``Graphics`` for the playhead. Pixi's ticker
 *     callback reads the playhead + viewport stores directly each frame and
 *     updates ``.x`` / ``.visible``. No React re-render.
 * - DPR via ``autoDensity: true`` + ``resolution: devicePixelRatio``.
 * - Wait for the first non-zero ResizeObserver callback before constructing
 *   the app (Safari throws on 0×0 contexts).
 * - ``visibilitychange`` toggles ``app.ticker.stop()`` / ``start()`` so an
 *   idle tab doesn't burn battery.
 * - Marker colors are converted from hex strings to numeric tints via
 *   ``hexToNum`` (Pixi v8 dropped string-tint support).
 * - HTML overlay div carries ruler tick labels — dodges the BitmapFont
 *   rebuild jank on tier changes.
 *
 * The status strip (duration / frame count / fps / shortcut hint) lives at
 * the bottom of this component, NOT in a separate host wrapper.
 */
import { useEffect, useLayoutEffect, useRef, type CSSProperties } from "react";
import {
  Application,
  Container,
  Graphics,
  Sprite,
  Texture,
  Rectangle,
} from "pixi.js";

import {
  useMotion,
  type ThumbsResource,
  type MotionData,
} from "./assets";
import {
  frameToPx,
  useViewport,
  usePlayhead,
} from "@/store/playhead";
import { useMarkerSelection } from "@/store/markers";
import { cn } from "@/lib/cn";
import type { MarkerRead } from "@/lib/types";
import type { WaveformData } from "@/util/waveform";

import {
  LANE_RULER_H,
  LANE_THUMBS_H,
  LANE_WAVE_H,
  LANE_MOTION_H,
  LANE_MARKERS_H,
  LANE_OFFSETS,
  LANE_GUTTER_W,
  TOTAL_H,
} from "./shared/lanes";
import { useTiers } from "./shared/useTiers";
import { useTimelineInput } from "./shared/useTimelineInput";
import { pickNiceInterval, formatTickLabel } from "./shared/ruler";
import { hexToNum } from "./shared/colors";
import type { ThumbsTier } from "./shared/tiers";
import { useSpikes, type Spike, type SpikeResult } from "./spikes";

export type LaneJobStatus =
  | "pending"
  | "processing"
  | "ready"
  | "failed"
  | undefined;

export interface TimelineProps {
  incidentId: string;
  videoId: string;
  fps: number;
  frameCount: number | null;
  duration: number | null;
  markers: MarkerRead[];
  /** Status of `thumbs_1s` job — drives the FRAMES lane caption. */
  thumbsJobStatus?: LaneJobStatus;
  /** Status of `motion` job — drives the MOTION lane caption. */
  motionJobStatus?: LaneJobStatus;
}

const BG_COLOR = 0x0f0f12;
const RULER_BG = 0x141417;
const LANE_BG = 0x0a0a0c;
const MARKERS_BG = 0x101013;
const SEPARATOR = 0x1c1c21;
const PLAYHEAD = 0x4cc9f0;
const RULER_TICK_MAJOR = 0x2a2a31;
const RULER_TICK_MINOR = 0x1c1c21;
const WAVE_FILL = 0x4cc9f0;
const WAVE_SPIKE = 0xffb224;
const PENDING_BAND = 0xffb224;
// Slate-blue at low intensity reads as "data" rather than "scaffolding"
// against the near-black lane background; high intensity stays amber.
const MOTION_LO = 0x4a6478;
const MOTION_HI = 0xffb224;
const CENTERLINE = 0x2a2a31;

export function Timeline(props: TimelineProps) {
  const {
    incidentId,
    videoId,
    fps,
    frameCount,
    duration,
    markers,
    thumbsJobStatus,
    motionJobStatus,
  } = props;

  const rootRef = useRef<HTMLDivElement>(null);
  const labelLayerRef = useRef<HTMLDivElement>(null);
  const appRef = useRef<Application | null>(null);

  // Sub-containers, populated once the app is constructed.
  const staticLayerRef = useRef<Container | null>(null);
  const overlayLayerRef = useRef<Container | null>(null);
  const playheadGfxRef = useRef<Graphics | null>(null);

  // Per-lane sub-containers — keep references so we can clear/rebuild each
  // independently rather than wiping the whole staticLayer.
  const bgLayerRef = useRef<Graphics | null>(null);
  const rulerGfxRef = useRef<Graphics | null>(null);
  const thumbsLayerRef = useRef<Container | null>(null);
  const waveGfxRef = useRef<Graphics | null>(null);
  const motionGfxRef = useRef<Graphics | null>(null);
  const markersLayerRef = useRef<Container | null>(null);

  // Texture cache per thumbs tier; keyed by tier so swap is flicker-free.
  // We also remember which HTMLImageElement each texture wraps: when the
  // underlying query refetches (asset regenerated, video swapped without a
  // remount, etc.) the new ResolvedImage is a different instance and the
  // cached Texture is stale — both leaking GPU memory and freezing the lane
  // on the prior frame data. ``ensureThumbsTexture`` re-creates on mismatch.
  const thumbsTexturesRef = useRef<
    Partial<Record<ThumbsTier, { tex: Texture; image: HTMLImageElement } | null>>
  >({});

  // Sprite pool — sized to ceil(width / tile_w) + 2.
  const thumbSpritePoolRef = useRef<Sprite[]>([]);

  // Live state refs read inside the input hook.
  const widthRef = useRef(0);
  const heightRef = useRef(TOTAL_H);
  const frameCountRef = useRef<number | null>(frameCount);
  const markersRef = useRef<MarkerRead[]>(markers);
  frameCountRef.current = frameCount;
  markersRef.current = markers;

  const {
    thumbsTier,
    waveformTier: _waveformTier,
    thumbs,
    thumbsAlt,
    waveform,
  } = useTiers(incidentId, videoId, fps);
  const motion = useMotion(incidentId, videoId, true);
  const spikeResult = useSpikes(incidentId, videoId);
  const spikeResultRef = useRef<SpikeResult | null>(spikeResult);
  spikeResultRef.current = spikeResult;

  const { onMouseDown, onWheel } = useTimelineInput({
    rootRef,
    markersRef,
    frameCountRef,
    widthRef,
  });

  // ---- Initial fit ----
  useEffect(() => {
    if (!frameCount) return;
    if (widthRef.current > 0) {
      useViewport.getState().fit(widthRef.current, frameCount);
    }
  }, [frameCount]);

  // ---- App construction (deferred until first non-zero size) ----
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    let cancelled = false;
    let app: Application | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const construct = async (initialWidth: number) => {
      if (cancelled) return;
      app = new Application();
      await app.init({
        width: initialWidth,
        height: TOTAL_H,
        backgroundColor: BG_COLOR,
        antialias: false,
        autoDensity: true,
        resolution: window.devicePixelRatio || 1,
        preference: "webgl",
      });
      if (cancelled) {
        app.destroy(true, { children: true, texture: true });
        return;
      }

      // Append the canvas (Pixi v8 names it `app.canvas`).
      root.appendChild(app.canvas);
      app.canvas.style.display = "block";
      app.canvas.style.width = "100%";
      app.canvas.style.height = `${TOTAL_H}px`;

      // Build container hierarchy.
      const staticLayer = new Container();
      const overlayLayer = new Container();
      app.stage.addChild(staticLayer);
      app.stage.addChild(overlayLayer);

      const bg = new Graphics();
      const ruler = new Graphics();
      const thumbsLayer = new Container();
      const wave = new Graphics();
      const motionGfx = new Graphics();
      const markersLayer = new Container();
      staticLayer.addChild(bg, ruler, thumbsLayer, wave, motionGfx, markersLayer);

      const playhead = new Graphics();
      overlayLayer.addChild(playhead);
      drawPlayheadShape(playhead);

      appRef.current = app;
      staticLayerRef.current = staticLayer;
      overlayLayerRef.current = overlayLayer;
      bgLayerRef.current = bg;
      rulerGfxRef.current = ruler;
      thumbsLayerRef.current = thumbsLayer;
      waveGfxRef.current = wave;
      motionGfxRef.current = motionGfx;
      markersLayerRef.current = markersLayer;
      playheadGfxRef.current = playhead;

      // Hook the ticker for the playhead. Also: while the user has pressed
      // ``I`` but not yet ``O``, the pending-in band tracks the live playhead
      // — repaint markers each tick, but only for the duration of the
      // pending state.
      app.ticker.add(() => {
        const ph = usePlayhead.getState();
        const vp = useViewport.getState();
        const x = frameToPx(ph.frame, vp);
        const w = widthRef.current;
        if (x >= -1 && x <= w + 1) {
          playhead.x = Math.round(x);
          playhead.visible = true;
        } else {
          playhead.visible = false;
        }
        if (useMarkerSelection.getState().pendingInFrame != null) {
          paintMarkers();
        }
      });

      // First paint.
      paintAll();
    };

    // Visibility — pause ticker when hidden.
    const onVisibility = () => {
      const a = appRef.current;
      if (!a) return;
      if (document.hidden) a.ticker.stop();
      else a.ticker.start();
    };
    document.addEventListener("visibilitychange", onVisibility);

    // ResizeObserver: defer construction until first non-zero size, then
    // forward subsequent resizes to the app.
    resizeObserver = new ResizeObserver(() => {
      const rect = root.getBoundingClientRect();
      const w = Math.floor(rect.width);
      if (w <= 0) return;
      widthRef.current = w;
      heightRef.current = TOTAL_H;

      if (!appRef.current) {
        construct(w);
        return;
      }
      appRef.current.renderer.resize(w, TOTAL_H);
      // Re-fit viewport on resize if frameCount known.
      if (frameCountRef.current) {
        useViewport.getState().fit(w, frameCountRef.current);
      }
      paintAll();
    });
    resizeObserver.observe(root);

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      const a = appRef.current;
      if (a) {
        // Destroy textures + children. Sprites in the pool reference shared
        // tier textures; destroying the app cleans the scene graph but we
        // also need to destroy the cached BaseTextures explicitly.
        for (const entry of Object.values(thumbsTexturesRef.current)) {
          if (entry) entry.tex.destroy(true);
        }
        thumbsTexturesRef.current = {};
        thumbSpritePoolRef.current = [];
        a.destroy(true, { children: true, texture: true });
      }
      appRef.current = null;
      staticLayerRef.current = null;
      overlayLayerRef.current = null;
      bgLayerRef.current = null;
      rulerGfxRef.current = null;
      thumbsLayerRef.current = null;
      waveGfxRef.current = null;
      motionGfxRef.current = null;
      markersLayerRef.current = null;
      playheadGfxRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Repaint orchestration ----
  function paintAll() {
    paintBackground();
    paintRuler();
    paintThumbs();
    paintWaveform();
    paintMotion();
    paintMarkers();
  }

  // Lane backgrounds + separator lines.
  function paintBackground() {
    const bg = bgLayerRef.current;
    const w = widthRef.current;
    if (!bg || w <= 0) return;
    bg.clear();
    bg.rect(0, LANE_OFFSETS.ruler, w, LANE_RULER_H).fill(RULER_BG);
    bg.rect(0, LANE_OFFSETS.thumbs, w, LANE_THUMBS_H).fill(LANE_BG);
    bg.rect(0, LANE_OFFSETS.wave, w, LANE_WAVE_H).fill(LANE_BG);
    bg.rect(0, LANE_OFFSETS.motion, w, LANE_MOTION_H).fill(LANE_BG);
    bg.rect(0, LANE_OFFSETS.markers, w, LANE_MARKERS_H).fill(MARKERS_BG);

    // Separators (1 px lines).
    const seps = [
      LANE_OFFSETS.thumbs,
      LANE_OFFSETS.wave,
      LANE_OFFSETS.motion,
      LANE_OFFSETS.markers,
    ];
    for (const y of seps) {
      bg.rect(0, y, w, 1).fill(SEPARATOR);
    }
  }

  function paintRuler() {
    const gfx = rulerGfxRef.current;
    const labelLayer = labelLayerRef.current;
    const w = widthRef.current;
    if (!gfx || !labelLayer || w <= 0) return;
    gfx.clear();
    // Clear pooled label nodes.
    while (labelLayer.firstChild) labelLayer.removeChild(labelLayer.firstChild);

    const vp = useViewport.getState();
    if (fps <= 0 || vp.framesPerPixel <= 0) return;

    const targetMajorPx = 140;
    const targetMajorSeconds = (targetMajorPx * vp.framesPerPixel) / fps;
    const majorSec = pickNiceInterval(targetMajorSeconds);

    const startSec = vp.startFrame / fps;
    const endSec = (vp.startFrame + w * vp.framesPerPixel) / fps;
    const firstTick = Math.floor(startSec / majorSec) * majorSec;

    for (let t = firstTick; t <= endSec + majorSec; t += majorSec) {
      const f = t * fps;
      const x = (f - vp.startFrame) / vp.framesPerPixel;
      if (x < -50 || x > w + 50) continue;
      gfx.rect(Math.round(x), 0, 1, LANE_RULER_H).fill(RULER_TICK_MAJOR);

      // HTML label.
      const span = document.createElement("span");
      span.textContent = formatTickLabel(t, majorSec);
      span.style.position = "absolute";
      span.style.left = `${Math.round(x) + 4}px`;
      span.style.top = "2px";
      span.style.fontFamily = "JetBrains Mono, ui-monospace, monospace";
      span.style.fontSize = "11px";
      span.style.color = "#9b9ba6";
      span.style.pointerEvents = "none";
      span.style.whiteSpace = "nowrap";
      labelLayer.appendChild(span);
    }

    // Minor ticks (5 per major).
    const minorSec = majorSec / 5;
    const firstMinor = Math.floor(startSec / minorSec) * minorSec;
    for (let t = firstMinor; t <= endSec + minorSec; t += minorSec) {
      const f = t * fps;
      const x = (f - vp.startFrame) / vp.framesPerPixel;
      if (x < -10 || x > w + 10) continue;
      gfx.rect(Math.round(x), LANE_RULER_H - 6, 1, 6).fill(RULER_TICK_MINOR);
    }
  }

  function paintThumbs() {
    const layer = thumbsLayerRef.current;
    const w = widthRef.current;
    if (!layer || w <= 0) return;

    // Prefer the active tier; fall back to whichever tier *did* finish
    // loading so the lane never sits empty just because the chosen tier's
    // job lags behind the other.
    let activeTier: ThumbsTier = thumbsTier;
    let data = thumbs.data as ThumbsResource | undefined;
    if (!data && thumbsAlt.data) {
      data = thumbsAlt.data as ThumbsResource;
      activeTier = thumbsTier === "1s" ? "5f" : "1s";
    }
    if (!data) {
      layer.removeChildren();
      // Destroy pooled textures referencing the prior atlas.
      for (const sprite of thumbSpritePoolRef.current) {
        sprite.texture?.destroy(false);
      }
      thumbSpritePoolRef.current = [];
      return;
    }

    // Ensure a base Texture exists for this tier (one per atlas image).
    const tierTex = ensureThumbsTexture(activeTier, data);
    if (!tierTex) return;

    const tileW = data.manifest.tile_w;
    const tileH = data.manifest.tile_h;
    const drawH = LANE_THUMBS_H;
    const needed = Math.ceil(w / tileW) + 2;

    // Resize sprite pool.
    const pool = thumbSpritePoolRef.current;
    while (pool.length < needed) {
      const s = new Sprite();
      s.y = LANE_OFFSETS.thumbs;
      s.height = drawH;
      pool.push(s);
      layer.addChild(s);
    }
    while (pool.length > needed) {
      const s = pool.pop();
      if (s) {
        layer.removeChild(s);
        // The sprite's texture is a per-sprite frame view; destroy it but
        // keep the underlying source alive (other sprites still reference it).
        s.texture?.destroy(false);
        s.destroy({ texture: false });
      }
    }

    const vp = useViewport.getState();
    let i = 0;
    for (let x = 0; x < w; x += tileW) {
      const frameAtX = vp.startFrame + x * vp.framesPerPixel;
      const idx = data.tileIndexForFrame(frameAtX, fps);
      const col = idx % data.manifest.cols;
      const row = Math.floor(idx / data.manifest.cols);
      const sprite = pool[i++];
      if (!sprite) break;
      // In Pixi v8, Texture.frame is read-only after construction. Build a
      // fresh Texture wrapper around the shared TextureSource each time the
      // tile index changes. The wrapper is cheap (Rectangle + source ref);
      // the GPU upload happens only once per atlas.
      sprite.texture?.destroy(false);
      sprite.texture = new Texture({
        source: tierTex.source,
        frame: new Rectangle(col * tileW, row * tileH, tileW, tileH),
      });
      sprite.x = x;
      sprite.y = LANE_OFFSETS.thumbs;
      sprite.width = tileW;
      sprite.height = drawH;
      sprite.visible = true;
    }
    for (; i < pool.length; i++) pool[i].visible = false;
  }

  function ensureThumbsTexture(tier: ThumbsTier, data: ThumbsResource): Texture | null {
    const cached = thumbsTexturesRef.current[tier];
    if (cached && cached.image === data.image) return cached.tex;
    if (cached) cached.tex.destroy(true);
    try {
      const tex = Texture.from(data.image);
      thumbsTexturesRef.current[tier] = { tex, image: data.image };
      return tex;
    } catch (err) {
      thumbsTexturesRef.current[tier] = null;
      // eslint-disable-next-line no-console
      console.error("[timeline] thumbs texture create failed", { tier, err });
      return null;
    }
  }

  function paintWaveform() {
    const gfx = waveGfxRef.current;
    const w = widthRef.current;
    if (!gfx || w <= 0) return;
    gfx.clear();
    const wf = waveform.data as WaveformData | undefined;
    if (!wf) return;

    const vp = useViewport.getState();
    const y = LANE_OFFSETS.wave;
    const height = LANE_WAVE_H;
    const midY = y + height / 2;
    const ampPx = (height - 4) / 2;
    const samplesPerSecond = wf.sampleRate;
    const bucketSecs = wf.bucketSamples / samplesPerSecond;
    const fpp = vp.framesPerPixel;

    const spikes = spikeResultRef.current;
    const spikeMaskSec: Uint8Array | null = spikes
      ? buildSpikeMaskInSeconds(spikes.spikes)
      : null;

    for (let x = 0; x < w; x++) {
      const frameAtX = vp.startFrame + x * fpp;
      const tAtX = frameAtX / fps;
      const startBucket = Math.max(0, Math.floor(tAtX / bucketSecs));
      const endBucket = Math.max(
        startBucket + 1,
        Math.ceil((tAtX + fpp / fps) / bucketSecs),
      );
      if (startBucket >= wf.numBuckets) break;
      let lo = 0;
      let hi = 0;
      const upper = Math.min(endBucket, wf.numBuckets);
      for (let b = startBucket; b < upper; b++) {
        const min = wf.peaks[b * 2];
        const max = wf.peaks[b * 2 + 1];
        if (min < lo) lo = min;
        if (max > hi) hi = max;
      }

      let inSpike = false;
      if (spikeMaskSec) {
        const sStart = Math.floor(tAtX);
        const sEnd = Math.max(sStart + 1, Math.ceil(tAtX + fpp / fps));
        for (let s = sStart; s < sEnd; s++) {
          if (s >= 0 && s < spikeMaskSec.length && spikeMaskSec[s]) { inSpike = true; break; }
        }
      }

      const yLo = midY - (lo / 32768) * ampPx;
      const yHi = midY - (hi / 32768) * ampPx;
      const barTop = Math.min(yLo, yHi);
      const barH = Math.max(1, Math.abs(yLo - yHi));
      gfx.rect(x, barTop, 1, barH).fill({
        color: inSpike ? WAVE_SPIKE : WAVE_FILL,
        alpha: 0.85,
      });
    }

    // Centerline.
    gfx.rect(0, Math.round(midY), w, 1).fill(CENTERLINE);

    // Spike underline strip.
    if (spikes) {
      for (const sp of spikes.spikes) {
        const x0 = (sp.startSeconds * fps - vp.startFrame) / fpp;
        const x1 = (sp.endSeconds * fps - vp.startFrame) / fpp;
        if (x1 < 0 || x0 > w) continue;
        const left = Math.max(0, x0);
        const right = Math.min(w, x1);
        gfx.rect(left, y + height - 2, Math.max(2, right - left), 2).fill(WAVE_SPIKE);
      }
    }
  }

  function buildSpikeMaskInSeconds(spikes: readonly Spike[]): Uint8Array {
    let lastSec = 0;
    for (const sp of spikes) {
      if (sp.endSeconds > lastSec) lastSec = sp.endSeconds;
    }
    const mask = new Uint8Array(Math.ceil(lastSec) + 1);
    for (const sp of spikes) {
      const start = Math.max(0, Math.floor(sp.startSeconds));
      const end = Math.min(mask.length, Math.ceil(sp.endSeconds));
      for (let s = start; s < end; s++) mask[s] = 1;
    }
    return mask;
  }

  function paintMotion() {
    const gfx = motionGfxRef.current;
    const w = widthRef.current;
    if (!gfx || w <= 0) return;
    gfx.clear();

    const data = motion.data as MotionData | undefined;
    if (!data) return;

    const vp = useViewport.getState();
    const y = LANE_OFFSETS.motion;
    const height = LANE_MOTION_H;
    const intervalSec = data.interval_s || 1.0;

    // Baseline rule so the lane has a visible floor even when peaks are zero.
    gfx.rect(0, y + height - 1, w, 1).fill(SEPARATOR);

    for (let x = 0; x < w; x++) {
      const frameAtX = vp.startFrame + x * vp.framesPerPixel;
      const tStart = frameAtX / fps;
      const tEnd = tStart + vp.framesPerPixel / fps;
      const i0 = Math.max(0, Math.floor(tStart / intervalSec));
      const i1 = Math.min(data.samples.length, Math.ceil(tEnd / intervalSec));
      let peak = 0;
      for (let i = i0; i < i1; i++) {
        const v = data.samples[i];
        if (v > peak) peak = v;
      }
      if (peak === 0) continue;
      const h = Math.min(height - 2, Math.max(1, Math.round(peak * 6 * (height - 2))));
      const top = y + (height - h);
      // Continuous color across peak intensity; saturate to MOTION_HI at 0.5.
      const t = Math.min(1, peak / 0.5);
      const color = lerpColor(MOTION_LO, MOTION_HI, t);
      gfx.rect(x, top, 1, h).fill(color);
    }
  }

  function paintMarkers() {
    const layer = markersLayerRef.current;
    const w = widthRef.current;
    if (!layer || w <= 0) return;
    layer.removeChildren();
    const vp = useViewport.getState();
    const y = LANE_OFFSETS.markers;
    const height = LANE_MARKERS_H;
    const segHalf = (height - 12) / 2;
    const segCenterY = y + height / 2;
    const sel = useMarkerSelection.getState();
    const selectedId = sel.selectedId;

    for (const m of markersRef.current) {
      const startPx = (m.start_frame - vp.startFrame) / vp.framesPerPixel;
      const tint = hexToNum(m.color);
      const g = new Graphics();
      if (m.kind === "segment" && m.end_frame != null) {
        const endPx = (m.end_frame - vp.startFrame) / vp.framesPerPixel;
        if (endPx < -2 || startPx > w + 2) continue;
        const x0 = Math.max(-2, startPx);
        const x1 = Math.min(w + 2, endPx);
        const widthPx = Math.max(2, x1 - x0);
        g.rect(x0, segCenterY - segHalf, widthPx, segHalf * 2).fill({
          color: tint,
          alpha: m.id === selectedId ? 0.55 : 0.32,
        });
        g.rect(x0, segCenterY - segHalf, widthPx, segHalf * 2).stroke({
          color: tint,
          width: m.id === selectedId ? 2 : 1,
        });
      } else {
        if (startPx < -8 || startPx > w + 8) continue;
        // Pin: triangle on top of vertical stem. Round x and use a 2px stem
        // so the marker stays visible at any DPR — a 1px stem at sub-pixel
        // offsets snaps off-pixel and effectively disappears.
        const x = Math.round(startPx);
        g.poly([
          x, y + 4,
          x - 5, y + 12,
          x + 5, y + 12,
        ]).fill(tint);
        g.rect(x - 1, y + 12, 2, height - 14).fill(
          m.id === selectedId ? 0xffffff : tint,
        );
      }
      layer.addChild(g);
    }

    // Pending-in band: translucent amber rectangle from pending-in to
    // current playhead, dashed border. Tracked on the ticker while pending
    // is active.
    if (sel.pendingInFrame != null) {
      const ph = usePlayhead.getState();
      const f0 = Math.min(sel.pendingInFrame, ph.frame);
      const f1 = Math.max(sel.pendingInFrame, ph.frame);
      const x0 = (f0 - vp.startFrame) / vp.framesPerPixel;
      const x1 = (f1 - vp.startFrame) / vp.framesPerPixel;
      if (x1 >= 0 && x0 <= w) {
        const left = Math.max(-2, x0);
        const right = Math.min(w + 2, x1);
        const widthPx = Math.max(2, right - left);
        const band = new Graphics();
        band.rect(left, y, widthPx, height).fill({ color: PENDING_BAND, alpha: 0.22 });
        // Dashed border, 4-on / 3-off, on all four sides.
        drawDashedRect(band, left, y, widthPx, height, PENDING_BAND, 4, 3);
        layer.addChild(band);
      }
    }
  }

  // ---- Subscribe to data + viewport + selection changes and repaint. ----
  useEffect(() => {
    if (!appRef.current) return;
    paintAll();
    const unsubVp = useViewport.subscribe(() => paintAll());
    const unsubSel = useMarkerSelection.subscribe(() => paintMarkers());
    return () => {
      unsubVp();
      unsubSel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thumbs.data, thumbsAlt.data, waveform.data, motion.data, fps, frameCount, markers, thumbsTier, spikeResult]);

  // Lane-status captions tell the user *why* a lane is empty when its
  // backing job is still running or has failed. When the asset is present
  // (or the alt tier is filling in), no caption renders.
  const thumbsCaption =
    !thumbs.data && !thumbsAlt.data
      ? laneCaption("thumbnails", thumbsJobStatus, thumbs.isError)
      : null;
  const motionCaption = !motion.data
    ? laneCaption("motion", motionJobStatus, motion.isError)
    : null;

  return (
    <div className="relative bg-page select-none">
      <div className="flex">
        <LaneGutter />
        <div
          ref={rootRef}
          className="relative cursor-crosshair flex-1 min-w-0"
          style={{ height: TOTAL_H }}
          onMouseDown={onMouseDown}
          onWheel={onWheel}
          // Timeline scrub + zoom is a graphical interaction surface that
          // doesn't map to a single ARIA role. ``application`` tells screen
          // readers to pass keystrokes through to the page (so J/K/L,
          // ,/., M/I/O still work) and the label gives a non-empty
          // announcement on focus. Per-zone ARIA semantics on individual
          // lanes / markers / playhead would be a much bigger project.
          role="application"
          aria-label="Video timeline. Scrub the playhead by clicking; zoom with the scroll wheel. Use J/K/L for transport, comma and period to step frames, M/I/O for markers."
        >
          <div
            ref={labelLayerRef}
            className="absolute inset-x-0 top-0 pointer-events-none"
            style={{ height: LANE_RULER_H }}
          />
          {thumbsCaption && (
            <div
              className={cn(
                "absolute left-2 right-2 flex items-center pointer-events-none",
                "text-prose-xs font-tabular",
                thumbsCaption.tone === "error"
                  ? "text-feedback-error"
                  : "text-ink-tertiary",
              )}
              style={{
                top: LANE_OFFSETS.thumbs,
                height: LANE_THUMBS_H,
              }}
            >
              {thumbsCaption.text}
            </div>
          )}
          {motionCaption && (
            <div
              className={cn(
                "absolute left-2 right-2 flex items-center pointer-events-none",
                "text-prose-xs font-tabular",
                motionCaption.tone === "error"
                  ? "text-feedback-error"
                  : "text-ink-tertiary",
              )}
              style={{
                top: LANE_OFFSETS.motion,
                height: LANE_MOTION_H,
              }}
            >
              {motionCaption.text}
            </div>
          )}
        </div>
      </div>

      {/* Status strip below */}
      <div className="h-6 bg-panel border-t border-border px-3 flex items-center gap-3 text-xs text-ink-tertiary">
        <span>{duration ? formatDuration(duration) : "—"}</span>
        <span>·</span>
        <span>{frameCount ?? "—"} frames</span>
        <span>·</span>
        <span>{fps} fps</span>
        <span className="ml-auto">
          Press M for marker · J/K/L transport · ?
        </span>
      </div>
    </div>
  );
}

/**
 * Compute a "why is this lane empty?" caption, given the job status and
 * the query-error flag for the asset. Returns null when no caption should
 * render (the most common case — the lane will fill in shortly).
 */
function laneCaption(
  what: string,
  status: LaneJobStatus,
  isError: boolean,
): { text: string; tone: "info" | "error" } | null {
  if (status === "failed" || isError) {
    return { text: `${what} failed — see job log`, tone: "error" };
  }
  if (status === "pending" || status === "processing") {
    return { text: `Generating ${what}…`, tone: "info" };
  }
  if (status === "ready") {
    // Job done but query hasn't resolved yet — treat as a quick "Loading…".
    return { text: "Loading…", tone: "info" };
  }
  // Status unknown (job kind not present in the jobs array yet) — keep
  // quiet rather than show a confusing message.
  return null;
}

/**
 * Left-hand lane labels. Pure HTML — does not interact with the canvas or
 * input handlers; clicks here do not scrub the playhead. Labels are
 * absolutely positioned at each lane's vertical offset so they line up with
 * the canvas content next to them. The ruler row is intentionally unlabeled
 * — its tick labels already occupy that space.
 */
function LaneGutter() {
  const labelStyle: CSSProperties = {
    position: "absolute",
    right: 8,
    fontFamily: "JetBrains Mono, ui-monospace, monospace",
    fontSize: 10,
    color: "#9b9ba6",
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    pointerEvents: "none",
  };
  const laneCenter = (offset: number, height: number) =>
    offset + height / 2 - 6; // 6 ≈ half of 10px line-height
  return (
    <div
      className="relative shrink-0"
      style={{
        width: LANE_GUTTER_W,
        height: TOTAL_H,
        background: "#0a0a0c",
        borderRight: "1px solid #1c1c21",
      }}
      aria-hidden="true"
    >
      <span style={{ ...labelStyle, top: laneCenter(LANE_OFFSETS.thumbs, LANE_THUMBS_H) }}>Frames</span>
      <span style={{ ...labelStyle, top: laneCenter(LANE_OFFSETS.wave, LANE_WAVE_H) }}>Audio</span>
      <span style={{ ...labelStyle, top: laneCenter(LANE_OFFSETS.motion, LANE_MOTION_H) }}>Motion</span>
      <span style={{ ...labelStyle, top: laneCenter(LANE_OFFSETS.markers, LANE_MARKERS_H) }}>Markers</span>
    </div>
  );
}

function drawPlayheadShape(g: Graphics) {
  // 1 px vertical line full timeline height + a 6 px circle bulb at top.
  g.rect(0, 0, 1, TOTAL_H).fill(PLAYHEAD);
  g.circle(0, 4, 3).fill(PLAYHEAD);
}

function lerpColor(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 0xff, ag = (a >> 8) & 0xff, ab = a & 0xff;
  const br = (b >> 16) & 0xff, bg = (b >> 8) & 0xff, bb = b & 0xff;
  const r = Math.round(ar + (br - ar) * t);
  const g = Math.round(ag + (bg - ag) * t);
  const bl = Math.round(ab + (bb - ab) * t);
  return (r << 16) | (g << 8) | bl;
}

function drawDashedRect(
  g: Graphics,
  x: number,
  y: number,
  w: number,
  h: number,
  color: number,
  dash: number,
  gap: number,
) {
  const stride = dash + gap;
  for (let i = 0; i < w; i += stride) {
    const seg = Math.min(dash, w - i);
    if (seg > 0) {
      g.rect(x + i, y, seg, 1).fill(color);
      g.rect(x + i, y + h - 1, seg, 1).fill(color);
    }
  }
  for (let i = 0; i < h; i += stride) {
    const seg = Math.min(dash, h - i);
    if (seg > 0) {
      g.rect(x, y + i, 1, seg).fill(color);
      g.rect(x + w - 1, y + i, 1, seg).fill(color);
    }
  }
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}
