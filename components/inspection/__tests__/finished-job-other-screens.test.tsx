// @vitest-environment jsdom
/** RA-7968 - the remaining capture screens keep the work and say why. */
import "@testing-library/jest-dom/vitest";
import { createRef, Suspense } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishedJob, json } from "@/lib/__tests__/helpers/finished-job-queues";

const REASON = "This job is finished.";
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toast }));
const stable = vi.hoisted(() => ({
  router: { push: () => {}, replace: () => {}, refresh: () => {} },
}));
vi.mock("next/navigation", () => ({ useRouter: () => stable.router }));
vi.mock("@/app/dashboard/inspections/[id]/voice/_fire/fire-client", () => ({
  getFireWalkthrough: vi.fn(async () => ({ ok: true, data: { applicable: false } })),
}));

import VoiceSessionPage from "@/app/dashboard/inspections/[id]/voice/page";
import { ContentsItemPhoto } from "../ContentsItemPhoto";
import NIRClaimAssessmentPanel, {
  type NIRClaimAssessmentPanelHandle,
} from "../NIRClaimAssessmentPanel";
import { ClientEvidenceReviewPanel } from "../ClientEvidenceReviewPanel";
import { ClientPortalUpload } from "@/components/portal/ClientPortalUpload";
import ThirdPartyReportReader from "@/components/third-party-report/ThirdPartyReportReader";
import Tier3Questions from "@/components/Tier3Questions";

type Call = [string, RequestInit | undefined];
function serve(reply: (url: string, init?: RequestInit) => Response) {
  const mock = vi.fn(async (url: string, init?: RequestInit) => reply(url, init));
  vi.stubGlobal("fetch", mock);
  return (part: string) =>
    (mock.mock.calls as Call[]).filter(
      ([url, init]) => url.includes(part) && init?.method === "POST",
    );
}
const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff])], "room.jpg", { type: "image/jpeg" });

