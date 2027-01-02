// @vitest-environment jsdom
/** Two people can share a mailbox, so a person says whether they are one. */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));

import { DASHBOARD_LIST_PAGE_SIZE } from "../ListPagination";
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
        items: [{ id: "c1", externalId: "x-1", source: "xero", connection: "first", name: "Bob Mock", canImport: true }],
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
          errors: [{ id: "x-1", error: "Same email", match: { clientId: "ann", name: "Ann Mock", incoming: "Rob Mock", proof: "ann-and-bob" } }],
        },
        { status: 422 },
      ),
    () => Response.json({ success: true, imported: 1, failed: 0, errors: [] }),
  ];
  await press();
  // The names the server compared, which are newer than the list's.
  expect(await screen.findByRole("alert")).toHaveTextContent("Rob Mock has the same email as Ann Mock");
  fireEvent.click(await screen.findByRole("button", { name: "Same customer, link to Ann Mock" }));
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Client imported"));
  expect(sent).toEqual([
    { clientIds: ["x-1"], rows: { "x-1": "c1" }, connection: "first" },
    { clientIds: ["x-1"], rows: { "x-1": "c1" }, connection: "first", sameAs: { "x-1": "ann-and-bob" } },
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
        errors: [{ id: "x-1", error: "Same email", match: { clientId: "ann", name: "Ann Mock", incoming: "Rob Mock", proof: "ann-and-bob" } }],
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

it("does not carry the question onto the next page", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Response.json(
          {
            success: false,
            imported: 0,
            failed: 1,
            errors: [{ id: "x-1", error: "Same email", match: { clientId: "ann", name: "Ann Mock", incoming: "Rob Mock", proof: "p" } }],
          },
          { status: 422 },
        );
      }
      const page = Number(new URL(url, "http://localhost").searchParams.get("page"));
      return Response.json({
        connected: true,
        items: [{ id: `c${page}`, externalId: `x-${page}`, source: "xero", name: `Mock ${page}`, canImport: true }],
        pagination: { page, pageSize: 20, total: 25, totalPages: 2 },
      });
    }),
  );
  await press();
  expect(await screen.findByRole("alert")).toHaveTextContent("Ann Mock");
  fireEvent.click(screen.getByLabelText("Next page"));
  await screen.findAllByText("Mock 2");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("loads the search on show again after an import, not the one it began in", async () => {
  let answer!: (reply: Response) => void;
  answers = [() => new Promise<Response>((resolve) => (answer = resolve))];
  const { rerender } = render(<SyncedClientsPanel source="xero" searchTerm="old" />);
  fireEvent.click((await screen.findAllByRole("button", { name: /^Import/ }))[0]);
  await waitFor(() => expect(answer).toBeTypeOf("function"));
  rerender(<SyncedClientsPanel source="xero" searchTerm="new" />);
  await waitFor(() =>
    expect(String(vi.mocked(fetch).mock.lastCall?.[0])).toContain("search=new"),
  );
  const before = vi.mocked(fetch).mock.calls.length;
  answer(Response.json({ success: true, imported: 1, failed: 0, errors: [] }));
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBe(before + 1));
  expect(String(vi.mocked(fetch).mock.lastCall?.[0])).toContain("search=new");
});

const fetchMock = vi.fn();

function pagePayload(overrides: {
  page?: number;
  total?: number;
  items?: Array<{ id: string; name: string }>;
}) {
  const page = overrides.page ?? 1;
  const total = overrides.total ?? 25;
  const pageSize = DASHBOARD_LIST_PAGE_SIZE;
  const items = (overrides.items ?? [{ id: "c1", name: "Client One" }]).map(
    (row) => ({
      id: row.id,
      externalId: row.id,
      source: "xero" as const,
      name: row.name,
      email: null,
      phone: null,
      address: null,
      importedNativeId: null,
      jobCount: null,
      lastSyncedAt: null,
      canImport: false,
    }),
  );
  return {
    source: "xero",
    connected: true,
    items,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize) || 0,
    },
  };
}

function mockPagedFetch() {
  fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const page = Number(new URL(url, "http://localhost").searchParams.get("page") || "1");
    const source =
      new URL(url, "http://localhost").searchParams.get("source") || "xero";
    return {
      ok: true,
      json: async () =>
        pagePayload({
          page,
          total: 25,
          items: [
            {
              id: `${source}-p${page}`,
              name: `${source} page ${page} client`,
            },
          ],
        }),
    };
  });
}

describe("SyncedClientsPanel pagination", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  it("requests pageSize and shows pager when total exceeds page size", async () => {
    mockPagedFetch();

    render(<SyncedClientsPanel source="xero" searchTerm="" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    const url = String(fetchMock.mock.calls[0]?.[0]);
    expect(url).toContain("page=1");
    expect(url).toContain(`pageSize=${DASHBOARD_LIST_PAGE_SIZE}`);

    expect(await screen.findByLabelText("Pagination")).toBeInTheDocument();
    expect(screen.getByText(/Showing 1–20 of 25 clients/)).toBeInTheDocument();
  });

  it("fetches the next page when Next is clicked", async () => {
    mockPagedFetch();

    render(<SyncedClientsPanel source="xero" searchTerm="" />);
    expect(
      (await screen.findAllByText(/xero page 1 client/i)).length,
    ).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText("Next page"));

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes("page=2"))).toBe(true);
    });
    expect(
      (await screen.findAllByText(/xero page 2 client/i)).length,
    ).toBeGreaterThan(0);
  });

  it("resets to page 1 when source changes", async () => {
    mockPagedFetch();

    const { rerender } = render(
      <SyncedClientsPanel source="xero" searchTerm="" />,
    );
    await screen.findByLabelText("Pagination");
    fireEvent.click(screen.getByLabelText("Next page"));

    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some((c) => String(c[0]).includes("page=2")),
      ).toBe(true);
    });

    fetchMock.mockClear();
    mockPagedFetch();

    rerender(<SyncedClientsPanel source="ascora" searchTerm="" />);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
      const urls = fetchMock.mock.calls.map((c) => String(c[0]));
      expect(urls.every((u) => u.includes("source=ascora"))).toBe(true);
      expect(urls.every((u) => u.includes("page=1"))).toBe(true);
    });

    expect(
      (await screen.findAllByText(/ascora page 1 client/i)).length,
    ).toBeGreaterThan(0);
  });
});
