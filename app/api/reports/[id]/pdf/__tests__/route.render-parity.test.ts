import { describe, it, expect, beforeEach, vi } from "vitest";

// RA-8773: the PDF route's rendering moved into one function that the bulk ZIP
// route also calls. The snapshots below were written by running this file on
// the code BEFORE the move (da40473e7). They pin, for one fixed report: the
// database read, what the generator is given, what the sketch and photo steps
// are given, and the reply. The move must not change any of them.
//
// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveReportFinancialReach: async () => ({
    ok: true,
    data: { AND: [{ OR: [{ userId: "reach-user" }] }] },
  }),
}));

const reportFindFirst = vi.fn();
const reportFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: {
      findFirst: (...a: unknown[]) => reportFindFirst(...a),
      findUnique: (...a: unknown[]) => reportFindUnique(...a),
    },
  },
}));

const generateIICRCReportPDF = vi.fn();
vi.mock("@/lib/generate-iicrc-report-pdf", () => ({
  generateIICRCReportPDF: (...a: unknown[]) => generateIICRCReportPDF(...a),
}));
const claimSketchesToFloors = vi.fn();
vi.mock("@/lib/reports/claim-sketch-floors", () => ({
  claimSketchesToFloors: (...a: unknown[]) => claimSketchesToFloors(...a),
}));
const appendSketchPages = vi.fn();
vi.mock("@/lib/reports/append-sketch-pages", () => ({
  appendSketchPages: (...a: unknown[]) => appendSketchPages(...a),
}));
const prepareReportPhotos = vi.fn();
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  photoOwnerFolders: () => ["folder-a", "folder-b"],
  prepareReportPhotos: (...a: unknown[]) => prepareReportPhotos(...a),
}));
const appendPhotoPages = vi.fn();
vi.mock("@/lib/reports/append-photo-pages", () => ({
  appendPhotoPages: (...a: unknown[]) => appendPhotoPages(...a),
}));

vi.mock("@/lib/portal-token", () => ({ verifyInsurerToken: vi.fn() }));
const applyRateLimit = vi.fn();
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...a: unknown[]) => applyRateLimit(...a),
  getClientIp: vi.fn().mockReturnValue("1.2.3.4"),
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { status: number; code: string; message: string }) =>
    new Response(JSON.stringify({ code: o.code, message: o.message }), {
      status: o.status,
    }),
  fromException: () => new Response("e", { status: 500 }),
}));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/reports/r1/pdf");
const ctx = { params: Promise.resolve({ id: "r1" }) };

const FIXED_REPORT = {
  id: "r1",
  reportNumber: "RPT 7/A",
  propertyAddress: "1 Test St",
  clientName: "Acme Pty Ltd",
  detailedReport: '  {"structured":true}',
  moistureReadings: '[{"location":"Hall","value":18}]',
  psychrometricReadings: '[{"rh":55}]',
  psychrometricAssessment: '{"grains":70}',
  equipmentSelection: '[{"id":"dehu-1"}]',
  scopeAreas: '[{"room":"Hall"}]',
  aiDraftAcknowledgedAt: null,
  user: {
    name: "Tess Tech",
    email: "tess@example.test",
    businessName: "Harbour Restorations",
    businessAddress: "1 Harbour St",
    businessABN: "11 111 111 111",
    role: "USER",
    organization: { logoUrl: "https://logo.test/a.png", primaryColor: "#123456" },
  },
  client: { name: "Client", email: null, phone: null, company: null },
  inspection: {
    id: "insp1",
    claimType: "WATER",
    mouldRemediationAssessment: { mouldConditionLevel: 2 },
    stormDamageAssessment: { windSpeedKmh: 90 },
    roomObservations: [{ roomLabel: "Hall", kind: "ODOUR" }],
    userId: "u9",
    workspaceId: "w9",
    user: { organizationId: "org9" },
    _count: { photos: 3, roomObservations: 4 },
    moistureReadings: [],
    claimSketches: [{ floorNumber: 0, floorLabel: "Ground" }],
    photos: [{ id: "p1", url: "https://img.test/p1.jpg" }],
  },
};