beforeEach(() => {
  toast.error.mockClear();
  toast.success.mockClear();
  Object.assign(URL, { createObjectURL: vi.fn(() => "blob:test"), revokeObjectURL: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RA-7968 voice notes", () => {
  let recognition: { onresult?: (event: unknown) => void };
  const spoken = vi.fn();
  beforeEach(() => {
    spoken.mockClear();
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        onresult?: (event: unknown) => void;
        constructor() {
          recognition = this;
        }
        start() {}
        stop() {}
      },
    );
    vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(readonly text: string) {} });
    vi.stubGlobal("speechSynthesis", {
      cancel: () => {},
      speak: (utterance: { text: string }) => spoken(utterance.text),
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollTo = () => {};
  });

  const WORDS = "Lounge wall reads 18 percent";
  async function say(answers: Array<() => Response>, sessions = ["s1", "s2"]) {
    const posts = serve((url) =>
      url.endsWith("/voice/session")
        ? sessions.length === 0
          ? json({ error: "down" }, 503)
          : json({ session: { sessionId: sessions.shift() }, greeting: "Hello", pendingItems: [] })
        : (answers.shift() as () => Response)(),
    );
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <VoiceSessionPage params={Promise.resolve({ id: "done" })} />
        </Suspense>,
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "Start Session" }));
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Hold to speak" }));
    await act(async () => {
      recognition.onresult?.({ results: [Object.assign([{ transcript: WORDS }], { isFinal: true })] });
    });
    return posts;
  }
  const saved = () =>
    json({
      observation: { id: "o1", rawTranscript: WORDS, parsed: {}, confidence: "high", storedAt: "x" },
      updatedMissingItems: [],
    });

  it("[voice-observation] keeps the words, shows and speaks the reason, and Retry sends the same words once", async () => {
    const posts = await say([finishedJob, saved]);
    expect(await screen.findByRole("alert")).toHaveTextContent(WORDS);
    expect(screen.getByRole("alert")).toHaveTextContent(REASON);
    expect(spoken).toHaveBeenLastCalledWith(expect.stringContaining(REASON));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText(WORDS)).toBeInTheDocument();
    const [first, second] = posts("/voice/observation");
    expect(second[1]?.body).toBe(first[1]?.body);
    const key = (call: Call) => new Headers(call[1]?.headers).get("Idempotency-Key");
    expect(key(first)).toBeTruthy();
    expect(key(second)).toBe(key(first));
  });

  const expired = () => json({ error: { code: "NOT_FOUND", message: "Session not found" } }, 404);
  const sent = (call: Call) => ({
    session: JSON.parse(String(call[1]?.body)).sessionId,
    words: JSON.parse(String(call[1]?.body)).transcript,
    key: new Headers(call[1]?.headers).get("Idempotency-Key"),
  });

  it("[voice-observation] moves the words to a new session when the old one has expired", async () => {
    const posts = await say([finishedJob, expired, saved]);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    const [, old, renewed] = posts("/voice/observation").map(sent);
    expect(old.session).toBe("s1");
    expect(renewed).toMatchObject({ session: "s2", words: WORDS });
    expect(renewed.key).not.toBe(old.key);
    expect(spoken.mock.calls.filter(([text]) => text === "Hello")).toHaveLength(1);
  });

  it("[voice-observation] keeps the words when a new session cannot be opened, and asks only once", async () => {
    const posts = await say([expired], ["s1"]);
    expect(await screen.findByRole("alert")).toHaveTextContent(WORDS);
    expect(posts("/voice/observation")).toHaveLength(1);
    expect(posts("/voice/session")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("[voice-observation] keeps one copy of the words, in the new session, when that send is refused", async () => {
    const posts = await say([expired, finishedJob, saved]);
    expect(await screen.findByRole("alert")).toHaveTextContent(REASON);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    const [, refused, again] = posts("/voice/observation").map(sent);
    expect(again).toEqual(refused);
  });

  it("[voice-observation] keeps the words after a server fault", async () => {
    await say([() => json({ error: "down" }, 500)]);
    expect(await screen.findByRole("alert")).toHaveTextContent(WORDS);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });
});

describe("RA-7968 contents photo", () => {
  it("[contents-photo] shows the reason with Retry and Save a copy", async () => {
    serve(() => finishedJob());
    render(
      <ContentsItemPhoto inspectionId="done" stage="before" itemDescription="Sofa" url={null} onChange={() => true} />,
    );
    fireEvent.change(screen.getByLabelText("Choose before photo"), { target: { files: [jpeg()] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(REASON);
    expect(screen.getByRole("button", { name: "Retry before photo" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save a copy" }));
    expect(URL.createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ name: "room.jpg" }));
  });
});

describe("RA-7968 client screens", () => {
  it("[client-portal] shows the server's message and keeps the files and note", async () => {
    serve(() => finishedJob());
    render(<ClientPortalUpload token="tok" />);
    fireEvent.change(screen.getByLabelText("Add photos", { selector: "input" }), {
      target: { files: [jpeg()] },
    });
    await screen.findByText("1 photo(s) ready");
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Damp" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to my assessor" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REASON));
    expect(screen.getByText("1 photo(s) ready")).toBeInTheDocument();
    expect(screen.getByLabelText("Description")).toHaveValue("Damp");
  });

  it("[client-review] shows the server's message and keeps the submissions", async () => {
    serve((url) =>
      url.includes("/promote-client")
        ? finishedJob()
        : json({
            data: {
              submissions: [
                {
                  id: "c1",
                  description: "Kitchen damp",
                  fileName: "a.jpg",
                  fileMimeType: "image/jpeg",
                  fileSizeBytes: 10,
                  submittedAt: "2026-06-10T00:00:00Z",
                  viewUrl: "https://signed/view",
                },
              ],
            },
          }),
    );
    render(<ClientEvidenceReviewPanel inspectionId="done" />);
    fireEvent.click(await screen.findByRole("button", { name: /Add all client photos/i }));
    expect(await screen.findByText(new RegExp(REASON))).toBeInTheDocument();
    expect(screen.getByAltText("Kitchen damp")).toBeInTheDocument();
  });
});

describe("RA-7968 report screens", () => {
  const proposal = {
    proposalToken: "signed.token-value-123456",
    fileName: "lab.pdf",
    sha256: "a".repeat(64),
    document: { title: "Lab", author: "Acme", reportDate: "2026-09-12" },
    facts: [
      { field: "labName", value: "Acme", pageRef: 1, quote: "Acme Lab", status: "new", jobValue: null },
    ],
    gaps: [],
    rejectedCount: 0,
  };

  it("[report-reader] shows the server's message and keeps the decisions", async () => {
    serve((url) => (url.endsWith("/extract") ? json({ proposal }) : finishedJob()));
    render(<ThirdPartyReportReader inspectionId="done" />);
    fireEvent.change(screen.getByLabelText("Laboratory report PDF"), {
      target: { files: [new File(["%PDF-1.4"], "lab.pdf", { type: "application/pdf" })] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    fireEvent.click(screen.getByRole("button", { name: /Save 1 accepted/ }));
    expect(await screen.findByText(new RegExp(REASON))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Save 1 accepted/ })).toBeEnabled();
  });

  it("[tier3-photos] shows the server's message as text and keeps the photos", async () => {
    serve((url) => (url.endsWith("/nir-data") ? finishedJob() : json({})));
    const onComplete = vi.fn();
    render(<Tier3Questions reportId="r1" onComplete={onComplete} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [jpeg()] } });
    fireEvent.click(await screen.findByRole("button", { name: /Save & Complete/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REASON));
    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.getByAltText(/ 1$/)).toBeInTheDocument();
  });
});

describe("RA-7968 claim assessment panel", () => {
  it("[assessment-panel] gives the server's message and keeps the entered values", async () => {
    const posts = serve((url, init) => {
      if (init?.method === "POST") return finishedJob();
      return url.endsWith("/mould-remediation") ? json({ id: "m1", labName: null }) : json({}, 404);
    });
    const ref = createRef<NIRClaimAssessmentPanelHandle>();
    render(<NIRClaimAssessmentPanel ref={ref} inspectionId="done" lockedClaimType="MOULD" />);
    await waitFor(() => expect(ref.current?.isReady()).toBe(true));
    const lab = screen.getByLabelText("Laboratory");
    fireEvent.change(lab, { target: { value: "Northside Lab" } });
    await expect(act(() => ref.current!.persistAssessment())).rejects.toThrow(REASON);
    expect(posts("/mould-remediation")).toHaveLength(1);
    expect(lab).toHaveValue("Northside Lab");
  });
});
