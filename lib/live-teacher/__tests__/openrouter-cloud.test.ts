import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.fn();
const mockOpenAiCtor = vi.fn();
vi.mock("openai", () => ({
  default: class {
    chat = { completions: { create: (...a: unknown[]) => mockCreate(...a) } };
    constructor(opts: unknown) {
      mockOpenAiCtor(opts);
    }
  },
}));

const mockDispatch = vi.fn();
vi.mock("../tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools")>();
  return { ...actual, dispatchTool: (...a: unknown[]) => mockDispatch(...a) };
});

vi.mock("@/lib/prisma", () => ({
  prisma: { liveTeacherSession: { updateMany: vi.fn(async () => ({ count: 1 })) } },
}));

import {
  invokeGeminiCloud,
  invokeOpenRouterCloud,
  LIVE_TEACHER_GEMINI_DEFAULT_MODEL,
  LIVE_TEACHER_OPENROUTER_DEFAULT_MODEL,
} from "../openrouter-cloud";

const context = {
  inspectionId: "insp_real",
  userId: "user_1",
  jurisdiction: "AU" as const,
  currentRoom: "Bedroom 1",
  stage: "moisture" as const,
  missingFields: [],
  wetReadings: [],
};

const base = {
  sessionId: "sess_1",
  context,
  history: [],
  userUtterance: "What's missing in here?",
  apiKey: "sk-or-test",
};

const reply = (message: Record<string, unknown>) => ({
  choices: [{ message }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

describe("invokeOpenRouterCloud — BYOK Live Teacher", () => {
  beforeEach(() => {
    mockCreate.mockReset();
    mockDispatch.mockReset();
    mockOpenAiCtor.mockReset();
  });

  it("uses the workspace key against OpenRouter and its chosen model", async () => {
    mockCreate.mockResolvedValueOnce(reply({ content: "All good." }));
    await invokeOpenRouterCloud({ ...base, model: "google/gemini-live-1" });
    expect(mockOpenAiCtor.mock.calls[0][0]).toMatchObject({
      apiKey: "sk-or-test",
      baseURL: "https://openrouter.ai/api/v1",
    });
    expect(mockCreate.mock.calls[0][0]).toMatchObject({ model: "google/gemini-live-1" });
  });

  it("falls back to the default model when none was picked", async () => {
    mockCreate.mockResolvedValueOnce(reply({ content: "ok" }));
    await invokeOpenRouterCloud(base);
    expect(mockCreate.mock.calls[0][0].model).toBe(LIVE_TEACHER_OPENROUTER_DEFAULT_MODEL);
  });

  it("runs a tool with the session's real inspectionId, never the model's", async () => {
    mockCreate
      .mockResolvedValueOnce(
        reply({
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "check_room_gaps",
                arguments: JSON.stringify({ inspectionId: "someone_elses" }),
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(reply({ content: "Bedroom 1: I still need the flooring type." }));
    mockDispatch.mockResolvedValueOnce({ rooms: [], nextPrompt: null });

    const result = await invokeOpenRouterCloud(base);

    expect(mockDispatch).toHaveBeenCalledWith(
      "check_room_gaps",
      { inspectionId: "insp_real" },
      { userId: "user_1" },
    );
    expect(result.content).toBe("Bedroom 1: I still need the flooring type.");
    expect(result.toolCalls[0]).toMatchObject({ name: "check_room_gaps" });
    // The tool result goes back to the model as a role:tool message.
    const second = mockCreate.mock.calls[1][0].messages;
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
  });

  it("refuses a write tool in read-only mode without dispatching", async () => {
    mockCreate
      .mockResolvedValueOnce(
        reply({
          content: null,
          tool_calls: [
            {
              id: "call_w",
              type: "function",
              function: { name: "take_reading", arguments: "{}" },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(reply({ content: "I can only suggest here." }));

    const result = await invokeOpenRouterCloud({ ...base, readOnlyTools: true });

    expect(mockDispatch).not.toHaveBeenCalled();
    expect(result.toolCalls[0].error).toMatch(/not enabled/);
    const offered = mockCreate.mock.calls[0][0].tools.map(
      (t: { function: { name: string } }) => t.function.name,
    );
    expect(offered).not.toContain("take_reading");
    expect(offered).toContain("check_room_gaps");
  });

  it("returns the safe fallback when OpenRouter fails before any output", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockCreate.mockRejectedValueOnce(new Error("401 invalid key"));
    const result = await invokeOpenRouterCloud(base);
    expect(result.content).toBe("I'm having trouble connecting — please try again");
    expect(result.confidence).toBe(0);
  });

  it("Gemini key goes direct to Google's endpoint, not OpenRouter", async () => {
    mockCreate.mockResolvedValueOnce(reply({ content: "ok" }));
    await invokeGeminiCloud({ ...base, apiKey: "AIza-test" });
    expect(mockOpenAiCtor.mock.calls[0][0]).toMatchObject({
      apiKey: "AIza-test",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    });
    expect(mockCreate.mock.calls[0][0].model).toBe(LIVE_TEACHER_GEMINI_DEFAULT_MODEL);
  });
});
