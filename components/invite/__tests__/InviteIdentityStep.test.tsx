// @vitest-environment jsdom
/**
 * RA-8962 / RA-8963: step 1 of the invitation page.
 * A technician must be able to join in one pass: every requirement is visible
 * before typing, every refusal appears beside the field that caused it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { InviteIdentityStep } from "../InviteIdentityStep";

vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("../headshot-utils", () => ({
  validateHeadshotFile: () => ({ ok: true }),
  squareCropToDataUrl: async () => "data:image/jpeg;base64,AAAA",
}));

const BREACH =
  "This password has appeared in 9 known data breaches. Please choose a different one.";

const fetchMock = vi.fn();

function checkOk() {
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}
function checkRefused(message = BREACH, status = 400) {
  return new Response(
    JSON.stringify({
      error: { code: "VALIDATION", message, fields: { password: message } },
    }),
    { status },
  );
}

const onContinue = vi.fn();

function setup(props: Partial<React.ComponentProps<typeof InviteIdentityStep>> = {}) {
  return render(
    <InviteIdentityStep
      token={"t".repeat(48)}
      inviteeEmail="jamie@example.com"
      organizationName="Acme Restoration"
      onContinue={onContinue}
      {...props}
    />,
  );
}

async function fillEverything(password = "a-long-unique-pass-1") {
  fireEvent.change(screen.getByLabelText(/your name/i), {
    target: { value: "Jamie Tradie" },
  });
  fireEvent.change(screen.getByLabelText(/mobile/i), {
    target: { value: "0412 345 678" },
  });
  fireEvent.change(screen.getByLabelText(/^set a password/i), {
    target: { value: password },
  });
  const file = new File([new Uint8Array([1, 2, 3])], "me.jpg", {
    type: "image/jpeg",
  });
  fireEvent.change(screen.getByLabelText(/headshot/i), {
    target: { files: [file] },
  });
  await screen.findByAltText(/headshot preview/i);
}

beforeEach(() => {
  onContinue.mockReset();
  fetchMock.mockReset().mockImplementation(async () => checkOk());
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InviteIdentityStep (RA-8962)", () => {
  it("shows the 12-character minimum before anything is typed", () => {
    setup();
    expect(screen.getByText(/at least 12 characters/i)).toBeInTheDocument();
    // The hint belongs to the password box, so a screen reader reads it too.
    const hint = screen.getByText(/at least 12 characters/i);
    expect(screen.getByLabelText(/^set a password/i).getAttribute("aria-describedby")).toContain(
      hint.id,
    );
  });

  it("keeps the password label the browser tests find it by, minimum included", () => {
    // Five specs under e2e/ call getByLabel with exactly this text.
    setup();
    expect(
      screen.getByLabelText("Set a password (min 12 chars)", { exact: true }),
    ).toHaveAttribute("id", "password");
  });

  it("adds nothing to the page layout when leaving the password box starts a check", () => {
    // Pressing Continue blurs the box first. A line that appears then moves the
    // button before the click lands, and the click is lost.
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const { container } = setup();
    const box = screen.getByLabelText(/^set a password/i);
    fireEvent.change(box, { target: { value: "a-long-unique-pass-1" } });
    const inFlow = () => container.querySelectorAll("*:not(.sr-only)").length;
    const before = inFlow();
    fireEvent.blur(box);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(/checking your password/i);
    // The status line is always in the tree, so the count below cannot see it
    // become visible. It must stay out of the layout itself.
    expect(status).toHaveClass("sr-only");
    expect(inFlow()).toBe(before);
  });

  it("marks the headshot as required up front, in words and for assistive tech", () => {
    setup();
    const headshot = screen.getByLabelText(/headshot/i) as HTMLInputElement;
    expect(headshot.required).toBe(true);
    expect(screen.getByText(/headshot.*required|required.*headshot/i)).toBeInTheDocument();
  });

  it("lets the user show and hide the password", () => {
    setup();
    const box = screen.getByLabelText(/^set a password/i) as HTMLInputElement;
    expect(box.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: /show password/i }));
    expect(box.type).toBe("text");
    fireEvent.click(screen.getByRole("button", { name: /hide password/i }));
    expect(box.type).toBe("password");
  });

  it("asks the server about the password on step 1 and shows a breach refusal beside the password box", async () => {
    fetchMock.mockImplementation(async () => checkRefused());
    setup();
    await fillEverything();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/known data breaches/i);
    const box = screen.getByLabelText(/^set a password/i);
    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(box.getAttribute("aria-describedby")).toContain(alert.id);
    expect(onContinue).not.toHaveBeenCalled();
    // The request went to the check endpoint, not the accept endpoint.
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/invites\/t{48}\/check-password$/);
    expect(init.method).toBe("POST");
  });

  it("checks the password as soon as the box loses focus", async () => {
    fetchMock.mockImplementation(async () => checkRefused());
    setup();
    const box = screen.getByLabelText(/^set a password/i);
    fireEvent.change(box, { target: { value: "a-long-unique-pass-1" } });
    fireEvent.blur(box);
    expect(await screen.findByRole("alert")).toHaveTextContent(/known data breaches/i);
  });

  it("clears the refusal when the password is edited", async () => {
    fetchMock.mockImplementationOnce(async () => checkRefused());
    setup();
    await fillEverything();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    await screen.findByRole("alert");
    fireEvent.change(screen.getByLabelText(/^set a password/i), {
      target: { value: "another-unique-pass-2" },
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows any 5xx reply from the check as a visible message and stays on step 1", async () => {
    fetchMock.mockImplementation(
      async () => checkRefused("The server could not check this password. Try again.", 503),
    );
    setup();
    await fillEverything();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not check/i);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("shows a visible message when the check cannot reach the server", async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    setup();
    await fillEverything();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not reach the server/i);
    expect(onContinue).not.toHaveBeenCalled();
  });

  it("continues, with every value, when the password passes", async () => {
    setup();
    await fillEverything();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
    expect(onContinue).toHaveBeenCalledWith({
      name: "Jamie Tradie",
      password: "a-long-unique-pass-1",
      phone: "0412345678",
      headshotDataUrl: "data:image/jpeg;base64,AAAA",
    });
  });

  it("names each missing field beside that field, not in one message at the bottom", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    const alerts = screen.getAllByRole("alert");
    expect(alerts.length).toBeGreaterThanOrEqual(4);
    expect(screen.getByLabelText(/headshot/i)).toHaveAttribute("aria-invalid", "true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a server refusal passed back from step 2 beside its field, and keeps what was typed", () => {
    setup({
      initialValues: {
        name: "Jamie Tradie",
        password: "a-long-unique-pass-1",
        phone: "0412345678",
        headshotDataUrl: "data:image/jpeg;base64,AAAA",
      },
      serverError: { field: "password", message: BREACH, nonce: 1 },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/known data breaches/i);
    expect(screen.getByLabelText(/your name/i)).toHaveValue("Jamie Tradie");
    expect(screen.getByLabelText(/^set a password/i)).toHaveValue("a-long-unique-pass-1");
    expect(screen.getByAltText(/headshot preview/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/^set a password/i)).toHaveFocus();
  });
});
