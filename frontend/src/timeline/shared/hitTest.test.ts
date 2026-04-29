import { describe, it, expect } from "vitest";
import { pickMarkerAt } from "./hitTest";
import type { MarkerRead } from "@/lib/types";
import type { ViewportState } from "@/store/playhead";

function makeMarker(overrides: Partial<MarkerRead> = {}): MarkerRead {
  return {
    id: "m1",
    video_id: "v1",
    kind: "point",
    start_frame: 0,
    start_seconds: 0,
    end_frame: null,
    end_seconds: null,
    label: "",
    description: "",
    category: "amber",
    color: "#ffb224",
    created_at: "",
    created_by: "",
    ...overrides,
  };
}

const noop = () => {
  /* unused setter */
};

function makeVp(startFrame: number, framesPerPixel: number): ViewportState {
  return {
    startFrame,
    framesPerPixel,
    setViewport: noop,
    fit: noop,
    zoomToward: noop,
    centerOnFrame: noop,
  };
}

describe("pickMarkerAt", () => {
  const vp = makeVp(0, 1); // 1 frame per pixel, no offset

  it("returns null on empty markers", () => {
    expect(pickMarkerAt(50, [], vp)).toBeNull();
  });

  it("hits a point marker within ±6 px", () => {
    const m = [makeMarker({ id: "p", start_frame: 100 })];
    expect(pickMarkerAt(100, m, vp)?.id).toBe("p");
    expect(pickMarkerAt(94, m, vp)?.id).toBe("p");
    expect(pickMarkerAt(106, m, vp)?.id).toBe("p");
    expect(pickMarkerAt(93, m, vp)).toBeNull();
    expect(pickMarkerAt(107, m, vp)).toBeNull();
  });

  it("hits a segment over its full extent (with 1 px slop on each end)", () => {
    const m = [
      makeMarker({
        id: "s",
        kind: "segment",
        start_frame: 100,
        end_frame: 300,
        end_seconds: 10,
      }),
    ];
    expect(pickMarkerAt(99, m, vp)?.id).toBe("s");
    expect(pickMarkerAt(100, m, vp)?.id).toBe("s");
    expect(pickMarkerAt(200, m, vp)?.id).toBe("s");
    expect(pickMarkerAt(301, m, vp)?.id).toBe("s");
    expect(pickMarkerAt(98, m, vp)).toBeNull();
    expect(pickMarkerAt(302, m, vp)).toBeNull();
  });

  it("prefers segments over points when both could match", () => {
    const m = [
      makeMarker({ id: "p", kind: "point", start_frame: 200 }),
      makeMarker({
        id: "s",
        kind: "segment",
        start_frame: 100,
        end_frame: 300,
        end_seconds: 10,
      }),
    ];
    expect(pickMarkerAt(200, m, vp)?.id).toBe("s");
  });

  it("respects viewport offset and zoom", () => {
    // startFrame=100, fpp=2 → frame 200 is at x=50.
    const vp2 = makeVp(100, 2);
    const m = [makeMarker({ id: "p", start_frame: 200 })];
    expect(pickMarkerAt(50, m, vp2)?.id).toBe("p");
    expect(pickMarkerAt(0, m, vp2)).toBeNull();
  });

  it("excludes off-screen markers", () => {
    // Marker at frame 1000, viewport shows frames 0..100 at fpp=1 → x=1000 (off-screen).
    const m = [makeMarker({ id: "p", start_frame: 1000 })];
    expect(pickMarkerAt(50, m, vp)).toBeNull();
  });

  it("ignores segment markers without an end_frame", () => {
    const m = [
      makeMarker({ id: "s", kind: "segment", start_frame: 100, end_frame: null }),
    ];
    expect(pickMarkerAt(100, m, vp)).toBeNull();
  });
});
