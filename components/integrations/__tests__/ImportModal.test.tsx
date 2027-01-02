// @vitest-environment jsdom
/**
 * RA-7663 — the import modal must report what the server says arrived, not
 * what the user ticked. Before the fix it showed "Successfully imported 0
 * clients and 1 jobs" whenever the request did not error, even when the
 * response said imported: 0.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { useState } from "react";
import toast from "react-hot-toast";
import ImportModal from "../ImportModal";

type JsonBody = Record<string, unknown>;

/** As the server answers: a list always says how many there are. */
function withTotal(body: JsonBody): JsonBody {
  const rows = body.clients ?? body.jobs;
  if (!Array.isArray(rows)) return body;
  return { ...body, pagination: { total: rows.length, ...(body.pagination as object) } };
}

function jsonResponse(body: JsonBody, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => withTotal(body),
  } as Response;
}

/** Drive the modal to "one ServiceM8 job ticked", with `importReply` as the POST answer. */
function mockFetch(importReply: Response) {
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url).split("?")[0];
    if (u === "/api/integrations") {
      return jsonResponse({
        integrations: [
          { id: "servicem8_synthetic", provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", hasOAuthCredentials: true },
        ],
      });
    }
    if (u.endsWith("/clients")) return jsonResponse({ clients: [] });
    if (u.endsWith("/jobs") && init?.method === "POST") return importReply;
    if (u.endsWith("/jobs")) {
      return jsonResponse({
        jobs: [
          {
            id: "ej_1",
            externalId: "sm8-job-1",
            title: "Synthetic burst pipe job",
          },
        ],
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as unknown as typeof fetch;
}

async function tickTheJobAndImport() {
  render(<ImportModal isOpen onClose={() => {}} />);
  fireEvent.click(await screen.findByText("ServiceM8"));
  fireEvent.click(await screen.findByText(/^Jobs \(/));
  fireEvent.click(await screen.findByText("Synthetic burst pipe job"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "WATER" } });
  fireEvent.click(screen.getByText("Import Selected"));
}

function allToastText(): string {
  const calls = [
    ...vi.mocked(toast.success).mock.calls,
    ...vi.mocked(toast.error).mock.calls,
  ];
  return calls.map((c) => String(c[0])).join("\n");
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("ImportModal reports what was actually imported (RA-7663)", () => {
  it("main's response shape (success: true, imported: 0, errors) is not shown as a success", async () => {
    mockFetch(
      jsonResponse({
        success: true,
        imported: 0,
        errors: [{ id: "sm8-job-1", error: "Import failed" }],
      }),
    );
    await tickTheJobAndImport();

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(allToastText()).not.toMatch(/Successfully imported/);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/No clear answer came back for 1/);
  });

  it("the fixed shape (422, success: false, failed: 1) shows the failure count", async () => {
    mockFetch(
      jsonResponse(
        {
          success: false,
          imported: 0,
          failed: 1,
          errors: [{ id: "sm8-job-1", error: "Import failed" }],
        },
        422,
      ),
    );
    await tickTheJobAndImport();

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
    expect(allToastText()).not.toMatch(/Successfully imported/);
    expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(
      /1 could not be imported/,
    );
  });

  it("a real import reports the server's count", async () => {
    mockFetch(
      jsonResponse({ success: true, imported: 1, failed: 0, errors: [] }),
    );
    await tickTheJobAndImport();

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(vi.mocked(toast.success).mock.calls[0][0]).toBe(
      "Successfully imported 0 clients and 1 jobs",
    );
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("ImportModal imports in an order that links", () => {
  it("sends the clients, waits, then sends their jobs, and says why one failed", async () => {
    const order: string[] = [];
    const linked: unknown[] = [];
    let clientsDone!: () => void;
    const waiting = new Promise<void>((resolve) => (clientsDone = resolve));
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const u = String(url).split("?")[0];
      if (u === "/api/integrations") {
        return jsonResponse({
          integrations: [
            { id: "s", provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", hasOAuthCredentials: true },
          ],
        });
      }
      const kind = u.endsWith("/clients") ? "clients" : "jobs";
      if (init?.method !== "POST") {
        return jsonResponse(
          kind === "clients"
            ? { clients: [{ id: "c", externalId: "c-1", name: "Mock Strata" }] }
            : { jobs: [{ id: "j", externalId: "j-1", title: "Burst pipe" }] },
        );
      }
      order.push(kind);
      if (kind === "clients") {
        await waiting;
        const { sameAs } = JSON.parse(String(init.body));
        if (sameAs) {
          linked.push(sameAs);
          return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
        }
        return jsonResponse({
          success: false,
          imported: 0,
          failed: 1,
          errors: [
            {
              id: "c-1",
              error: "Uses the same email as Jane",
              match: { clientId: "jane", name: "Jane", incoming: "Mock Strata", proof: "jane-and-strata" },
            },
          ],
        }, 422);
      }
      return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
    }) as unknown as typeof fetch;

    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText("Mock Strata"));
    fireEvent.click(screen.getByText(/^Jobs \(/));
    fireEvent.click(await screen.findByText("Burst pipe"));
    fireEvent.click(screen.getByText("Import Selected"));
    // Nothing goes until the type of loss is chosen.
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/type of loss/));
    expect(order).toEqual([]);
    vi.mocked(toast.error).mockClear();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "BIOHAZARD" } });
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(order).toEqual(["clients"]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["clients"]);
    clientsDone();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(order).toEqual(["clients", "jobs"]);
    expect(await screen.findByText("Mock Strata: Uses the same email as Jane")).toBeInTheDocument();

    // Only a person can say the two are one, and this is where they say it.
    fireEvent.click(screen.getByRole("button", { name: "Same customer, link to Jane" }));
    await waitFor(() => expect(linked).toEqual([{ "c-1": "jane-and-strata" }]));
    expect(order).toEqual(["clients", "jobs", "clients"]);
  });

  it.each([
    ["a reply that was cut off", () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("cut"); } })],
    ["counts that do not add up", () => jsonResponse({ success: true, imported: 0, failed: 0, errors: [] })],
    ["a count below nothing", () => jsonResponse({ success: true, imported: 2, failed: -1, errors: [] })],
    ["a success that says it failed", () => jsonResponse({ success: false, imported: 1, failed: 0, errors: [] })],
    ["a count in a refusal", () => jsonResponse({ success: true, imported: 1, failed: 0, errors: [] }, 422)],
    ["a failure it does not explain", () => jsonResponse({ success: false, imported: 0, failed: 1, errors: [] }, 422)],
    ["a failure of something not sent", () => jsonResponse({ success: false, imported: 0, failed: 1, errors: [{ id: "other", error: "No" }] }, 422)],
    ["a server error", () => jsonResponse({}, 502)],
    ["no reply", () => { throw new TypeError("network"); }],
  ])("says the outcome is not known after %s, and loads the list again", async (_, reply) => {
    mockFetch(null as never);
    const served = global.fetch;
    let lists = 0;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return reply() as unknown as Response;
      if (String(url).includes("/jobs")) lists++;
      return served(url, init);
    }) as unknown as typeof fetch;
    await tickTheJobAndImport();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(allToastText()).toMatch(/No clear answer came back for 1/);
    expect(allToastText()).not.toMatch(/could not be imported|Nothing was imported/);
    await waitFor(() => expect(lists).toBe(2));
  });

  it("leaves a reopened window alone when an older import is answered", async () => {
    let answer!: (reply: Response) => void;
    mockFetch(null as never);
    const served = global.fetch;
    let lists = 0;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return new Promise<Response>((resolve) => (answer = resolve));
      if (String(url).includes("/jobs")) lists++;
      return served(url, init);
    }) as unknown as typeof fetch;
    const onClose = vi.fn();
    const { rerender } = render(<ImportModal isOpen onClose={onClose} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText(/^Jobs \(/));
    fireEvent.click(await screen.findByText("Synthetic burst pipe job"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "WATER" } });
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    rerender(<ImportModal isOpen={false} onClose={onClose} />);
    rerender(<ImportModal isOpen onClose={onClose} />);
    await screen.findByText("ServiceM8");
    answer(jsonResponse({ success: false, imported: 0, failed: 1, errors: [{ id: "sm8-job-1", error: "No" }] }, 422) as never);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(lists).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows how many there are and loads the rest", async () => {
    const all = Array.from({ length: 101 }, (_, i) => ({
      id: `c${i}`, externalId: `c-${i}`, name: `Customer ${i}`,
    }));
    const posted: number[] = [];
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/integrations") {
        return jsonResponse({ integrations: [
          { id: "s", provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", hasOAuthCredentials: true },
        ] });
      }
      if (init?.method === "POST") {
        const count = JSON.parse(String(init.body)).clientIds.length;
        posted.push(count);
        return jsonResponse({ success: true, imported: count, failed: 0, errors: [] });
      }
      if (url.pathname.endsWith("/jobs")) return jsonResponse({ jobs: [] });
      expect(url.searchParams.get("unimported")).toBe("1");
      const from = Number(url.searchParams.get("after") ?? 0);
      return jsonResponse({
        clients: all.slice(from, from + 100),
        pagination: { total: 101, hasMore: from === 0, next: from === 0 ? "100" : null },
      });
    }) as unknown as typeof fetch;
    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    expect(await screen.findByText("Showing 100 of 101")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Customer 100")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Select All"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(posted).toEqual([100, 1]));
  });

  it("lets a reopened window load more while the last one's page is still out", async () => {
    const waiting: Array<(reply: Response) => void> = [];
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/integrations") {
        return jsonResponse({ integrations: [
          { id: "s", provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", hasOAuthCredentials: true },
        ] });
      }
      if (url.pathname.endsWith("/jobs")) return jsonResponse({ jobs: [] });
      if (url.searchParams.get("after")) {
        return new Promise<Response>((resolve) => waiting.push(resolve));
      }
      return jsonResponse({
        clients: [{ id: "c0", externalId: "c-0", name: "Customer 0" }],
        pagination: { total: 2, next: "1" },
      });
    }) as unknown as typeof fetch;
    const last = () => jsonResponse({
      clients: [{ id: "c1", externalId: "c-1", name: "Customer 1" }],
      pagination: { total: 2, next: null },
    }) as never;
    const { rerender } = render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    await waitFor(() => expect(waiting).toHaveLength(1));
    rerender(<ImportModal isOpen={false} onClose={() => {}} />);
    rerender(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    const more = await screen.findByRole("button", { name: "Show more" });
    expect(more).toBeEnabled();
    fireEvent.click(more);
    await waitFor(() => expect(waiting).toHaveLength(2));
    // The old answer does not free the button the new request is holding.
    waiting[0](last());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Customer 1")).toBeNull();
    expect(screen.getByRole("button", { name: /Loading/ })).toBeDisabled();
    waiting[1](last());
    expect(await screen.findByText("Customer 1")).toBeInTheDocument();
  });
});

