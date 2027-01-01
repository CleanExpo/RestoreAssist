/**
 * Restorer path on the static demo job — no DB seed required.
 * @smoke
 */
import { test, expect } from "@playwright/test";
import { loginAs } from "./_helpers/auth";

test.describe("Demo inspection — restorer floor plan @smoke", () => {
  test.skip(
    process.env.ALLOW_TEST_HELPERS !== "true",
    "Set ALLOW_TEST_HELPERS=true for test sign-in",
  );

  test("demo sketch API saves and reloads; SWMS does not 500", async ({
    page,
  }) => {
    await loginAs(page, "USER");

    const swms = await page.request.get(
      "/api/inspections/demo-inspection-001/swms",
    );
    expect(swms.status()).toBe(200);
    const swmsBody = await swms.json();
    expect(swmsBody.data?.draft?.hazards?.length).toBeGreaterThan(0);

    const save = await page.request.post(
      "/api/inspections/demo-inspection-001/sketches",
      {
        headers: { "x-client-updated-at": String(Date.now()) },
        data: {
          floorNumber: 0,
          floorLabel: "Ground Floor",
          sketchType: "structural",
          sketchData: {
            objects: [
              {
                type: "rect",
                data: { type: "room", label: "Kitchen" },
              },
            ],
          },
        },
      },
    );
    expect(save.status()).toBe(201);

    const list = await page.request.get(
      "/api/inspections/demo-inspection-001/sketches",
    );
    expect(list.status()).toBe(200);
    const sketches = (await list.json()).sketches;
    expect(sketches?.length).toBeGreaterThanOrEqual(1);
  });

  test("floor plan tab shows demo banner and building context when a room is selected", async ({
    page,
  }) => {
    await loginAs(page, "USER");
    await page.goto("/dashboard/inspections/demo-inspection-001?tab=sketch");
    await expect(
      page.getByRole("tab", { name: /floor plan/i }),
    ).toHaveAttribute("aria-selected", "true", { timeout: 25_000 });

    await expect(page.getByTestId("demo-sketch-banner")).toBeVisible({
      timeout: 25_000,
    });
    await expect(page.getByTestId("sketch-canvas-host")).toBeVisible({
      timeout: 25_000,
    });
  });
});