function calls() {
  return {
    findUnique: reportFindUnique.mock.calls,
    generator: generateIICRCReportPDF.mock.calls,
    sketchFloors: claimSketchesToFloors.mock.calls,
    appendSketch: appendSketchPages.mock.calls,
    preparePhotos: prepareReportPhotos.mock.calls,
    appendPhoto: appendPhotoPages.mock.calls,
    rateLimit: applyRateLimit.mock.calls.map((c) => c[1]),
  };
}

beforeEach(() => {
  for (const m of [
    getServerSession,
    reportFindFirst,
    reportFindUnique,
    generateIICRCReportPDF,
    claimSketchesToFloors,
    appendSketchPages,
    prepareReportPhotos,
    appendPhotoPages,
    applyRateLimit,
  ]) {
    m.mockReset();
  }
  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  reportFindFirst.mockResolvedValue({ id: "r1" });
  reportFindUnique.mockResolvedValue(FIXED_REPORT);
  applyRateLimit.mockResolvedValue(null);
  generateIICRCReportPDF.mockResolvedValue(new Uint8Array([1]));
  claimSketchesToFloors.mockResolvedValue([]);
  appendSketchPages.mockResolvedValue(new Uint8Array([1, 2]));
  prepareReportPhotos.mockResolvedValue({ photos: ["photo-a"], missing: 2 });
  appendPhotoPages.mockResolvedValue(new Uint8Array([37, 80, 68, 70, 9]));
});

