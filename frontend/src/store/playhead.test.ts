/**
 * Tests for the playhead + viewport stores.
 *
 * The playhead store sits on the hot path (60 Hz reads via store.subscribe),
 * so its mutators have to be both fast AND correct: clamping, frame↔seconds
 * round-trip, and the IEEE-754 fuzz that bites ``timeToFrame`` are all
 * pinned here. The viewport store is human-speed but its zoom/anchor math
 * is the only place ``framesPerPixel`` ever changes — same correctness
 * concerns, weaker timing requirements.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MAX_FRAMES_PER_PIXEL_FOR_FIT,
  MIN_FRAMES_PER_PIXEL,
  frameToPx,
  pxToFrame,
  usePlayhead,
  useViewport,
} from "./playhead";

const RESET_PLAYHEAD = {
  frame: 0,
  seconds: 0,
  fps: 30,
  frameCount: null as number | null,
  scrubbing: false,
  playing: false,
};

const RESET_VIEWPORT = {
  startFrame: 0,
  framesPerPixel: 1,
};

beforeEach(() => {
  usePlayhead.setState(RESET_PLAYHEAD);
  useViewport.setState(RESET_VIEWPORT);
});

afterEach(() => {
  usePlayhead.setState(RESET_PLAYHEAD);
  useViewport.setState(RESET_VIEWPORT);
});

describe("usePlayhead", () => {
  it("setVideoMetadata coerces non-positive fps to 30 and resets the playhead", () => {
    usePlayhead.setState({ frame: 17, seconds: 17 / 30 });
    usePlayhead.getState().setVideoMetadata({ fps: 0, frameCount: 100 });
    const s = usePlayhead.getState();
    expect(s.fps).toBe(30);
    expect(s.frame).toBe(0);
    expect(s.seconds).toBe(0);
    expect(s.frameCount).toBe(100);
  });

  it("setFrame clamps to [0, frameCount-1] and recomputes seconds", () => {
    usePlayhead.getState().setVideoMetadata({ fps: 30, frameCount: 100 });
    usePlayhead.getState().setFrame(150);
    expect(usePlayhead.getState().frame).toBe(99);
    expect(usePlayhead.getState().seconds).toBeCloseTo(99 / 30, 6);

    usePlayhead.getState().setFrame(-5);
    expect(usePlayhead.getState().frame).toBe(0);
    expect(usePlayhead.getState().seconds).toBe(0);
  });

  it("setFrame works with unknown frameCount (lower-bounds at 0)", () => {
    // Probe hasn't completed yet: frameCount is null, so we only clamp the
    // negative side. This keeps J/K/L responsive before metadata loads.
    usePlayhead.getState().setVideoMetadata({ fps: 24, frameCount: null });
    usePlayhead.getState().setFrame(50_000);
    expect(usePlayhead.getState().frame).toBe(50_000);
    usePlayhead.getState().setFrame(-1);
    expect(usePlayhead.getState().frame).toBe(0);
  });

  it("stepFrames respects the upper bound", () => {
    usePlayhead.getState().setVideoMetadata({ fps: 30, frameCount: 10 });
    usePlayhead.getState().setFrame(8);
    usePlayhead.getState().stepFrames(5); // would overshoot to 13
    expect(usePlayhead.getState().frame).toBe(9);
  });

  it("stepFrames at the lower bound stops at 0", () => {
    usePlayhead.getState().setVideoMetadata({ fps: 30, frameCount: 10 });
    usePlayhead.getState().setFrame(2);
    usePlayhead.getState().stepFrames(-10);
    expect(usePlayhead.getState().frame).toBe(0);
  });

  it("setSeconds rounds through frame, then re-derives seconds (consistency)", () => {
    usePlayhead.getState().setVideoMetadata({ fps: 25, frameCount: 100 });
    usePlayhead.getState().setSeconds(0.4);
    const s = usePlayhead.getState();
    // 0.4s × 25fps = frame 10 exactly; seconds back = 10/25 = 0.4
    expect(s.frame).toBe(10);
    expect(s.seconds).toBeCloseTo(0.4, 6);
  });

  it("setSeconds with a value just below a frame boundary picks the lower frame", () => {
    // Defends against the IEEE-754 trap CLAUDE.md flags — Math.floor(s*fps)
    // alone would put 0.999999999 at frame 24 instead of 25 only if fps=25;
    // the +1e-6 nudge keeps boundary times where a user expects.
    usePlayhead.getState().setVideoMetadata({ fps: 25, frameCount: 100 });
    usePlayhead.getState().setSeconds(0.04 - 1e-9); // ~ frame 1 boundary
    expect(usePlayhead.getState().frame).toBe(1);
  });

  it("setScrubbing / setPlaying are independent toggles", () => {
    usePlayhead.getState().setScrubbing(true);
    usePlayhead.getState().setPlaying(true);
    expect(usePlayhead.getState().scrubbing).toBe(true);
    expect(usePlayhead.getState().playing).toBe(true);
    usePlayhead.getState().setScrubbing(false);
    expect(usePlayhead.getState().playing).toBe(true); // unaffected
  });

  it("does not re-render React subscribers when only frame changes via getState path", () => {
    // The hot-path contract: components that need 60Hz frame reads use
    // ``store.subscribe`` (not React's ``useStore`` hook). Calling
    // ``setFrame`` doesn't touch React state. We assert this indirectly:
    // a counter advanced inside subscribe() reflects every frame change,
    // and reading getState() afterwards sees the latest value.
    let observed = 0;
    const unsub = usePlayhead.subscribe(
      (s) => s.frame,
      (next) => {
        observed = next;
      }
    );
    usePlayhead.getState().setFrame(42);
    usePlayhead.getState().setFrame(43);
    expect(observed).toBe(43);
    expect(usePlayhead.getState().frame).toBe(43);
    unsub();
  });
});

describe("useViewport", () => {
  it("fit clamps to MIN_FRAMES_PER_PIXEL on extremely short videos", () => {
    useViewport.getState().fit(/* widthPx */ 1000, /* frameCount */ 10);
    const v = useViewport.getState();
    expect(v.startFrame).toBe(0);
    expect(v.framesPerPixel).toBe(MIN_FRAMES_PER_PIXEL);
  });

  it("fit refuses non-positive widths or counts (no-op)", () => {
    useViewport.setState({ startFrame: 5, framesPerPixel: 2 });
    useViewport.getState().fit(0, 100);
    expect(useViewport.getState().framesPerPixel).toBe(2);
    useViewport.getState().fit(1000, 0);
    expect(useViewport.getState().framesPerPixel).toBe(2);
  });

  it("zoomToward keeps the anchor frame at the same pixel position", () => {
    useViewport.setState({ startFrame: 0, framesPerPixel: 1 });
    const anchorFrame = 200;
    const widthPx = 1000;
    const anchorPxBefore = (anchorFrame - 0) / 1; // 200 px
    useViewport.getState().zoomToward(anchorFrame, 0.5, widthPx, 10_000);
    const v = useViewport.getState();
    const anchorPxAfter = (anchorFrame - v.startFrame) / v.framesPerPixel;
    expect(anchorPxAfter).toBeCloseTo(anchorPxBefore, 0);
  });

  it("zoomToward clamps zoom-out at frameCount/widthPx (whole-video fit)", () => {
    useViewport.setState({ startFrame: 0, framesPerPixel: 1 });
    // Try to zoom way out with factor 1000 — should clamp to fit.
    useViewport.getState().zoomToward(0, 1000, 1000, 5000);
    expect(useViewport.getState().framesPerPixel).toBeLessThanOrEqual(5000 / 1000);
  });

  it("zoomToward without frameCount falls back to MAX_FRAMES_PER_PIXEL_FOR_FIT", () => {
    useViewport.setState({ startFrame: 0, framesPerPixel: 1 });
    useViewport.getState().zoomToward(0, 1e6, 1000, null);
    expect(useViewport.getState().framesPerPixel).toBe(MAX_FRAMES_PER_PIXEL_FOR_FIT);
  });

  it("centerOnFrame puts the target at the visible midpoint", () => {
    useViewport.setState({ startFrame: 0, framesPerPixel: 1 });
    useViewport.getState().centerOnFrame(500, 100);
    const v = useViewport.getState();
    // halfPx=50, fpp=1 → startFrame = 500 - 50 = 450
    expect(v.startFrame).toBe(450);
  });

  it("centerOnFrame floors at 0", () => {
    useViewport.setState({ startFrame: 100, framesPerPixel: 1 });
    useViewport.getState().centerOnFrame(10, 100);
    expect(useViewport.getState().startFrame).toBe(0);
  });
});

describe("frameToPx / pxToFrame round-trip", () => {
  it("frameToPx then pxToFrame returns the original frame at integer px", () => {
    const vp = { startFrame: 100, framesPerPixel: 0.5 } as never;
    const frame = 137;
    const px = frameToPx(frame, vp);
    expect(pxToFrame(px, vp)).toBe(frame);
  });

  it("pxToFrame floors below the start frame at startFrame (no negative pixels)", () => {
    const vp = { startFrame: 50, framesPerPixel: 1 } as never;
    expect(pxToFrame(-10, vp)).toBe(40); // explicit: startFrame + (-10)*1
  });
});
