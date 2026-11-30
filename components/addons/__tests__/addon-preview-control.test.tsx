// @vitest-environment jsdom
/**
 * RA-8667 item 2: the "Preview as customer" switch and banner are drawn for a
 * platform support operator only, and never in the iOS app.
 */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ref = vi.hoisted(() => ({
  client: { data: { user: { id: "founder-1", role: "ADMIN" } } } as unknown,
  server: { user: { id: "founder-1", role: "ADMIN" } } as unknown,
  pathname: "/dashboard/addons",
  userAgent: "Mozilla/5.0",
  /** What the server layout handed to the page frame for this account. */
  sent: undefined as unknown,
}));
vi.mock("next-auth", () => ({ getServerSession: async () => ref.server }));
vi.mock("next-auth/react", () => ({ useSession: () => ref.client }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": ref.userAgent }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => ref.pathname }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/app/dashboard/DashboardShell", () => ({
  default: ({ children, accountBar }: { children: ReactNode; accountBar?: ReactNode }) => {
    ref.sent = accountBar;
    return (
      <>
        {accountBar}
        {children}
      </>
    );
  },
}));

import DashboardLayout from "@/app/dashboard/layout";
import { AccountScope } from "@/components/addons/account-scope";
import {
  AddonPreviewControl,
  PREVIEW_BANNER_TEXT,
  PREVIEW_CHANNEL,
  PREVIEW_OFF_TEXT,
  PREVIEW_SWITCH_FAILED_TEXT,
  PREVIEW_UNKNOWN_TEXT,
} from "@/components/addons/AddonPreviewControl";
import { IOS_SHELL_UA_TOKEN } from "@/lib/capacitor";

const reload = vi.fn();
const tabs = new Set<FakeChannel>();
/** As browsers do it: every other channel of that name gets the message, never the sender. */
class FakeChannel {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    tabs.add(this);
  }
  postMessage(data: unknown) {
    for (const t of tabs) if (t !== this && t.name === this.name) t.onmessage?.({ data });
  }
  close() {
    tabs.delete(this);
  }
}
const realLocation = window.location;
let calls: string[] = [];

