// @vitest-environment jsdom
/**
 * RA-7694: the room observations panel. A failed read is an error, never an
 * empty list; a save posts the structured fields; a refusal is shown.
 */
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RoomObservationsPanel } from "../RoomObservationsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe("RoomObservationsPanel", () => {
  it("says nothing prints yet when the job has none", async () => {
    vi.stubGlobal("fetch", vi.fn(() => json(200, { observations: [] })));
    render(<RoomObservationsPanel inspectionId="i1" />);
    expect(await screen.findByTestId("room-observations-empty")).toBeTruthy();
  });

  it("shows an error with Try again when the read fails, never an empty list", async () => {
    vi.stubGlobal("fetch", vi.fn(() => json(500, { error: "x" })));
    render(<RoomObservationsPanel inspectionId="i1" />);
    expect(await screen.findByText(/could not load the recorded observations/i)).toBeTruthy();
    expect(screen.queryByTestId("room-observations-empty")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("lists recorded observations under their room", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        json(200, {
          observations: [
            {
              roomLabel: "Bedroom 2",
              kind: "ODOUR",
              basis: "OBSERVED",
              odourDescriptor: "musty",
              odourPattern: "INTERMITTENT",
              odourIntensity: 2,
            },
          ],
        }),
      ),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    const list = await screen.findByTestId("room-observations-list");
    expect(list.textContent).toContain("Bedroom 2");
    expect(list.textContent).toContain("musty; intermittent; intensity 2 of 3");
  });

  it("says when observations were left out of the list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        json(200, {
          observations: [{ roomLabel: "Hall", kind: "STAINING", basis: "OBSERVED", surface: "wall" }],
          omitted: 4,
        }),
      ),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    const note = await screen.findByTestId("room-observations-omitted");
    expect(note.textContent).toBe("4 further recorded observations are not shown here.");
  });

  it("posts the structured odour fields and reloads", async () => {
    const calls: Array<{ method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => {
        calls.push({ method: init?.method, body: init?.body as string | undefined });
        return init?.method === "POST"
          ? json(201, { observation: { id: "ro_1" } })
          : json(200, { observations: [] });
      }),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    await screen.findByTestId("room-observations-empty");
    fireEvent.change(screen.getByLabelText("Room"), { target: { value: "Bedroom 2" } });
    fireEvent.change(screen.getByLabelText("Smell (for example musty)"), { target: { value: "musty" } });
    fireEvent.change(screen.getByLabelText("Constant or intermittent"), { target: { value: "INTERMITTENT" } });
    fireEvent.change(screen.getByLabelText("Intensity"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body as string)).toMatchObject({
      kind: "ODOUR",
      roomLabel: "Bedroom 2",
      basis: "OBSERVED",
      odourDescriptor: "musty",
      odourPattern: "INTERMITTENT",
      odourIntensity: 2,
    });
  });

  // RA-8748. In dev the panel mounts twice, so two list reads start before the
  // technician saves. On a slow CI runner one of them answered after the
  // post-save reload and replaced the saved row with its stale empty list.
  // Only the newest read may set what the panel shows.
  it("a stale list read that answers after the save never hides the saved row", async () => {
    const saved = {
      roomLabel: "Bedroom 2",
      kind: "ODOUR",
      basis: "OBSERVED",
      odourDescriptor: "musty",
      odourPattern: "INTERMITTENT",
      odourIntensity: 2,
    };
    let posted = false;
    let releaseStale: (r: Response) => void = () => {};
    const stale = new Promise<Response>((resolve) => {
      releaseStale = resolve;
    });
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted = true;
          return json(201, { observation: { id: "ro_1" } });
        }
        reads += 1;
        // The mount-time read is held until after the save has reloaded.
        if (reads === 1) return stale;
        return json(200, { observations: posted ? [saved] : [] });
      }),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    fireEvent.change(screen.getByLabelText("Room"), { target: { value: "Bedroom 2" } });
    fireEvent.change(screen.getByLabelText("Smell (for example musty)"), { target: { value: "musty" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));
    const list = await screen.findByTestId("room-observations-list");
    expect(list.textContent).toContain("Bedroom 2");

    // The stale read, started before the save, answers last with no rows.
    releaseStale(new Response(JSON.stringify({ observations: [] }), { status: 200 }));
    await stale;
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.queryByTestId("room-observations-empty")).toBeNull();
    expect(screen.getByTestId("room-observations-list").textContent).toContain("Bedroom 2");
  });

  it("under StrictMode's double mount, the first mount's read answering last never hides the saved row", async () => {
    const saved = { roomLabel: "Bedroom 2", kind: "ODOUR", basis: "OBSERVED", odourDescriptor: "musty" };
    let posted = false;
    let releaseFirstMount: (r: Response) => void = () => {};
    const firstMount = new Promise<Response>((resolve) => {
      releaseFirstMount = resolve;
    });
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted = true;
          return json(201, { observation: { id: "ro_1" } });
        }
        reads += 1;
        // Read 1 belongs to the mount StrictMode throws away; it answers last.
        if (reads === 1) return firstMount;
        return json(200, { observations: posted ? [saved] : [] });
      }),
    );
    render(
      <StrictMode>
        <RoomObservationsPanel inspectionId="i1" />
      </StrictMode>,
    );
    await screen.findByTestId("room-observations-empty");
    fireEvent.change(screen.getByLabelText("Room"), { target: { value: "Bedroom 2" } });
    fireEvent.change(screen.getByLabelText("Smell (for example musty)"), { target: { value: "musty" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));
    await screen.findByTestId("room-observations-list");

    releaseFirstMount(new Response(JSON.stringify({ observations: [] }), { status: 200 }));
    await firstMount;
    await new Promise((r) => setTimeout(r, 0));

    expect(reads).toBeGreaterThanOrEqual(3);
    expect(screen.queryByTestId("room-observations-empty")).toBeNull();
    expect(screen.getByTestId("room-observations-list").textContent).toContain("Bedroom 2");
  });

  it("a save still in flight for one job never sets what another job's panel shows", async () => {
    const rowsFor: Record<string, unknown[]> = {
      i1: [{ roomLabel: "Old job room", kind: "STAINING", basis: "OBSERVED", surface: "wall" }],
      i2: [{ roomLabel: "New job room", kind: "STAINING", basis: "OBSERVED", surface: "ceiling" }],
    };
    let releaseOldSave: (r: Response) => void = () => {};
    const oldSave = new Promise<Response>((resolve) => {
      releaseOldSave = resolve;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((u: string, init?: RequestInit) => {
        const job = u.includes("/i1/") ? "i1" : "i2";
        if (init?.method === "POST") return oldSave;
        return json(200, { observations: rowsFor[job] });
      }),
    );
    const { rerender } = render(<RoomObservationsPanel inspectionId="i1" />);
    await screen.findByTestId("room-observations-list");
    fireEvent.change(screen.getByLabelText("What did you record"), { target: { value: "STAINING" } });
    fireEvent.change(screen.getByLabelText("Room"), { target: { value: "Old job room" } });
    fireEvent.change(screen.getByLabelText("Surface or material"), { target: { value: "wall" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));

    // The same panel is now shown for another job before job i1's save answers.
    rerender(<RoomObservationsPanel inspectionId="i2" />);
    await waitFor(() =>
      expect(screen.getByTestId("room-observations-list").textContent).toContain("New job room"),
    );

    releaseOldSave(new Response(JSON.stringify({ observation: { id: "ro_1" } }), { status: 201 }));
    await oldSave;
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    const list = screen.getByTestId("room-observations-list").textContent ?? "";
    expect(list).toContain("New job room");
    expect(list).not.toContain("Old job room");
  });

  it("a stale failed read that answers after the save never shows the load error", async () => {
    let posted = false;
    let releaseStale: (r: Response) => void = () => {};
    const stale = new Promise<Response>((resolve) => {
      releaseStale = resolve;
    });
    let reads = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posted = true;
          return json(201, { observation: { id: "ro_1" } });
        }
        reads += 1;
        if (reads === 1) return stale;
        return json(200, {
          observations: posted
            ? [{ roomLabel: "Hall", kind: "STAINING", basis: "OBSERVED", surface: "wall" }]
            : [],
        });
      }),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    fireEvent.change(screen.getByLabelText("What did you record"), { target: { value: "STAINING" } });
    fireEvent.change(screen.getByLabelText("Room"), { target: { value: "Hall" } });
    fireEvent.change(screen.getByLabelText("Surface or material"), { target: { value: "wall" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));
    await screen.findByTestId("room-observations-list");

    releaseStale(new Response(JSON.stringify({ error: "x" }), { status: 500 }));
    await stale;
    await new Promise((r) => setTimeout(r, 0));

    expect(screen.queryByText(/could not load the recorded observations/i)).toBeNull();
    expect(screen.getByTestId("room-observations-list").textContent).toContain("Hall");
  });

  it("shows the server's refusal and keeps what was typed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_u: string, init?: RequestInit) =>
        init?.method === "POST"
          ? json(422, { error: { message: "Name the room: sketchRoomId or roomLabel" } })
          : json(200, { observations: [] }),
      ),
    );
    render(<RoomObservationsPanel inspectionId="i1" />);
    await screen.findByTestId("room-observations-empty");
    fireEvent.change(screen.getByLabelText("Smell (for example musty)"), { target: { value: "musty" } });
    fireEvent.click(screen.getByRole("button", { name: "Save observation" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/room/i);
    expect((screen.getByLabelText("Smell (for example musty)") as HTMLInputElement).value).toBe("musty");
  });
});
