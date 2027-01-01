// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TextClientSwitch } from "../TextClientSwitch";

const show = (props: Partial<Parameters<typeof TextClientSwitch>[0]>) => {
  const onChange = vi.fn();
  render(
    <TextClientSwitch texts={{ on: true, canTurnOn: false }} savedOn canManage saving={false} onChange={onChange} {...props} />,
  );
  return onChange;
};

describe("the job page's text switch", () => {
  it("a failed check is not shown as off, and a saved setting can still be turned off", () => {
    const onChange = show({ texts: { on: null, canTurnOn: false, reason: "We couldn't check texts for this job." } });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Texts are off/)).toBeNull();
    expect(screen.getByText(/couldn't check/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn texts off for this job" }));
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("a refusal is shown as off with its reason, and can be kept off", () => {
    const onChange = show({ texts: { on: false, canTurnOn: false, reason: "This client asked not to receive updates." } });
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.getByText("Texts are off. This client asked not to receive updates.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep texts off for this job" }));
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("on shows the number, and no second control", () => {
    show({ phone: "0487 654 678" });
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(screen.getByText("Texts go to 0487 654 678")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers no control to someone whose right to manage texts is not known", () => {
    show({ texts: { on: null, canTurnOn: false, reason: "x" }, canManage: false });
    expect(screen.queryByRole("button")).toBeNull();
  });
});