describe("ImportModal keeps what it still has to say", () => {
  const same = (id: string, name: string) => ({
    id,
    error: "Same email",
    match: { clientId: name, name, incoming: `Now ${id}`, proof: `proof-${id}` },
  });
  /** Clients `c-0`, `c-1`, `c-2`, with `post` answering each import. */
  function threeClients(
    post: (body: { clientIds: string[]; sameAs?: object }) => Response | Promise<Response>,
    list: (after: string | null) => JsonBody = () => ({}),
  ) {
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/integrations") {
        return jsonResponse({ integrations: [
          { id: "s", provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", hasOAuthCredentials: true },
        ] });
      }
      if (init?.method === "POST") return post(JSON.parse(String(init.body)));
      if (url.pathname.endsWith("/jobs")) {
        return jsonResponse({ jobs: [{ id: "j", externalId: "j-1", title: "Burst pipe" }] });
      }
      return jsonResponse({
        clients: [2, 0, 1].map((n) => ({ id: `c${n}`, externalId: `c-${n}`, name: `Customer ${n}` })),
        ...list(url.searchParams.get("after")),
      });
    }) as unknown as typeof fetch;
  }
  const openClients = async () => {
    const onClose = vi.fn();
    render(<ImportModal isOpen onClose={onClose} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    await screen.findByText("Customer 0");
    return onClose;
  };

  it("leaves the other questions to be answered once one is", async () => {
    threeClients(({ clientIds, sameAs }) =>
      sameAs
        ? jsonResponse({ success: true, imported: 1, failed: 0, errors: [] })
        : jsonResponse(
            { success: false, imported: 0, failed: clientIds.length, errors: clientIds.map((id) => same(id, `Kept ${id}`)) },
            422,
          ),
    );
    const onClose = await openClients();
    fireEvent.click(screen.getByText("Select All"));
    fireEvent.click(screen.getByText("Import Selected"));
    fireEvent.click(await screen.findByRole("button", { name: "Same customer, link to Kept c-0" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Same customer, link to Kept c-0" })).toBeNull(),
    );
    expect(await screen.findByRole("button", { name: "Same customer, link to Kept c-1" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Same customer, link to Kept c-2" })).toBeEnabled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still says which were never answered for after another one is in", async () => {
    let lost = true;
    threeClients(() => {
      if (!lost) return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
      lost = false;
      throw new TypeError("network");
    });
    await openClients();
    fireEvent.click(screen.getByText("Customer 1"));
    fireEvent.click(screen.getByText("Import Selected"));
    const note = "No clear answer yet. It may be in already.";
    expect(await screen.findByText(note)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Cancel")).toBeEnabled());
    fireEvent.click(await screen.findByText("Customer 2"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalled());
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it("holds what was chosen while it is being imported", async () => {
    let answer!: (reply: Response) => void;
    threeClients(() => new Promise<Response>((resolve) => (answer = resolve)));
    await openClients();
    fireEvent.click(screen.getByText("Customer 1"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(screen.getByText("Select All")).toBeDisabled();
    fireEvent.click(screen.getByText("Customer 2"));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByText(/^Jobs \(/));
    expect(await screen.findByRole("combobox")).toBeDisabled();
    answer(jsonResponse({ success: true, imported: 1, failed: 0, errors: [] }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("lists by name, and says it ticks only the ones shown", async () => {
    threeClients(
      () => jsonResponse({}),
      () => ({ pagination: { total: 9, next: "x" } }),
    );
    await openClients();
    expect(screen.getAllByText(/^Customer \d$/).map((name) => name.textContent)).toEqual([
      "Customer 0", "Customer 1", "Customer 2",
    ]);
    fireEvent.click(screen.getByText("Select the 3 shown"));
    expect(screen.getByText("Deselect the 3 shown")).toBeInTheDocument();
  });

  it("starts the list again when it changed before the next page", async () => {
    let total = 4;
    let starts = 0;
    threeClients(
      () => jsonResponse({}),
      (after) => {
        if (after) {
          return { clients: [], pagination: { total, version: `v${total}`, next: null } };
        }
        starts++;
        return starts === 1
          ? { pagination: { total, version: `v${total}`, next: "x" } }
          : {
              clients: [{ id: "c1", externalId: "c-1", name: "Customer 1" }],
              pagination: { total, version: `v${total}`, next: null },
            };
      },
    );
    await openClients();
    fireEvent.click(screen.getByText("Select the 3 shown"));
    // Imported in another window meanwhile.
    total = 1;
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(screen.queryByText("Customer 0")).toBeNull());
    expect(screen.getByText("Customer 1")).toBeInTheDocument();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
  });

  it("starts again when one left the list and another joined it", async () => {
    let starts = 0;
    threeClients(
      () => jsonResponse({}),
      (after) => {
        if (after) return { clients: [], pagination: { total: 4, version: "after", next: null } };
        starts++;
        return { pagination: { total: 4, version: starts === 1 ? "before" : "after", next: starts === 1 ? "x" : null } };
      },
    );
    await openClients();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(starts).toBe(2));
  });

  const total = (n: number, more: object) => ({ pagination: { total: n, version: "v", ...more } });
  const page = (n: number) => [{ id: `c${n}`, externalId: `c-${n}`, name: `Customer ${n}` }];

  it("ticks nothing from the connection before, and asks for the type of loss again", async () => {
    let connection = "first";
    const posted = vi.fn();
    threeClients(
      (body) => {
        posted(body);
        return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
      },
      (after) => ({
        connection,
        ...(connection === "second"
          ? {
              clients: [{ id: "other-row", externalId: "c-0", name: "Another business" }],
              // Nothing but the connection says these are other lists.
              pagination: { total: 1, version: "v", next: null },
            }
          : total(9, { next: after ? null : "x" })),
      }),
    );
    const fetched = global.fetch;
    global.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetched(input, init);
      if (!String(input).includes("/jobs")) return res;
      return jsonResponse({ ...(await res.json()), connection });
    }) as unknown as typeof fetch;
    await openClients();
    fireEvent.click(screen.getByText("Customer 0"));
    fireEvent.click(screen.getByText(/^Jobs \(/));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "WATER" } });
    fireEvent.click(screen.getByText(/^Clients \(/));
    connection = "second";
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Another business");
    expect(screen.getByText("0 selected")).toBeInTheDocument();
    fireEvent.click(screen.getByText(/^Jobs \(/));
    expect(screen.getByRole("combobox")).toHaveValue("");
    fireEvent.click(screen.getByText(/^Clients \(/));
    fireEvent.click(screen.getByText("Another business"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(posted).toHaveBeenCalled());
    expect(posted.mock.calls[0][0]).toMatchObject({
      connection: "second",
      clientIds: ["c-0"],
      rows: { "c-0": "other-row" },
    });
  });

  it.each([
    ["says there is more, not where", { pagination: { total: 9, hasMore: true, next: null } }],
    ["has a row without its number", { clients: [{ id: "c0", name: "Customer 0" }] }],
  ])("does not show a list that %s as all of it", async (_, answer) => {
    threeClients(() => jsonResponse({}), () => answer);
    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    expect(await screen.findByText(/Import data is unavailable/)).toBeInTheDocument();
  });

  it("does not go round in a list that goes on from where it was", async () => {
    threeClients(() => jsonResponse({}), (after) => ({
      ...(after ? { clients: page(3) } : {}),
      ...total(9, { next: "x" }),
    }));
    await openClients();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/could not be loaded/)));
    expect(screen.queryByText("Customer 3")).toBeNull();
  });

  it.each([
    ["gives a number that is on another row already", { ...page(0)[0], id: "another" }, 4],
    ["ends before the most it said there were", page(3)[0], 9],
  ])("adds no page that %s", async (_, row, first) => {
    threeClients(() => jsonResponse({}), (after) =>
      after ? { clients: [row], ...total(4, { next: null }) } : total(first, { next: "x" }));
    await openClients();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/could not be loaded/)));
    expect(screen.queryByText("Customer 3")).toBeNull();
    expect(screen.getAllByText("Customer 0")).toHaveLength(1);
  });

  it("starts again once it can, when the changed list could not be loaded", async () => {
    let starts = 0;
    threeClients(() => jsonResponse({}), (after) => {
      if (after) return { clients: page(4), ...total(4, { version: "after", next: null }) };
      starts++;
      if (starts === 2) return { clients: null as never };
      return starts === 1
        ? total(4, { version: "before", next: "x" })
        : { clients: page(5), ...total(1, { version: "after", next: null }) };
    });
    await openClients();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Customer 5")).toBeInTheDocument();
    expect(screen.queryByText("Customer 0")).toBeNull();
  });

  it("answers a question about one on a later page with the row it was asked about", async () => {
    const posted: Array<{ rows: object; sameAs?: object }> = [];
    threeClients(
      (body) => {
        posted.push(body as never);
        return body.sameAs
          ? jsonResponse({ success: true, imported: 1, failed: 0, errors: [] })
          : jsonResponse({ success: false, imported: 0, failed: 1, errors: [same("c-3", "Kept")] }, 422);
      },
      (after) => (after ? { clients: page(3), ...total(4, { next: null }) } : total(4, { next: "x" })),
    );
    await openClients();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    fireEvent.click(await screen.findByText("Customer 3"));
    fireEvent.click(screen.getByText("Import Selected"));
    fireEvent.click(await screen.findByRole("button", { name: /Same customer/ }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toMatchObject({ rows: { "c-3": "c3" }, sameAs: { "c-3": "proof-c-3" } });
  });

  it.each([
    ["ends before all of it was shown", { pagination: { total: 9, hasMore: false, next: null } }],
    ["counts fewer than none", { pagination: { total: -1, next: null } }],
    ["counts in parts", { pagination: { total: 1.5, next: null } }],
    ["has one row twice", { clients: [...page(1), ...page(1)] }],
    ["has one number twice", { clients: [...page(1), { ...page(1)[0], id: "another" }] }],
  ])("shows nothing of a list that %s", async (_, answer) => {
    threeClients(() => jsonResponse({}), () => answer as never);
    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    expect(await screen.findByText(/could not be loaded|unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText("Customer 1")).toBeNull();
  });

  it("loads the list again for the next page once a question was answered", async () => {
    let starts = 0;
    let answered = false;
    threeClients(
      () => {
        if (answered) return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
        answered = true;
        return jsonResponse({ success: false, imported: 0, failed: 1, errors: [same("c-0", "Kept")] }, 422);
      },
      (after) => {
        if (after) return { clients: page(3), ...total(4, { next: null }) };
        starts++;
        return total(4, { next: "x" });
      },
    );
    await openClients();
    fireEvent.click(screen.getByText("Customer 0"));
    fireEvent.click(screen.getByText("Import Selected"));
    fireEvent.click(await screen.findByRole("button", { name: /Same customer/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Show more" })).toBeEnabled());
    const before = starts;
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(starts).toBe(before + 1));
  });

  /** As the page holds it: closed when it asks to be. */
  function Page() {
    const [open, setOpen] = useState(true);
    return <ImportModal isOpen={open} onClose={() => setOpen(false)} />;
  }

  it("stays open while one is still unanswered, and names it when the list no longer does", async () => {
    let lost = true;
    let gone = false;
    threeClients(
      () => {
        if (!lost) return jsonResponse({ success: true, imported: 1, failed: 0, errors: [] });
        lost = false;
        gone = true;
        throw new TypeError("network");
      },
      () => (gone ? { clients: [{ id: "c2", externalId: "c-2", name: "Customer 2" }] } : {}),
    );
    render(<Page />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText("Customer 1"));
    fireEvent.click(screen.getByText("Import Selected"));
    expect(await screen.findByText(/^Customer 1: no clear answer came back/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Cancel")).toBeEnabled());
    fireEvent.click(await screen.findByText("Customer 2"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText(/^Customer 1: no clear answer came back/)).toBeInTheDocument();
  });

  it("keeps a question when others are imported before it is answered", async () => {
    threeClients(({ clientIds }) =>
      clientIds[0] === "c-0"
        ? jsonResponse({ success: false, imported: 0, failed: 1, errors: [same("c-0", "Kept")] }, 422)
        : jsonResponse({ success: true, imported: 1, failed: 0, errors: [] }),
    );
    render(<Page />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText("Customer 0"));
    fireEvent.click(screen.getByText("Import Selected"));
    await screen.findByRole("button", { name: "Same customer, link to Kept" });
    expect(screen.getByRole("alert")).toHaveTextContent("Now c-0: Same email");
    await waitFor(() => expect(screen.getByText("Cancel")).toBeEnabled());
    fireEvent.click(await screen.findByText("Customer 1"));
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("Cancel")).toBeEnabled());
    expect(screen.getByRole("button", { name: "Same customer, link to Kept" })).toBeEnabled();
  });

  it("sends no more once the window is closed, and says how many were left", async () => {
    let answer!: (reply: Response) => void;
    const posted: string[] = [];
    mockFetch(null as never);
    const served = global.fetch;
    global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted.push(String(url));
        return new Promise<Response>((resolve) => (answer = resolve));
      }
      return String(url).includes("/clients")
        ? jsonResponse({ clients: [{ id: "c", externalId: "c-1", name: "Mock Strata" }] })
        : served(url, init);
    }) as unknown as typeof fetch;
    const view = render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText("Mock Strata"));
    fireEvent.click(screen.getByText(/^Jobs \(/));
    fireEvent.click(await screen.findByText("Synthetic burst pipe job"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "WATER" } });
    fireEvent.click(screen.getByText("Import Selected"));
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    view.rerender(<ImportModal isOpen={false} onClose={() => {}} />);
    answer(jsonResponse({ success: true, imported: 1, failed: 0, errors: [] }));
    await waitFor(() => expect(allToastText()).toMatch(/so 1 were not sent/));
    expect(posted).toHaveLength(1);
  });
});

const genuineXero = { id: "synthetic_xero", provider: "XERO", name: "Xero", status: "CONNECTED", tenantId: "synthetic-org", hasOAuthCredentials: true };
function metadata(body: JsonBody, status = 200) {
  global.fetch = vi.fn(async () => jsonResponse(body, status)) as typeof fetch;
}
describe("ImportModal provider boundaries", () => {
  it("excludes both legacy AI providers even when their stored enum is XERO", async () => {
    metadata({integrations: [
      {id: "ai_1", name: "Anthropic Claude", provider: "XERO", status: "CONNECTED", icon: "[ra:ai]"},
      {id: "ai_2", name: "OpenAI GPT", provider: "XERO", status: "CONNECTED", icon: "[ra:ai]"},
    ]});
    render(<ImportModal isOpen onClose={() => {}} />);
    await screen.findByText("No integrations ready to import");
    expect(screen.queryByRole("button", {name: "Xero"})).toBeNull();
  });
  it("excludes a Xero record without an organisation and a legacy Ascora record", async () => {
    metadata({integrations: [{...genuineXero, tenantId: null}, {id: "ascora", name: "Ascora", provider: "ASCORA", status: "CONNECTED"}]});
    render(<ImportModal isOpen onClose={() => {}} />);
    await screen.findByText("No integrations ready to import");
    expect(screen.queryByRole("button", {name: "Xero"})).toBeNull();
    expect(screen.queryByRole("button", {name: "Ascora"})).toBeNull();
  });
  it("allows a genuine custom-named Xero connection", async () => {
    metadata({integrations: [{...genuineXero, name: "Our accounts"}]});
    render(<ImportModal isOpen onClose={() => {}} />);
    expect(await screen.findByRole("button", {name: "Xero"})).toBeEnabled();
  });
  it.each([
    [{integrations: [genuineXero], truncated: true}, 200],
    [{integrations: [genuineXero]}, 503],
    [{}, 200],
  ])("treats incomplete or failed metadata as unavailable", async (body, status) => {
    metadata(body, status);
    render(<ImportModal isOpen onClose={() => {}} />);
    expect(await screen.findByText("Integration status is unavailable. Retry before importing.")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Xero"})).toBeNull();
  });
  it("clears previously loaded choices when a later metadata request fails", async () => {
    metadata({integrations: [genuineXero]});
    const view = render(<ImportModal isOpen onClose={() => {}} />);
    await screen.findByRole("button", {name: "Xero"});
    view.rerender(<ImportModal isOpen={false} onClose={() => {}} />);
    metadata({}, 503);
    view.rerender(<ImportModal isOpen onClose={() => {}} />);
    await screen.findByText("Integration status is unavailable. Retry before importing.");
    expect(screen.queryByRole("button", {name: "Xero"})).toBeNull();
  });
  it("shows unavailable data instead of claiming empty records after a failed provider read", async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/integrations"
      ? jsonResponse({integrations: [genuineXero]}) : jsonResponse({}, 503)) as typeof fetch;
    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", {name: "Xero"}));
    await screen.findByText("Import data is unavailable. Retry before selecting items.");
    expect(screen.queryByText("No new clients to import. Try syncing first.")).toBeNull();
    expect(screen.getByRole("button", {name: "Import Selected"})).toBeDisabled();
  });
  it("refuses to choose between two genuine Xero connections", async () => {
    metadata({integrations: [genuineXero, {...genuineXero, id: "other"}]});
    render(<ImportModal isOpen onClose={() => {}} />);
    expect(await screen.findByText(/Multiple workspace connections/)).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Xero"})).toBeNull();
  });

  it("asks for the type of loss again for another connection", async () => {
    const base = { hasOAuthCredentials: true, status: "CONNECTED" };
    global.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const u = String(url);
      if (u === "/api/integrations") {
        return jsonResponse({
          integrations: [
            { ...base, id: "a", provider: "SERVICEM8", name: "ServiceM8" },
            { ...base, id: "b", provider: "MYOB", name: "MYOB", tenantId: "org", realmId: "org", companyId: "org" },
          ],
        });
      }
      return jsonResponse(
        u.includes("/jobs")
          ? { jobs: [{ id: "ej_1", externalId: "job-1", title: "Synthetic job" }] }
          : { clients: [] },
      );
    }) as unknown as typeof fetch;
    render(<ImportModal isOpen onClose={() => {}} />);
    fireEvent.click(await screen.findByText("ServiceM8"));
    fireEvent.click(await screen.findByText(/^Jobs \(/));
    fireEvent.click(await screen.findByText("Synthetic job"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "WATER" } });
    fireEvent.click(screen.getByText(/^Back/));
    fireEvent.click(await screen.findByText("MYOB"));
    fireEvent.click(await screen.findByText("Synthetic job"));
    expect(screen.getByRole("combobox")).toHaveValue("");
  });
});
