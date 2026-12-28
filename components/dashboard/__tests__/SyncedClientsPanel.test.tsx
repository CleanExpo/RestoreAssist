// @vitest-environment jsdom
/** Two people can share a mailbox, so a person says whether they are one. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));

import { SyncedClientsPanel } from "../SyncedClientsPanel";

const sent: unknown[] = [];
let answers: Array<() => Response | Promise<Response>> = [];
beforeEach(() => {
  sent.length = 0;
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)));
        return answers.shift()!();
      }
      return Response.json({
        connected: true,
        items: [{ id: "c1", externalId: "x-1", source: "xero", name: "Bob Mock", canImport: true }],
        pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const press = async () => {
  render(<SyncedClientsPanel source="xero" searchTerm="" />);
  fireEvent.click((await screen.findAllByRole("button", { name: /^Import/ }))[0]);
};

it("asks whether two customers with one email are the same, then links them", async () => {
  answers = [
    () =>
      Response.json(
        {
          success: false,
          imported: 0,
          failed: 1,
          errors: [{ id: "x-1", error: "Same email", match: { clientId: "ann", name: "Ann Mock" } }],
        },
        { status: 422 },
      ),
    () => Response.json({ success: true, imported: 1, failed: 0, errors: [] }),
  ];
  await press();
  fireEvent.click(await screen.findByRole("button", { name: "Same customer, link to Ann Mock" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Client imported"));
  expect(sent).toEqual([
    { clientIds: ["x-1"] },
    { clientIds: ["x-1"], sameAs: { "x-1": "ann" } },
  ]);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("says the client is in only when the answer says so", async () => {
  answers = [() => Response.json({})];
  await press();
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/may be in already/)),
  );
  expect(toast.success).not.toHaveBeenCalled();
});

it("does not carry the question onto another list", async () => {
  let answer!: (reply: Response) => void;
  answers = [() => new Promise<Response>((resolve) => (answer = resolve))];
  const { rerender } = render(<SyncedClientsPanel source="xero" searchTerm="" />);
  fireEvent.click((await screen.findAllByRole("button", { name: /^Import/ }))[0]);
  await waitFor(() => expect(answer).toBeTypeOf("function"));
  rerender(<SyncedClientsPanel source="ascora" searchTerm="" />);
  answer(
    Response.json(
      {
        success: false,
        imported: 0,
        failed: 1,
        errors: [{ id: "x-1", error: "Same email", match: { clientId: "ann", name: "Ann Mock" } }],
      },
      { status: 422 },
    ),
  );
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Same email"));
  await screen.findAllByText("Bob Mock");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  rerender(<SyncedClientsPanel source="xero" searchTerm="" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Ann Mock");
});
