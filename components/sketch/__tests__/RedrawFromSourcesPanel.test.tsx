// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));

import { RedrawFromSourcesPanel } from "../RedrawFromSourcesPanel";

const outline = {
  source: "osm",
  attribution: "© OpenStreetMap contributors",
  label: "Building outline from OpenStreetMap, 17/12/2026, not surveyed",
  outlineMetres: [
    { x: 0, y: 0 },
    { x: 10, y: 0 },
    { x: 10, y: 8 },
  ],
  footprintAreaM2: 40,
  estimatedFloors: null,
};

function json(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/property-outline") && (!init || init.method !== "POST")) {
      return json({ data: null });
    }
    if (url.endsWith("/property-outline")) return json({ data: outline }, 201);
    if (url.endsWith("/client-plans") && (!init || init.method !== "POST")) {
      return json({
        data: [
          {
            id: "cps-1",
            consentGivenByName: "Jo Homeowner",
            consentGivenAt: "2026-12-17T00:00:00Z",
            usedAt: null,
          },
        ],
      });
    }
    if (url.endsWith("/client-plans")) {
      return json(
        {
          data: {
            imageUrl: "https://signed",
            referenceId: "ref-1",
            contentSha256: "sha",
            floorNumber: 0,
          },
        },
        201,
      );
    }
    return json({}, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("RedrawFromSourcesPanel", () => {
  it("looks up the outline and hands it to the canvas", async () => {
    const onAddOutline = vi.fn();
    render(
      <RedrawFromSourcesPanel
        inspectionId="insp-1"
        floorNumber={0}
        onAddOutline={onAddOutline}
        onUseClientPlan={vi.fn()}
      />,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Start from an outline/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Look up this property" }));
    await waitFor(() => expect(onAddOutline).toHaveBeenCalledWith(outline));
    const post = fetchMock.mock.calls.find(
      (c) => String(c[0]).endsWith("/property-outline") && (c[1] as RequestInit)?.method === "POST",
    );
    expect(JSON.parse((post![1] as RequestInit).body as string)).toEqual({});
  });

  it("won't use a homeowner's plan until staff tick the rights statement", async () => {
    const onUseClientPlan = vi.fn(async () => undefined);
    render(
      <RedrawFromSourcesPanel
        inspectionId="insp-1"
        floorNumber={0}
        onAddOutline={vi.fn()}
        onUseClientPlan={onUseClientPlan}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Start from an outline/ }));
    const redraw = await screen.findByRole("button", { name: "Redraw as rooms" });
    expect(redraw).toBeDisabled();
    expect(screen.getByText(/Shared by Jo Homeowner/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("checkbox"));
    expect(redraw).toBeEnabled();
    fireEvent.click(redraw);

    await waitFor(() => expect(onUseClientPlan).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(
      (c) => String(c[0]).endsWith("/client-plans") && (c[1] as RequestInit)?.method === "POST",
    );
    expect(JSON.parse((post![1] as RequestInit).body as string)).toMatchObject({
      submissionId: "cps-1",
      holdsRights: true,
      compliesWithSourceTerms: true,
    });
    expect(onUseClientPlan).toHaveBeenCalledWith(
      expect.objectContaining({ referenceId: "ref-1", imageUrl: "https://signed" }),
      "sha",
    );
  });
});
