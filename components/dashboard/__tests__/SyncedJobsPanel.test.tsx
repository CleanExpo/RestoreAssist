// @vitest-environment jsdom
/** The other system does not say what kind of loss a job is, so the person does. */
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));

import { SyncedJobsPanel } from "../SyncedJobsPanel";

afterEach(() => vi.unstubAllGlobals());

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
            { id: "j1", externalId: "x-1", source: "xero", title: "Burst pipe", canImport: true },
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
  await waitFor(() => expect(sent).toEqual([{ jobIds: ["x-1"], jobType: "WATER" }]));
});
