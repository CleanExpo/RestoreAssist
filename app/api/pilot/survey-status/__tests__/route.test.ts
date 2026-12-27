import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const count = vi.hoisted(() => vi.fn());
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "user-1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: { pilotObservation: { count } } }));

import { GET } from "../route";

it("does not ask again once the survey was answered or closed", async () => {
  count.mockResolvedValue(1);
  const res = await GET(new NextRequest("http://localhost/api/pilot/survey-status"));
  expect((await res.json()).hasResponded).toBe(true);
  expect(count.mock.calls[0][0].where).toEqual({
    claimId: "CLAIM-005",
    observationType: { in: ["technician_survey", "technician_survey_dismissed"] },
    recordedByUserId: "user-1",
  });
});
