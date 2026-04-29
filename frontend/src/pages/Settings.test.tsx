import { describe, it, expect, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import Settings from "./Settings";

const SEED = [
  { id: "id-red", slug: "red", label: "Red", color: "#e5484d", sort_order: 0, created_at: "2026-04-28T00:00:00Z" },
  { id: "id-amber", slug: "amber", label: "Amber", color: "#ffb224", sort_order: 1, created_at: "2026-04-28T00:00:00Z" },
];

interface FetchCall {
  url: string;
  method: string;
  body?: unknown;
}

function setupFetch(handler: (call: FetchCall) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const call: FetchCall = {
      url,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    };
    calls.push(call);
    return handler(call);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderSettings() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <Settings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Settings page", () => {
  it("renders the seeded marker categories", async () => {
    setupFetch(() => jsonResponse(SEED));
    renderSettings();

    expect(await screen.findByDisplayValue("Red")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Amber")).toBeInTheDocument();
  });

  it("creates a new category and POSTs to the API", async () => {
    let categories = [...SEED];
    const { calls } = setupFetch((call) => {
      if (call.method === "POST" && call.url === "/api/marker-categories") {
        const body = call.body as { label: string; color: string; sort_order?: number };
        const created = {
          id: "id-suspect",
          slug: "suspect",
          label: body.label,
          color: body.color,
          sort_order: body.sort_order ?? 99,
          created_at: "2026-04-28T00:00:00Z",
        };
        categories = [...categories, created];
        return jsonResponse(created, 201);
      }
      return jsonResponse(categories);
    });

    renderSettings();
    await screen.findByDisplayValue("Red");

    fireEvent.click(screen.getByRole("button", { name: /add category/i }));
    const labelInput = screen.getByPlaceholderText(/Suspect, Vehicle/);
    fireEvent.change(labelInput, { target: { value: "Suspect" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/ }));

    await waitFor(() => {
      const post = calls.find((c) => c.method === "POST");
      expect(post).toBeDefined();
      expect((post!.body as { label: string }).label).toBe("Suspect");
    });

    await waitFor(() => {
      expect(screen.getByDisplayValue("Suspect")).toBeInTheDocument();
    });
  });

  it("blocks deletion when the API returns 409 and shows the marker count", async () => {
    setupFetch((call) => {
      if (call.method === "DELETE") {
        return jsonResponse(
          { detail: { message: "in use", marker_count: 4, slug: "amber" } },
          409,
        );
      }
      return jsonResponse(SEED);
    });

    renderSettings();
    await screen.findByDisplayValue("Amber");

    const amberRow = screen.getByDisplayValue("Amber").closest("li")!;
    fireEvent.click(within(amberRow).getByTitle("Delete"));

    const confirmButton = await screen.findByRole("button", { name: /^Delete$/ });
    fireEvent.click(confirmButton);

    await waitFor(() => {
      expect(screen.getByText(/4 markers use this category/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /^Delete$/ })).not.toBeInTheDocument();
  });

  it("PATCHes when a label is committed via blur", async () => {
    const { calls } = setupFetch((call) => {
      if (call.method === "PATCH") {
        const body = call.body as { label?: string };
        return jsonResponse({ ...SEED[0], label: body.label ?? SEED[0].label });
      }
      return jsonResponse(SEED);
    });

    renderSettings();
    const redInput = await screen.findByDisplayValue("Red");

    act(() => {
      fireEvent.change(redInput, { target: { value: "Crimson" } });
      fireEvent.blur(redInput);
    });

    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch).toBeDefined();
      expect(patch!.url).toBe("/api/marker-categories/id-red");
      expect((patch!.body as { label: string }).label).toBe("Crimson");
    });
  });
});
