// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-hot-toast", () => ({ default: { success: vi.fn(), error: vi.fn() } }));

import toast from "react-hot-toast";
import { VoiceSmsConnections } from "../VoiceSmsConnections";

const SID = "AC" + "0123456789abcdef".repeat(2);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function stubFetch(connections: unknown[] = []) {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : null });
      if (url.endsWith("/validate")) return { ok: true, json: async () => ({ valid: true }) };
      if (init?.method === "POST") return { ok: true, json: async () => ({ connection: {} }) };
      return { ok: true, json: async () => ({ connections }) };
    }),
  );
  return calls;
}

describe("Voice and text messages settings", () => {
  it("shows each account as not connected at first", async () => {
    stubFetch();
    render(<VoiceSmsConnections />);
    expect(await screen.findAllByText("Not connected")).toHaveLength(2);
  });

  it("saves the business's own Twilio details, then checks the account", async () => {
    const calls = stubFetch();
    render(<VoiceSmsConnections />);
    fireEvent.change(screen.getByLabelText("Account SID"), { target: { value: SID } });
    fireEvent.change(screen.getByLabelText("Auth Token"), { target: { value: "f".repeat(32) } });
    fireEvent.change(screen.getByLabelText("Your Twilio number"), { target: { value: "0412 345 678" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Save" })[1]);
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/validate"))).toBe(true));
    const save = calls.find((c) => (c.body as { provider?: string } | null)?.provider === "TWILIO" && !c.url.endsWith("/validate"));
    expect(save?.body).toEqual({ provider: "TWILIO", apiKey: "f".repeat(32), accountSid: SID, fromNumber: "0412 345 678" });
  });

  it("disconnects Twilio after a confirmation, which stops texts", async () => {
    const calls = stubFetch([{ provider: "TWILIO", status: "ACTIVE" }]);
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<VoiceSmsConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls.some((c) => (c.body as { provider?: string } | null)?.provider === "TWILIO" && c.url.endsWith("provider-connections"))).toBe(true));
  });

  it("does not claim the account is still connected when the reply to Disconnect is lost", async () => {
    stubFetch([{ provider: "TWILIO", status: "ACTIVE" }]);
    const answer = fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") throw new TypeError("Failed to fetch");
      return answer(url, init);
    }));
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<VoiceSmsConnections />);
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/could not confirm/i)));
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/still connected/));
  });

  it("ignores an older status that arrives after a newer one", async () => {
    const replies: Array<(status: string) => void> = [];
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) =>
      init?.method
        ? Promise.resolve({ ok: true, json: async () => ({ valid: true }) })
        : new Promise((resolve) => {
            replies.push((status) => resolve({ ok: true, json: async () => ({ connections: [{ provider: "TWILIO", status, lastValidatedAt: "2026-12-17T00:00:00Z" }] }) }));
          }),
    ));
    vi.stubGlobal("confirm", vi.fn(() => true));
    render(<VoiceSmsConnections />);
    await act(async () => replies[0]("ACTIVE"));
    fireEvent.click(screen.getByRole("button", { name: "Check account" }));
    await waitFor(() => expect(replies).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(replies).toHaveLength(3));
    await act(async () => replies[2]("DISABLED"));
    await act(async () => replies[1]("ACTIVE"));
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.getAllByText("Not connected")).toHaveLength(2);
  });

  it("says the accounts could not be loaded, rather than only showing them as not connected", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, json: async () => ({}) })));
    render(<VoiceSmsConnections />);
    expect(await screen.findByRole("alert")).toHaveTextContent("couldn't load your connected accounts");
  });

  it("offers no disconnect for an account that isn't connected", async () => {
    stubFetch([{ provider: "TWILIO", status: "DISABLED" }]);
    render(<VoiceSmsConnections />);
    await screen.findAllByText(/./);
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("says saved-but-unchecked until an account passes a check", async () => {
    stubFetch([{ provider: "TWILIO", status: "ACTIVE", lastValidatedAt: null }]);
    render(<VoiceSmsConnections />);
    expect(await screen.findByText(/Saved, not checked yet/)).toBeInTheDocument();
  });

  it("offers no account check for a disconnected account", async () => {
    stubFetch([{ provider: "TWILIO", status: "DISABLED" }]);
    render(<VoiceSmsConnections />);
    await screen.findAllByText("Not connected");
    expect(screen.queryByRole("button", { name: /Check account/ })).toBeNull();
  });

  it("offers another check when the last check failed after a previous success", async () => {
    stubFetch([{ provider: "TWILIO", status: "FAILED", lastValidatedAt: "2026-12-17T00:00:00Z", lastError: null }]);
    render(<VoiceSmsConnections />);
    expect(await screen.findByText("The last check failed. Click 'Check account' to see why.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check account" })).toBeEnabled();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("shows a connected account", async () => {
    stubFetch([{ provider: "TWILIO", status: "ACTIVE", lastValidatedAt: "2026-12-17T00:00:00Z" }]);
    render(<VoiceSmsConnections />);
    expect(await screen.findByText("Connected")).toBeInTheDocument();
  });
});
