// @vitest-environment jsdom
/** The other system does not say what kind of loss a job is, so the person does. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));

import { SyncedJobsPanel } from "../SyncedJobsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("asks for the type of loss, then sends it with the job", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") sent.push(JSON.parse(String(init.body)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          connected: true,
          items: [
            { id: "j1", externalId: "x-1", source: "xero", connection: "first", title: "Burst pipe", canImport: true },
          ],
          pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
        }),
      };
    }),
  );
  render(<SyncedJobsPanel source="xero" searchTerm="" />);
  fireEvent.click(await screen.findByRole("button", { name: "Import Burst pipe" }));
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/type of loss/));
  expect(sent).toEqual([]);

  fireEvent.change(screen.getByLabelText(/type of loss/i), { target: { value: "WATER" } });
  fireEvent.click(screen.getByRole("button", { name: "Import Burst pipe" }));
  await waitFor(() => expect(sent).toEqual([{ jobIds: ["x-1"], rows: { "x-1": "j1" }, connection: "first", jobType: "WATER" }]));
});

it("does not call an import failed when its answer was lost, and loads the list again", async () => {
  let imported = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        imported = true;
        throw new TypeError("network");
      }
      return Response.json({
        connected: true,
        items: [
          { id: "j1", externalId: "x-1", source: "xero", title: "Burst pipe", canImport: !imported, importedNativeId: imported ? "r1" : null },
        ],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      });
    }),
  );
  render(<SyncedJobsPanel source="xero" searchTerm="" />);
  fireEvent.change(await screen.findByLabelText(/type of loss/i), { target: { value: "WATER" } });
  fireEvent.click(screen.getByRole("button", { name: "Import Burst pipe" }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenLastCalledWith(expect.stringMatching(/may be in already/)),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Import Burst pipe" })).not.toBeInTheDocument(),
  );
});

it("says the job is in only when the answer says so", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json({})
        : Response.json({
            connected: true,
            items: [
              { id: "j1", externalId: "x-1", source: "xero", title: "Burst pipe", canImport: true },
            ],
            pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
          }),
    ),
  );
  toast.success.mockClear();
  toast.error.mockClear();
  render(<SyncedJobsPanel source="xero" searchTerm="" />);
  fireEvent.change(await screen.findByLabelText(/type of loss/i), { target: { value: "WATER" } });
  fireEvent.click(screen.getByRole("button", { name: "Import Burst pipe" }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/may be in already/)),
  );
  expect(toast.success).not.toHaveBeenCalled();
});

it("asks for the type of loss again on another page or search, and holds it while importing", async () => {
  let answer!: (reply: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Promise<Response>((resolve) => (answer = resolve));
      const page = Number(new URL(url, "http://localhost").searchParams.get("page"));
      return Response.json({
        connected: true,
        items: [
          { id: `j${page}`, externalId: `x-${page}`, source: "xero", title: `Job ${page}`, canImport: true },
        ],
        pagination: { page, pageSize: 20, total: 25, totalPages: 2 },
      });
    }),
  );
  const loss = () => screen.findByLabelText(/type of loss/i);
  const { rerender } = render(<SyncedJobsPanel source="xero" searchTerm="" />);
  fireEvent.change(await loss(), { target: { value: "WATER" } });
  // Another search alone, still on the first page.
  rerender(<SyncedJobsPanel source="xero" searchTerm="pipe" />);
  await waitFor(async () => expect(await loss()).toHaveValue(""));
  fireEvent.change(await loss(), { target: { value: "WATER" } });
  fireEvent.click(screen.getByLabelText("Next page"));
  await screen.findByRole("button", { name: "Import Job 2" });
  expect(await loss()).toHaveValue("");
  fireEvent.change(await loss(), { target: { value: "FIRE" } });
  rerender(<SyncedJobsPanel source="xero" searchTerm="burst" />);
  await screen.findByRole("button", { name: "Import Job 1" });
  expect(await loss()).toHaveValue("");

  fireEvent.change(await loss(), { target: { value: "WATER" } });
  fireEvent.click(screen.getByRole("button", { name: "Import Job 1" }));
  await waitFor(async () => expect(await loss()).toBeDisabled());
  await waitFor(() => expect(answer).toBeTypeOf("function"));
  answer(Response.json({ success: true, imported: 1, failed: 0, errors: [] }));
  await waitFor(async () => expect(await loss()).toBeEnabled());
});

it("holds the choice until every import it was used for is answered", async () => {
  const answers: Array<(reply: Response) => void> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? new Promise<Response>((resolve) => answers.push(resolve))
        : Response.json({
            connected: true,
            items: ["One", "Two"].map((title) => ({ id: title, externalId: title, source: "xero", title, canImport: true })),
            pagination: { page: 1, pageSize: 10, total: 2, totalPages: 1 },
          }),
    ),
  );
  render(<SyncedJobsPanel source="xero" searchTerm="" />);
  const loss = await screen.findByLabelText(/type of loss/i);
  fireEvent.change(loss, { target: { value: "WATER" } });
  fireEvent.click(screen.getByRole("button", { name: "Import One" }));
  fireEvent.click(screen.getByRole("button", { name: "Import Two" }));
  await waitFor(() => expect(answers).toHaveLength(2));
  const refused = (id: string) =>
    Response.json({ success: false, imported: 0, failed: 1, errors: [{ id, error: "No" }] }, { status: 422 });
  answers[0](refused("One"));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("No"));
  expect(screen.getByLabelText(/type of loss/i)).toBeDisabled();
  expect(screen.getByRole("button", { name: "Import Two" })).toBeDisabled();
  answers[1](refused("Two"));
  await waitFor(() => expect(screen.getByLabelText(/type of loss/i)).toBeEnabled());
});
