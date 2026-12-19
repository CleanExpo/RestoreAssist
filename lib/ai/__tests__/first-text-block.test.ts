import { describe, expect, it } from "vitest";
import { firstTextBlock } from "../first-text-block";

describe("firstTextBlock", () => {
  it("skips leading thinking blocks (Claude 5.x default)", () => {
    const res = {
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "answer" },
      ],
    };
    expect(firstTextBlock(res)).toEqual({ type: "text", text: "answer" });
  });

  it("returns the first block when there is no text, so type checks still fail closed", () => {
    const res = { content: [{ type: "tool_use", id: "t1" }] };
    expect(firstTextBlock(res)?.type).toBe("tool_use");
  });

  it("returns undefined for empty content", () => {
    expect(firstTextBlock({ content: [] })).toBeUndefined();
  });

  it("matches content[0] when the text comes first", () => {
    const res = { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] };
    expect(firstTextBlock(res)).toBe(res.content[0]);
  });
});
