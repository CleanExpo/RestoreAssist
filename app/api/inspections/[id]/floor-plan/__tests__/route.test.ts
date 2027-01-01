import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  assertInspectionAssignedWrite: vi.fn(),
  inspectionFindFirst: vi.fn(),
  uploadToCloudinary: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: mocks.getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionAssignedWrite: mocks.assertInspectionAssignedWrite,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findFirst: mocks.inspectionFindFirst } },
}));
vi.mock("@/lib/cloudinary", () => ({ uploadToCloudinary: mocks.uploadToCloudinary }));

import { POST } from "../route";

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A request whose formData() yields one file, without building a real 21 MB body. */
function uploadRequest(file: File) {
  const req = new NextRequest("http://localhost/api/inspections/i1/floor-plan", {
    method: "POST",
  });
  const form = new FormData();
  form.set("file", file);
  vi.spyOn(req, "formData").mockResolvedValue(form);
  return req;
}

function fileOfSize(bytes: number): File {
  const file = new File([new Uint8Array(PNG_HEADER)], "plan.png", { type: "image/png" });
  Object.defineProperty(file, "size", { value: bytes });
  vi.spyOn(file, "arrayBuffer");
  return file;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getServerSession.mockResolvedValue({ user: { id: "u1" } });
  mocks.assertInspectionAssignedWrite.mockResolvedValue({
    ok: true,
    data: { inspectionManyWhere: { id: "i1" } },
  });
  mocks.inspectionFindFirst.mockResolvedValue({ id: "i1" });
  mocks.uploadToCloudinary.mockResolvedValue({ secure_url: "https://img/x.png", public_id: "x" });
});

describe("POST /api/inspections/[id]/floor-plan — size cap", () => {
  it("refuses a file over 20 MB with 413, before reading it into memory", async () => {
    const file = fileOfSize(21 * 1024 * 1024);
    const res = await POST(uploadRequest(file), { params: Promise.resolve({ id: "i1" }) });
    expect(res.status).toBe(413);
    expect(file.arrayBuffer).not.toHaveBeenCalled();
    expect(mocks.uploadToCloudinary).not.toHaveBeenCalled();
  });

  it("still reads a plan within the cap", async () => {
    const file = fileOfSize(2 * 1024 * 1024);
    await POST(uploadRequest(file), { params: Promise.resolve({ id: "i1" }) });
    expect(file.arrayBuffer).toHaveBeenCalled();
  });
});