/** The catalogue as the server answers it: `on` is absent for a non-operator. */
function serve(on: boolean | undefined, opts: { fail?: boolean; getStatus?: number; putStatus?: number } = {}) {
  const now = { on };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ""}`);
      if (method === "PUT") {
        const status = opts.putStatus ?? 200;
        return { ok: status < 400, status, json: async () => ({}) };
      }
      if (opts.fail) throw new Error("offline");
      return {
        ok: (opts.getStatus ?? 200) < 400,
        status: opts.getStatus ?? 200,
        json: async () => ({
          addons: [],
          owned: [],
          access: {},
          ...(now.on === undefined ? {} : { previewSwitch: { on: now.on } }),
        }),
      };
    }),
  );
  return now;
}

const control = (operatorId = "founder-1") =>
  render(
    <AccountScope>
      <AddonPreviewControl operatorId={operatorId} />
    </AccountScope>,
  );
const drawn = () => screen.queryByTestId("addon-preview-control");
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

beforeEach(() => {
  calls = [];
  reload.mockReset();
  ref.client = { data: { user: { id: "founder-1", role: "ADMIN" } } };
  ref.server = { user: { id: "founder-1", role: "ADMIN" } };
  ref.pathname = "/dashboard/addons";
  ref.userAgent = "Mozilla/5.0";
  ref.sent = undefined;
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "founder-1");
  tabs.clear();
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...realLocation, pathname: "/dashboard/addons", reload },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  Object.defineProperty(window, "location", { configurable: true, value: realLocation });
});

describe("the operator", () => {
  it("off: sees the switch on the Add-Ons page, and turning it on reloads the page", async () => {
    serve(false);
    control();
    fireEvent.click(await screen.findByRole("button", { name: "Preview as customer" }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(calls).toContain('PUT /api/addons/catalog {"on":true}');
    expect(screen.getByText(PREVIEW_OFF_TEXT)).toBeInTheDocument();
  });

  it("off: no other page shows it", async () => {
    for (const path of ["/dashboard", "/dashboard/team", "/dashboard/addons/x"]) {
      ref.pathname = path;
      serve(false);
      control();
      await settle();
      expect(drawn()).toBeNull();
      cleanup();
    }
  });

  it("on: every page shows the banner with a way to turn it off", async () => {
    for (const path of ["/dashboard", "/dashboard/team", "/dashboard/invoices/1", "/dashboard/addons"]) {
      calls = [];
      reload.mockReset();
      ref.pathname = path;
      serve(true);
      control();
      expect(await screen.findByText(PREVIEW_BANNER_TEXT)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Turn preview off" }));
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(calls).toContain('PUT /api/addons/catalog {"on":false}');
      cleanup();
    }
  });

  it("a failed switch says so, changes nothing and can be pressed again", async () => {
    serve(false, { putStatus: 500 });
    control();
    const button = await screen.findByRole("button", { name: "Preview as customer" });
    fireEvent.click(button);
    expect(await screen.findByText(PREVIEW_SWITCH_FAILED_TEXT)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
  });

  it.each<[string, { fail?: boolean; getStatus?: number }]>([
    ["no reply", { fail: true }],
    ["a 500 reply", { getStatus: 500 }],
    ["a 429 reply", { getStatus: 429 }],
  ])("a state that could not be read (%s) is never shown as off", async (_l, opts) => {
    ref.pathname = "/dashboard/team";
    serve(false, opts);
    control();
    expect(await screen.findByText(PREVIEW_UNKNOWN_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview as customer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Turn preview off" })).toBeInTheDocument();
  });

  it("changed in another tab: the page reloads when it is looked at again", async () => {
    const now = serve(false);
    control();
    await screen.findByRole("button", { name: "Preview as customer" });
    fireEvent.focus(window);
    await settle();
    expect(reload).not.toHaveBeenCalled();
    now.on = true;
    fireEvent.focus(window);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });
});

describe("several open tabs", () => {
  it("switching it tells the other tabs, after the server answered", async () => {
    const other = new FakeChannel(PREVIEW_CHANNEL);
    const heard: string[][] = [];
    other.onmessage = () => heard.push([...calls]);
    serve(false);
    control();
    fireEvent.click(await screen.findByRole("button", { name: "Preview as customer" }));
    await waitFor(() => expect(heard).toHaveLength(1));
    expect(heard[0]).toContain('PUT /api/addons/catalog {"on":true}');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a failed switch tells no other tab", async () => {
    const other = new FakeChannel(PREVIEW_CHANNEL);
    other.onmessage = vi.fn();
    serve(false, { putStatus: 500 });
    control();
    fireEvent.click(await screen.findByRole("button", { name: "Preview as customer" }));
    await screen.findByText(PREVIEW_SWITCH_FAILED_TEXT);
    expect(other.onmessage).not.toHaveBeenCalled();
  });

  it("switched in another tab while this page's first answer is still on its way: reloads", async () => {
    // The cards already hold their verdicts, and the control's own answer never
    // arrives before the switch, so nothing on this page could notice the change.
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    control();
    await settle();
    new FakeChannel(PREVIEW_CHANNEL).postMessage("switched");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("a page that is gone stops listening", async () => {
    serve(false);
    control();
    await settle();
    cleanup();
    new FakeChannel(PREVIEW_CHANNEL).postMessage("switched");
    expect(reload).not.toHaveBeenCalled();
  });

  it("a browser without BroadcastChannel still works", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    serve(false);
    control();
    fireEvent.click(await screen.findByRole("button", { name: "Preview as customer" }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });
});

describe("nobody else", () => {
  it("another signed-in account: nothing is drawn or fetched", async () => {
    for (const id of ["owner-1", "tech-1"]) {
      ref.client = { data: { user: { id, role: "ADMIN" } } };
      serve(true);
      control();
      await settle();
      expect(drawn()).toBeNull();
      expect(calls).toEqual([]);
      cleanup();
    }
  });

  it("signed out: nothing is drawn or fetched", async () => {
    ref.client = { data: null };
    serve(true);
    control();
    await settle();
    expect(drawn()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("an account switch on an open page removes it", async () => {
    serve(true);
    const view = control();
    await screen.findByText(PREVIEW_BANNER_TEXT);
    ref.client = { data: { user: { id: "owner-1", role: "ADMIN" } } };
    view.rerender(
      <AccountScope>
        <AddonPreviewControl operatorId="founder-1" />
      </AccountScope>,
    );
    await settle();
    expect(drawn()).toBeNull();
  });

  it("a reply without previewSwitch (the server says not an operator): nothing is drawn", async () => {
    serve(undefined);
    control();
    await settle();
    expect(calls).toEqual(["GET /api/addons/catalog"]);
    expect(drawn()).toBeNull();
  });
});

describe("the dashboard layout", () => {
  const layout = async () =>
    render((await DashboardLayout({ children: <p>page</p> })) as ReactElement);

  it("renders it for a platform support operator (positive control)", async () => {
    serve(true);
    await layout();
    expect(await screen.findByText(PREVIEW_BANNER_TEXT)).toBeInTheDocument();
    expect(ref.sent).toBeTruthy();
  });

  it.each<[string, () => void]>([
    ["a business owner (ADMIN)", () => {
      ref.server = { user: { id: "owner-1", role: "ADMIN" } };
      ref.client = { data: ref.server };
    }],
    ["a technician", () => {
      ref.server = { user: { id: "tech-1", role: "USER" } };
      ref.client = { data: ref.server };
    }],
    ["an allowlisted account that is not ADMIN", () => {
      ref.server = { user: { id: "founder-1", role: "USER" } };
    }],
    ["an unset allowlist", () => vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "")],
    ["signed out", () => {
      ref.server = null;
      ref.client = { data: null };
    }],
    ["the iOS app", () => {
      ref.userAgent = `Mozilla/5.0 ${IOS_SHELL_UA_TOKEN}`;
    }],
  ])("%s: nothing is drawn or fetched, whatever the server would answer", async (_l, arrange) => {
    arrange();
    serve(true);
    await layout();
    await settle();
    expect(screen.getByText("page")).toBeInTheDocument();
    // Not only hidden in the browser: the server sends nothing of it.
    expect(ref.sent).toBeNull();
    expect(drawn()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("the iOS app detected in the browser only: nothing is drawn or fetched", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      `Mozilla/5.0 ${IOS_SHELL_UA_TOKEN}`,
    );
    serve(true);
    await layout();
    await settle();
    expect(drawn()).toBeNull();
    expect(calls).toEqual([]);
  });
});
