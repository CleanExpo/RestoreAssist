// @vitest-environment jsdom
/**
 * RA-9101 (finding 3): a technician must not be offered cost-library write
 * controls the API refuses. Each screen reads `canEditPrices` from its GET;
 * only an explicit `true` shows the controls, and otherwise the screen says
 * who can make the change.
 */
import React from "react";
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

import ListPage from "../page";
import DetailPage from "../[id]/page";
import BulkEditorPage from "../[id]/bulk-editor/page";
import { PRICE_EDIT_LOCK_MESSAGE } from "@/components/cost-libraries/PriceEditLockNotice";

const ITEM = {
  id: "item_1",
  libraryId: "lib_1",
  category: "Labour",
  description: "Technician hour",
  rate: null as number | null,
  unit: "hr",
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const LIBRARY = {
  id: "lib_1",
  name: "Brisbane rates",
  region: "QLD",
  description: null,
  isDefault: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  items: [ITEM],
  _count: { items: 1 },
};

/** `flag` undefined means the reply carries no canEditPrices at all. */
function stubFetch(flag: boolean | undefined) {
  const rate = flag === true ? 65 : null;
  const library = { ...LIBRARY, items: [{ ...ITEM, rate }] };
  const extra = flag === undefined ? {} : { canEditPrices: flag };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      const body =
        u === "/api/cost-libraries"
          ? { libraries: [library], ...extra }
          : { ...library, ...extra };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
}

/** A page that reads its id with use(params), rendered the way the repo does. */
async function renderWithParams(
  Page: React.ComponentType<{ params: Promise<{ id: string }> }>,
) {
  await act(async () => {
    render(<Page params={Promise.resolve({ id: "lib_1" })} />);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("cost library list screen", () => {
  it.each([false, undefined])(
    "canEditPrices %s: no write controls, and the reason is shown",
    async (flag) => {
      stubFetch(flag);
      render(<ListPage />);
      expect(
        await screen.findByText(PRICE_EDIT_LOCK_MESSAGE),
      ).toBeInTheDocument();
      expect(screen.getByText("Technician hour")).toBeInTheDocument();
      expect(screen.queryByText("New Library")).not.toBeInTheDocument();
      expect(screen.queryByText("Import from CSV")).not.toBeInTheDocument();
      expect(screen.queryByText("Add Item")).not.toBeInTheDocument();
      expect(screen.queryByTitle("Edit Library")).not.toBeInTheDocument();
      expect(screen.queryByTitle("Delete Library")).not.toBeInTheDocument();
      expect(screen.queryByTitle("Edit Item")).not.toBeInTheDocument();
      expect(screen.queryByTitle("Delete Item")).not.toBeInTheDocument();
    },
  );

  it("canEditPrices true: the write controls are there (positive control)", async () => {
    stubFetch(true);
    render(<ListPage />);
    expect(await screen.findByText("Technician hour")).toBeInTheDocument();
    expect(screen.getByText("New Library")).toBeInTheDocument();
    expect(screen.getByText("Import from CSV")).toBeInTheDocument();
    expect(screen.getByText("Add Item")).toBeInTheDocument();
    expect(screen.getByTitle("Edit Library")).toBeInTheDocument();
    expect(screen.getByTitle("Delete Item")).toBeInTheDocument();
    expect(screen.queryByText(PRICE_EDIT_LOCK_MESSAGE)).not.toBeInTheDocument();
  });
});

describe("cost library detail screen", () => {
  it.each([false, undefined])(
    "canEditPrices %s: no delete or bulk edit, and the reason is shown",
    async (flag) => {
      stubFetch(flag);
      await renderWithParams(DetailPage);
      expect(
        await screen.findByText(PRICE_EDIT_LOCK_MESSAGE),
      ).toBeInTheDocument();
      expect(screen.getByText("Technician hour")).toBeInTheDocument();
      expect(screen.queryByTitle("Delete item")).not.toBeInTheDocument();
      expect(screen.queryByText("Bulk edit")).not.toBeInTheDocument();
    },
  );

  it("canEditPrices true: delete and bulk edit are there (positive control)", async () => {
    stubFetch(true);
    await renderWithParams(DetailPage);
    expect(await screen.findByTitle("Delete item")).toBeInTheDocument();
    expect(screen.getByText("Bulk edit")).toBeInTheDocument();
    expect(screen.queryByText(PRICE_EDIT_LOCK_MESSAGE)).not.toBeInTheDocument();
  });
});

describe("cost library bulk editor", () => {
  it.each([false, undefined])(
    "canEditPrices %s: the editor is replaced by the reason",
    async (flag) => {
      stubFetch(flag);
      await renderWithParams(BulkEditorPage);
      expect(
        await screen.findByText(PRICE_EDIT_LOCK_MESSAGE),
      ).toBeInTheDocument();
      expect(screen.queryByText("Save Changes")).not.toBeInTheDocument();
      expect(screen.queryByText("Add Row")).not.toBeInTheDocument();
      expect(screen.queryByText("Apply to All")).not.toBeInTheDocument();
      expect(
        screen.queryByText("Bulk Price Adjustment"),
      ).not.toBeInTheDocument();
    },
  );

  it("canEditPrices true: the editor is there (positive control)", async () => {
    stubFetch(true);
    await renderWithParams(BulkEditorPage);
    expect(await screen.findByText("Save Changes")).toBeInTheDocument();
    expect(screen.getByText("Apply to All")).toBeInTheDocument();
    expect(screen.queryByText(PRICE_EDIT_LOCK_MESSAGE)).not.toBeInTheDocument();
  });
});

describe("cost library list screen after a failed refresh (stale-ui-capability)", () => {
  it("drops the write controls when the refresh is refused", async () => {
    const library = { ...LIBRARY, items: [{ ...ITEM, rate: 65 }] };
    let listCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/import")) {
          return new Response(JSON.stringify({ imported: 1, skipped: 0 }), {
            status: 200,
          });
        }
        listCalls += 1;
        return listCalls === 1
          ? new Response(
              JSON.stringify({ libraries: [library], canEditPrices: true }),
              { status: 200 },
            )
          : new Response(JSON.stringify({ error: "Forbidden" }), {
              status: 403,
            });
      }),
    );
    const { container } = render(<ListPage />);
    fireEvent.click(await screen.findByText("Import from CSV"));
    const input = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = {
      name: "items.csv",
      text: async () => "category,description,unit,rate\nLabour,Hour,hr,65",
    };
    fireEvent.change(input, { target: { files: [file] } });
    expect(
      await screen.findByText("Failed to load cost libraries"),
    ).toBeInTheDocument();
    await waitFor(() => expect(listCalls).toBe(2));
    expect(screen.queryByText("New Library")).not.toBeInTheDocument();
  });
});

describe("cost library CSV export (RA-9101 item 4)", () => {
  async function exportedCsv(flag: boolean): Promise<string> {
    stubFetch(flag);
    let captured: Blob | null = null;
    const create = vi.fn((b: Blob) => {
      captured = b;
      return "blob:csv";
    });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: create, revokeObjectURL: vi.fn() }));
    render(<ListPage />);
    fireEvent.click(await screen.findByText("Export to CSV"));
    await waitFor(() => expect(create).toHaveBeenCalled());
    return await (captured as unknown as Blob).text();
  }

  it("writes a hidden rate as a blank cell, never 0", async () => {
    const csv = await exportedCsv(false);
    const row = csv.trim().split(/\r?\n/)[1];
    expect(row).toBe('"Labour","Technician hour","hr",""');
  });

  it("writes a visible rate as its number (positive control)", async () => {
    const csv = await exportedCsv(true);
    const row = csv.trim().split(/\r?\n/)[1];
    expect(row).toBe('"Labour","Technician hour","hr","65"');
  });
});
