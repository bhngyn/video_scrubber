import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { MarkerSummary, summarize, findNearestMarker } from "./MarkerSummary";
import type { MarkerRead } from "@/lib/types";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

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
    created_at: new Date().toISOString(),
    created_by: "",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// summarize()
// ---------------------------------------------------------------------------

describe("summarize", () => {
  it("returns zero counts for empty markers", () => {
    expect(summarize([])).toEqual({
      total: 0,
      points: 0,
      segments: 0,
      categories: [],
    });
  });

  it("counts points and segments separately", () => {
    const markers = [
      makeMarker({ id: "1", kind: "point" }),
      makeMarker({ id: "2", kind: "point" }),
      makeMarker({ id: "3", kind: "segment", end_frame: 10, end_seconds: 0.33 }),
    ];
    const s = summarize(markers);
    expect(s.total).toBe(3);
    expect(s.points).toBe(2);
    expect(s.segments).toBe(1);
  });

  it("aggregates categories descending by count", () => {
    const markers = [
      makeMarker({ id: "1", category: "red", color: "#e5484d" }),
      makeMarker({ id: "2", category: "red", color: "#e5484d" }),
      makeMarker({ id: "3", category: "amber", color: "#ffb224" }),
      makeMarker({ id: "4", category: "blue", color: "#3e63dd" }),
      makeMarker({ id: "5", category: "blue", color: "#3e63dd" }),
      makeMarker({ id: "6", category: "blue", color: "#3e63dd" }),
    ];
    const s = summarize(markers);
    expect(s.categories.map((c) => c.category)).toEqual(["blue", "red", "amber"]);
    expect(s.categories.map((c) => c.count)).toEqual([3, 2, 1]);
  });

  it("falls back to amber when category is unknown", () => {
    const markers = [makeMarker({ category: "nonsense", color: "#deadbe" })];
    const s = summarize(markers);
    expect(s.categories).toHaveLength(1);
    expect(s.categories[0].category).toBe("amber");
  });
});

// ---------------------------------------------------------------------------
// findNearestMarker()
// ---------------------------------------------------------------------------

describe("findNearestMarker", () => {
  it("returns null for empty markers", () => {
    expect(findNearestMarker([], 50, 200, 1000)).toBeNull();
  });

  it("returns null when frameCount is zero", () => {
    const m = [makeMarker({ start_frame: 100 })];
    expect(findNearestMarker(m, 50, 200, 0)).toBeNull();
  });

  it("hits a point marker within ±6 px", () => {
    // 1000 frames mapped to 200 px → 5 frames per pixel.
    // Point at frame 100 is at x=20.
    const m = [makeMarker({ id: "p1", start_frame: 100 })];
    expect(findNearestMarker(m, 20, 200, 1000)?.id).toBe("p1");
    expect(findNearestMarker(m, 25, 200, 1000)?.id).toBe("p1"); // within 6px
    expect(findNearestMarker(m, 30, 200, 1000)).toBeNull(); // beyond 6px
  });

  it("hits a segment band over its full extent", () => {
    // 1000 frames to 200 px → segment from frame 100..300 spans x=20..60.
    const m = [
      makeMarker({
        id: "s1",
        kind: "segment",
        start_frame: 100,
        end_frame: 300,
        end_seconds: 10,
      }),
    ];
    expect(findNearestMarker(m, 20, 200, 1000)?.id).toBe("s1");
    expect(findNearestMarker(m, 40, 200, 1000)?.id).toBe("s1");
    expect(findNearestMarker(m, 60, 200, 1000)?.id).toBe("s1");
    expect(findNearestMarker(m, 70, 200, 1000)).toBeNull();
  });

  it("prefers segments over points when both could match", () => {
    const m = [
      makeMarker({ id: "p1", kind: "point", start_frame: 200 }),
      makeMarker({
        id: "s1",
        kind: "segment",
        start_frame: 100,
        end_frame: 300,
        end_seconds: 10,
      }),
    ];
    expect(findNearestMarker(m, 40, 200, 1000)?.id).toBe("s1");
  });

  it("picks the nearest of overlapping points within tolerance", () => {
    const m = [
      makeMarker({ id: "p1", start_frame: 100 }), // x=20
      makeMarker({ id: "p2", start_frame: 110 }), // x=22
    ];
    expect(findNearestMarker(m, 22, 200, 1000)?.id).toBe("p2");
    expect(findNearestMarker(m, 20, 200, 1000)?.id).toBe("p1");
  });
});

// ---------------------------------------------------------------------------
// Component render
// ---------------------------------------------------------------------------

function renderWithProviders(ui: React.ReactNode, initialPath = "/") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("MarkerSummary render", () => {
  it("renders 'No markers' when markers fetch returns empty", async () => {
    // Stub fetch to return empty array.
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(
      <MarkerSummary incidentId="i1" videoId="v1" frameCount={1000} />,
    );

    // Initial loading state, then "No markers".
    expect(await screen.findByText("No markers")).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

// ---------------------------------------------------------------------------
// Click → navigate (integration via location-spy)
// ---------------------------------------------------------------------------

function LocationSpy({ onPath }: { onPath: (path: string) => void }) {
  const loc = useLocation();
  onPath(loc.pathname + loc.search);
  return null;
}

describe("MarkerSummary navigation (smoke)", () => {
  it("renders without crashing inside a router context", () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    let path = "";
    renderWithProviders(
      <Routes>
        <Route
          path="/"
          element={
            <>
              <MarkerSummary incidentId="i1" videoId="v1" frameCount={1000} />
              <LocationSpy onPath={(p) => (path = p)} />
            </>
          }
        />
      </Routes>,
    );

    expect(path).toBe("/");
    vi.unstubAllGlobals();
  });
});