describe("GET /api/reports/[id]/pdf: same output before and after RA-8773", () => {
  it("a fixed report: same read, same generator input, same reply", async () => {
    const res = await GET(req(), ctx);
    const body = Array.from(new Uint8Array(await res.arrayBuffer()));
    expect({
      status: res.status,
      contentType: res.headers.get("Content-Type"),
      disposition: res.headers.get("Content-Disposition"),
      cacheControl: res.headers.get("Cache-Control"),
      body,
    }).toMatchInlineSnapshot(`
      {
        "body": [
          37,
          80,
          68,
          70,
          9,
        ],
        "cacheControl": "no-store",
        "contentType": "application/pdf",
        "disposition": "attachment; filename="RestoreAssist-RPT-7-A.pdf"",
        "status": 200,
      }
    `);
    expect(calls()).toMatchInlineSnapshot(`
      {
        "appendPhoto": [
          [
            Uint8Array [
              1,
              2,
            ],
            [
              "photo-a",
            ],
            {
              "missingCount": 2,
              "propertyAddress": "1 Test St",
              "reportNumber": "RPT 7/A",
            },
          ],
        ],
        "appendSketch": [
          [
            Uint8Array [
              1,
            ],
            [],
            {
              "propertyAddress": "1 Test St",
              "reportNumber": "RPT 7/A",
            },
          ],
        ],
        "findUnique": [
          [
            {
              "include": {
                "client": {
                  "select": {
                    "company": true,
                    "email": true,
                    "name": true,
                    "phone": true,
                  },
                },
                "inspection": {
                  "select": {
                    "_count": {
                      "select": {
                        "moistureReadings": {
                          "where": {
                            "unit": {
                              "in": [
                                "WME",
                                "PERCENT_MC",
                                "%MC",
                                "% MC",
                                "MC",
                              ],
                              "mode": "insensitive",
                            },
                          },
                        },
                        "photos": true,
                        "roomObservations": true,
                      },
                    },
                    "claimSketches": {
                      "select": {
                        "evidencePins": {
                          "orderBy": {
                            "createdAt": "asc",
                          },
                          "select": {
                            "caption": true,
                            "id": true,
                            "inspectionPhotoId": true,
                            "nx": true,
                            "ny": true,
                            "sketchRoom": {
                              "select": {
                                "name": true,
                              },
                            },
                          },
                          "take": 1000,
                        },
                        "floorLabel": true,
                        "floorNumber": true,
                        "inspection": {
                          "select": {
                            "sketchUnderlayReferences": {
                              "select": {
                                "floorNumber": true,
                                "verificationJson": true,
                                "verifiedAt": true,
                              },
                            },
                          },
                        },
                        "moisturePoints": true,
                        "renderedPngUrl": true,
                        "sketchData": true,
                        "underlayReferences": {
                          "orderBy": {
                            "createdAt": "desc",
                          },
                          "select": {
                            "verificationJson": true,
                            "verifiedAt": true,
                          },
                          "take": 1,
                        },
                      },
                    },
                    "claimType": true,
                    "id": true,
                    "moistureReadings": {
                      "orderBy": {
                        "recordedAt": "asc",
                      },
                      "select": {
                        "createdAt": true,
                        "depth": true,
                        "isBaseline": true,
                        "isMonitoringPoint": true,
                        "location": true,
                        "moistureLevel": true,
                        "recordedAt": true,
                        "surfaceType": true,
                        "unit": true,
                      },
                      "where": {
                        "invalidatedAt": null,
                      },
                    },
                    "mouldRemediationAssessment": {
                      "select": {
                        "airSamplingRequired": true,
                        "clearanceCriterion": true,
                        "iepAssessmentRequired": true,
                        "labName": true,
                        "labReportReference": true,
                        "mouldConditionLevel": true,
                        "outdoorBaselineCount": true,
                        "samplingDate": true,
                        "sporeCountPostRemediation": true,
                        "sporeCountPreRemediation": true,
                        "sporeType": true,
                      },
                    },
                    "photos": {
                      "orderBy": {
                        "timestamp": "asc",
                      },
                      "select": {
                        "description": true,
                        "id": true,
                        "inspectionId": true,
                        "location": true,
                        "mimeType": true,
                        "roomType": true,
                        "thumbnailUrl": true,
                        "url": true,
                      },
                      "take": 500,
                    },
                    "roomObservations": {
                      "orderBy": {
                        "observedAt": "asc",
                      },
                      "select": {
                        "areaM2": true,
                        "basis": true,
                        "detail": true,
                        "kind": true,
                        "observedAt": true,
                        "odourDescriptor": true,
                        "odourIntensity": true,
                        "odourPattern": true,
                        "roomLabel": true,
                        "surface": true,
                      },
                      "take": 500,
                    },
                    "scopeItems": {
                      "orderBy": {
                        "createdAt": "asc",
                      },
                      "select": {
                        "description": true,
                        "quantity": true,
                        "unit": true,
                      },
                      "take": 1000,
                      "where": {
                        "isSelected": true,
                      },
                    },
                    "stormDamageAssessment": {
                      "select": {
                        "asbestosRiskFlag": true,
                        "bomEventReference": true,
                        "damagePenetration": true,
                        "emergencyTarpingCompleted": true,
                        "emergencyTarpingM2": true,
                        "emergencyTarpingTimestamp": true,
                        "engineerClearanceRequired": true,
                        "eventTimestamp": true,
                        "eventType": true,
                        "roofDamageAreaM2": true,
                        "roofMaterialType": true,
                        "waterCategory": true,
                        "waterIngressPoints": true,
                        "windSpeedKmh": true,
                      },
                    },
                  },
                },
                "user": {
                  "select": {
                    "businessABN": true,
                    "businessAddress": true,
                    "businessName": true,
                    "email": true,
                    "name": true,
                    "organization": {
                      "select": {
                        "logoUrl": true,
                        "owner": {
                          "select": {
                            "businessABN": true,
                            "businessAddress": true,
                            "businessEmail": true,
                            "businessLogo": true,
                            "businessName": true,
                            "businessPhone": true,
                          },
                        },
                        "primaryColor": true,
                        "timezone": true,
                      },
                    },
                    "organizationLeftAt": true,
                    "organizationLeftId": true,
                    "role": true,
                  },
                },
              },
              "where": {
                "id": "r1",
              },
            },
          ],
        ],
        "generator": [
          [
            {
              "aiDraftAcknowledgedAt": null,
              "claimType": "WATER",
              "client": {
                "company": null,
                "email": null,
                "name": "Client",
                "phone": null,
              },
              "clientName": "Acme Pty Ltd",
              "detailedReport": null,
              "equipmentSelection": "[{"id":"dehu-1"}]",
              "id": "r1",
              "inspection": {
                "_count": {
                  "photos": 3,
                  "roomObservations": 4,
                },
                "claimSketches": [
                  {
                    "floorLabel": "Ground",
                    "floorNumber": 0,
                  },
                ],
                "claimType": "WATER",
                "id": "insp1",
                "moistureReadings": [],
                "mouldRemediationAssessment": {
                  "mouldConditionLevel": 2,
                },
                "photos": [
                  {
                    "id": "p1",
                    "url": "https://img.test/p1.jpg",
                  },
                ],
                "roomObservations": [
                  {
                    "kind": "ODOUR",
                    "roomLabel": "Hall",
                  },
                ],
                "stormDamageAssessment": {
                  "windSpeedKmh": 90,
                },
                "user": {
                  "organizationId": "org9",
                },
                "userId": "u9",
                "workspaceId": "w9",
              },
              "moistureReadings": [
                {
                  "location": "Hall",
                  "value": 18,
                },
              ],
              "moistureScaleNamed": false,
              "mouldAssessment": {
                "mouldConditionLevel": 2,
              },
              "propertyAddress": "1 Test St",
              "psychrometricAssessment": {
                "grains": 70,
              },
              "psychrometricReadings": [
                {
                  "rh": 55,
                },
              ],
              "reportNumber": "RPT 7/A",
              "roomObservations": [
                {
                  "kind": "ODOUR",
                  "roomLabel": "Hall",
                },
              ],
              "roomObservationsOmitted": 3,
              "scopeAreas": [
                {
                  "room": "Hall",
                },
              ],
              "stormAssessment": {
                "windSpeedKmh": 90,
              },
              "user": {
                "businessABN": "11 111 111 111",
                "businessAddress": "1 Harbour St",
                "businessEmail": null,
                "businessLogo": null,
                "businessName": "Harbour Restorations",
                "businessPhone": null,
                "email": "tess@example.test",
                "name": "Tess Tech",
                "organization": {
                  "logoUrl": "https://logo.test/a.png",
                  "primaryColor": "#123456",
                },
                "role": "USER",
              },
            },
            {
              "showAiDraftWatermark": true,
              "theme": {
                "logoUrl": "https://logo.test/a.png",
                "primaryColor": "#123456",
              },
              "timeZone": undefined,
            },
          ],
        ],
        "preparePhotos": [
          [
            [
              {
                "id": "p1",
                "url": "https://img.test/p1.jpg",
              },
            ],
            {
              "evidenceLabelsByPhotoId": Map {},
              "inspectionId": "insp1",
              "reportId": "r1",
              "totalCount": 3,
            },
          ],
        ],
        "rateLimit": [
          {
            "key": "u1",
            "maxRequests": 10,
            "prefix": "pdf",
            "windowMs": 300000,
          },
        ],
        "sketchFloors": [
          [
            [
              {
                "floorLabel": "Ground",
                "floorNumber": 0,
              },
            ],
            {
              "inspectionId": "insp1",
            },
          ],
        ],
      }
    `);
  });

  it("tells the PDF when any reading, withdrawn or not, named its meter scale (RA-9363)", async () => {
    const { inspection } = FIXED_REPORT;
    reportFindUnique.mockResolvedValue({
      ...FIXED_REPORT, inspection: { ...inspection, _count: { ...inspection._count, moistureReadings: 1 } },
    });
    await GET(req(), ctx);
    expect(generateIICRCReportPDF.mock.calls[0][0].moistureScaleNamed).toBe(true);
  });

  it("a report that no longer exists: 404, nothing is rendered", async () => {
    reportFindUnique.mockResolvedValue(null);
    const res = await GET(req(), ctx);
    expect({ status: res.status, body: await res.text() }).toMatchInlineSnapshot(`
      {
        "body": "{"code":"NOT_FOUND","message":"Report not found"}",
        "status": 404,
      }
    `);
    expect(generateIICRCReportPDF).not.toHaveBeenCalled();
  });

  it("a PDF over 60 MB: 413 with the same message", async () => {
    appendPhotoPages.mockResolvedValue({ length: 60 * 1024 * 1024 + 1 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await GET(req(), ctx);
    expect({ status: res.status, body: await res.text() }).toMatchInlineSnapshot(`
      {
        "body": "{"code":"VALIDATION","message":"This report is too large to generate inline. Please reduce the number of embedded photos and try again."}",
        "status": 413,
      }
    `);
    expect(warn.mock.calls).toMatchInlineSnapshot(`
      [
        [
          "[reports/pdf] PDF too large (60 MB) for report r1",
        ],
      ]
    `);
    warn.mockRestore();
  });

  it("exactly 60 MB is still served", async () => {
    appendPhotoPages.mockResolvedValue({ length: 60 * 1024 * 1024 });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
  });
});
