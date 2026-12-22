// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PortalInvitePanel from "../PortalInvitePanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PortalInvitePanel", () => {
  it("tells a caller who cannot see prices who can send it, and offers no button", () => {
    const fetchMock = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
    render(<PortalInvitePanel inspectionId="i1" preselectedClientId="c1" moneyWithheld />);
    expect(screen.getByText(/only an owner or manager can send/i)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("offers the invite to everyone else", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ clients: [], invitations: [] }))));
    render(<PortalInvitePanel inspectionId="i1" />);
    expect(await screen.findByRole("button", { name: /send portal invite/i })).toBeInTheDocument();
  });
});
