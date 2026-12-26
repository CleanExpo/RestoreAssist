/**
 * RA-7968 recorded walk, job-flow steps 4 and 9, and the technician's side of step 10.
 *
 *   WALKTHROUGH_DIR=<existing folder> WALK_CDN_PORT=<port> \
 *   npx playwright test -c e2e/walkthrough/walkthrough.config.ts --project=finished-job
 *
 * Every person, job, reading and photo is made on the product's own screens. Nothing is
 * written to the database by this file.
 *
 * The server does not refuse captures on a finished job yet (that is the next release), so
 * the refusal is stubbed in the browser: while `finished` is true, a POST to this job's
 * moisture or photos route is answered with the exact status, code and message the server
 * will use. The job itself is NOT closed. Every step that uses the stub says so.
 *
 * WALK_CDN_PORT is the local photo-storage stand-in the server under test uploads to.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { devices, expect, test, type Locator, type Page } from "@playwright/test";
import {
  FINISHED_JOB_CODE,
  FINISHED_JOB_KEPT_ON_DEVICE,
  FINISHED_JOB_STATUS,
} from "../../lib/inspections/finished-job";
import { generateValidAbn } from "../helpers/abn";
import { BASE_URL, setOffline, step, walkthroughEmail, watch } from "./recorder";

const T = 30_000;
const CDN_PORT = Number(process.env.WALK_CDN_PORT);
const REFUSAL = "This job is finished.";

/** Answer the app's photo delivery addresses from the local stand-in. */
async function serveLocalPhotos(page: Page): Promise<void> {
  await page.route(/^https?:\/\/res\.cloudinary\.com\//, async (route) => {
    const { pathname } = new URL(route.request().url());
    if (!pathname.startsWith("/localcloud/")) return route.abort("blockedbyclient");
    const r = await fetch(`http://localhost:${CDN_PORT}/deliver?path=${encodeURIComponent(pathname)}`);
    await route.fulfill({
      status: r.status,
      contentType: r.headers.get("content-type") ?? "application/octet-stream",
      body: Buffer.from(await r.arrayBuffer()),
    });
  });
}

/** A real JPEG with a readable label, drawn by the browser. */
async function labelledJpeg(page: Page, label: string): Promise<Buffer> {
  const p = await page.context().browser()!.newPage({ viewport: { width: 1024, height: 768 } });
  try {
    await p.setContent(
      `<body style="margin:0;background:#dde3ea;font:48px sans-serif;display:grid;place-items:center;height:100vh"><div>${label}<br>${Date.now()}</div></body>`,
    );
    return await p.screenshot({ type: "jpeg", quality: 80 });
  } finally {
    await p.close();
  }
}

/**
 * Business details and pricing stay required when setup is skipped (#2903). The server under
 * test has no business register key, so the page asks for the name and state by hand.
 */
async function enterRequiredSetup(page: Page): Promise<void> {
  const next = page.getByRole("button", { name: /^next/i });
  const type = async (field: Locator, value: string, path: string) => {
    await field.fill(value, { timeout: T });
    await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "PATCH" && r.ok(), { timeout: T }),
      field.blur(),
    ]);
  };
  await next.click();
  await page.locator("#abn").fill(generateValidAbn());
  await page.getByRole("button", { name: "Start setup" }).click();
  await type(page.getByPlaceholder("Legal name", { exact: true }), "Walk Office Restorations Pty Ltd", "/api/setup/state");
  await type(page.getByPlaceholder(/^State/), "QLD", "/api/setup/state");
  await next.click();
  await expect(page.getByRole("heading", { name: "Branding" }).first()).toBeVisible({ timeout: T });
  await next.click();
  await type(page.getByLabel("Master tech", { exact: true }), "125", "/api/setup/pricing");
  await type(page.getByLabel("Admin fee", { exact: true }), "250", "/api/setup/pricing");
}

/** The first-visit tour is a modal; close it the way a person would, if shown. */
async function skipTour(page: Page): Promise<void> {
  const skip = page.getByRole("button", { name: /skip tour/i });
  if (await skip.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) {
    await skip.click();
    await skip.waitFor({ state: "hidden", timeout: T });
  }
}

test("RA-7968: captures refused on a finished job stay with the technician", async ({ page: office, browser }) => {
  if (!CDN_PORT) throw new Error("WALK_CDN_PORT is not set");
  const run = randomBytes(3).toString("hex");
  const techContext = await browser.newContext({
    ...devices["Pixel 7"],
    baseURL: BASE_URL,
    geolocation: { latitude: -27.4698, longitude: 153.0251 },
    permissions: ["geolocation"],
    acceptDownloads: true,
  });
  const tech = await techContext.newPage();
  for (const p of [office, tech]) {
    await watch(p);
    await serveLocalPhotos(p);
  }

  const technician = `Walk Technician ${run}`;
  let invite = "";
  let job = "";
  let finished = false;
  let stubbed = 0;
  // Registered after watch(), so it is asked first; anything it does not answer goes on
  // to the recorder's own guard.
  await tech.route(/\/api\/inspections\/[^/]+\/(moisture|photos)$/, async (route) => {
    if (!finished || route.request().method() !== "POST") return route.fallback();
    stubbed += 1;
    await route.fulfill({
      status: FINISHED_JOB_STATUS,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: FINISHED_JOB_CODE, message: REFUSAL, eventId: "walk" } }),
    });
  });

  /** One recorded step; the walk stops at the first one that does not pass. */
  const must = async (page: Page, id: string, title: string, body: () => Promise<string>) => {
    const r = await step(page, id, title, async () => {
      const note = await body();
      await page.waitForLoadState("networkidle");
      return { outcome: "PASS", note };
    });
    expect(r.outcome, `${id} ${title}: ${r.note}`).toBe("PASS");
  };

  const saved = (part: string) =>
    tech.waitForResponse((r) => r.url().endsWith(`/api/inspections/${job}/${part}`) && r.request().method() === "POST", { timeout: 60_000 });
  const openField = async (tab: RegExp) => {
    await tech.goto(`/dashboard/inspections/${job}/field`);
    await tech.waitForLoadState("networkidle");
    await skipTour(tech);
    await tech.getByRole("button", { name: tab }).first().click();
  };
  const enterReading = async (location: string, value: string) => {
    await tech.getByRole("button", { name: location, exact: true }).click();
    for (const key of value) await tech.getByRole("button", { name: key, exact: true }).click();
  };
  const save = () => tech.getByRole("button", { name: "Save Reading" }).click();
  const choosePhoto = async (name: string) =>
    tech.getByLabel("Choose inspection photos").first().setInputFiles({
      name: `${name}.jpg`,
      mimeType: "image/jpeg",
      buffer: await labelledJpeg(tech, name),
    });
  const panel = () => tech.getByRole("region", { name: "Saved on this device" });
  const openPhotos = async () => {
    await tech.goto(`/dashboard/inspections/${job}/photos`);
    await tech.waitForLoadState("networkidle");
    await skipTour(tech);
  };
  const openJob = async (page: Page) => {
    await page.goto(`/dashboard/inspections/${job}`);
    await page.waitForLoadState("networkidle");
    await skipTour(page);
  };
  const visits = () => tech.getByTestId("site-visit-panel");
  const visitSaved = () =>
    tech.waitForResponse((r) => r.url().includes("/visits") && r.request().method() !== "GET", { timeout: T });

  await must(office, "S1", "Office signs up and reaches the dashboard", async () => {
    const password = `Wt-${randomUUID()}`;
    await office.goto("/signup");
    await office.waitForLoadState("networkidle");
    await office.locator("#name").fill("Walk Office Owner");
    await office.locator("#email").fill(walkthroughEmail(`ra7968-office-${run}`));
    await office.locator("#password").fill(password);
    await office.locator("#confirmPassword").fill(password);
    await office.getByRole("checkbox", { name: /i agree/i }).check();
    await office.getByRole("button", { name: /create account/i }).click();
    await office.waitForURL(/\/setup/, { timeout: T });
    await office.waitForLoadState("networkidle");
    await enterRequiredSetup(office);
    await office.getByRole("button", { name: /skip setup for now/i }).click({ timeout: T });
    await office.waitForURL(/\/dashboard/, { timeout: T });
    await skipTour(office);
    return "account made on /signup; business details and two rates typed into setup, the rest skipped";
  });

  await must(office, "S2", "Office invites a technician", async () => {
    await office.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await office.goto("/dashboard/team");
    await office.waitForLoadState("networkidle");
    await skipTour(office);
    await office.getByRole("button", { name: "Invite Member" }).click();
    const inviteForm = office.locator("form").filter({ has: office.getByRole("button", { name: "Send Invitation" }) });
    await inviteForm.locator('input[type="email"]').fill(walkthroughEmail(`ra7968-tech-${run}`));
    await office.getByRole("button", { name: "Send Invitation" }).click();
    const copy = office.getByRole("button", { name: /copy link/i }).first();
    await copy.waitFor({ timeout: T });
    await copy.click();
    invite = new URL(await office.evaluate(() => navigator.clipboard.readText())).pathname;
    expect(invite).toMatch(/^\/invite\/[^/]+$/);
    return "invite link taken with the Copy Link button";
  });

  await must(tech, "S3", "Technician accepts the invite with their own login", async () => {
    await tech.goto(invite);
    await tech.waitForLoadState("networkidle");
    await tech.getByLabel("Your name").fill(technician);
    await tech.getByLabel("Mobile (used for SMS reminders)").fill("0412345678");
    await tech.locator("#password").fill(`Wt-${randomUUID()}`);
    await tech.locator("#headshot").setInputFiles({ name: "headshot.jpg", mimeType: "image/jpeg", buffer: await labelledJpeg(tech, "headshot") });
    await tech.locator('img[alt="Headshot preview"]').waitFor({ timeout: T });
    await tech.getByRole("button", { name: "Continue →" }).click();
    await tech.locator("#terms").click();
    await tech.locator("#cocoa").click();
    await tech.getByRole("button", { name: /^Join/ }).click();
    await tech.waitForURL((u) => !u.pathname.startsWith("/invite/"), { timeout: 60_000 });
    await skipTour(tech);
    return `signed in at ${new URL(tech.url()).pathname}`;
  });

  await must(office, "S4", "Office logs a water job and assigns the technician", async () => {
    await office.goto("/dashboard/inspections/intake");
    await office.waitForLoadState("networkidle");
    await skipTour(office);
    await office.locator("#propertyAddress").fill(`${run} Walk Street, Brisbane City QLD`);
    await office.locator("#propertyPostcode").fill("4000");
    await office.locator("#clientType").selectOption("CLIENT");
    await office.locator("#claimType").selectOption("WATER");
    await office.getByRole("button", { name: "Save job" }).click();
    const open = office.getByRole("link", { name: /^Open job / });
    await open.waitFor({ timeout: T });
    job = (await open.getAttribute("href"))!.split("/").pop()!;
    await openJob(office);
    await office.getByLabel("Assigned technician").selectOption({ label: technician }, { timeout: T });
    await office.getByText("Technician assigned").first().waitFor({ timeout: T });
    return "job logged on the intake screen and assigned on the job page";
  });

  await must(tech, "S5", "Step 4: technician starts the visit, saves a reading and a photo", async () => {
    await openField(/^Visit$/);
    let wait = visitSaved();
    await visits().getByRole("button", { name: "Start visit" }).click();
    expect((await wait).ok(), "visit started").toBe(true);
    await openField(/^Moisture/);
    await enterReading("Wall - bathroom", "38");
    wait = saved("moisture");
    await save();
    expect((await wait).ok(), "reading saved").toBe(true);
    await tech.getByText("Saved: Wall - bathroom 38%").waitFor({ timeout: T });
    await openPhotos();
    wait = saved("photos");
    await choosePhoto("front of property");
    expect((await wait).ok(), "photo saved").toBe(true);
    await tech.getByText("Uploading and verifying", { exact: false }).waitFor({ state: "hidden", timeout: T });
    await expect(panel()).toHaveCount(0);
    return "visit 1 started; reading 38% and one photo saved to the job; nothing left on the device";
  });

  await must(tech, "S6", "Step 9: technician returns, opens visit 2 and saves the daily reading", async () => {
    await openField(/^Visit$/);
    await visits().getByText("Owner", { exact: true }).click();
    const tile = visits().locator('label:has(input[name="frontPhotoId"])').first();
    let wait = visitSaved();
    await tile.click();
    expect((await wait).ok(), "front photo").toBe(true);
    wait = visitSaved();
    await visits().locator('label:has(input[name="equipmentOutcome"])').first().click();
    expect((await wait).ok(), "equipment").toBe(true);
    wait = visitSaved();
    await visits().getByRole("button", { name: "Set departure time to now" }).click();
    expect((await wait).ok(), "departure").toBe(true);
    await visits().getByRole("button", { name: "Submit visit 1" }).click();
    await visits().getByRole("button", { name: "Start visit 2" }).click({ timeout: T });
    await visits().getByRole("heading", { name: "Visit 2" }).waitFor({ timeout: T });
    await openField(/^Moisture/);
    await enterReading("Wall - bathroom", "24");
    wait = saved("moisture");
    await save();
    expect((await wait).ok(), "daily reading").toBe(true);
    return "visit 1 submitted, visit 2 started, daily reading 24% saved";
  });

  await must(tech, "S7", "Finished job (stubbed 423): a reading is refused and stays on screen", async () => {
    finished = true;
    await openField(/^Moisture/);
    await enterReading("Floor - lounge", "19");
    const wait = saved("moisture");
    await save();
    const reply = await wait;
    expect([reply.status(), (await reply.json()).error.code]).toEqual([FINISHED_JOB_STATUS, FINISHED_JOB_CODE]);
    await tech.getByText(REFUSAL, { exact: true }).waitFor({ timeout: T });
    // The number is still there, so Save Reading can be pressed again.
    await expect(tech.getByText(/^19%$/).first()).toBeVisible();
    await expect(tech.getByRole("button", { name: "Save Reading" })).toBeEnabled();
    await expect(tech.getByText(/^Saved: Floor - lounge/)).toHaveCount(0);
    return `stubbed ${FINISHED_JOB_STATUS} ${FINISHED_JOB_CODE}: the screen says "${REFUSAL}", keeps 19% and does not claim it was saved`;
  });

  await must(tech, "S8", "Finished job (stubbed 423): a photo is refused and kept on the device", async () => {
    await openPhotos();
    const wait = saved("photos");
    await choosePhoto("after close");
    expect((await wait).status()).toBe(FINISHED_JOB_STATUS);
    await expect(panel()).toContainText("after close.jpg", { timeout: T });
    await expect(panel()).toContainText(FINISHED_JOB_KEPT_ON_DEVICE);
    await expect(panel().getByRole("button", { name: "Retry upload" })).toBeEnabled();
    const [backup] = await Promise.all([
      tech.waitForEvent("download", { timeout: T }),
      panel().getByRole("button", { name: "Save backup" }).click(),
    ]);
    return `kept in "Saved on this device" with the reason, Retry and Save backup; backup saved as ${backup.suggestedFilename()}`;
  });

  await must(tech, "S9", "A reading taken offline, then sent after the job was finished (stubbed 423)", async () => {
    await openField(/^Moisture/);
    await setOffline(techContext, true);
    await enterReading("Subfloor", "31");
    await save();
    await tech.getByText("Saved on this device — will sync").waitFor({ timeout: T });
    const wait = saved("moisture");
    await setOffline(techContext, false);
    expect((await wait).status(), "replay").toBe(FINISHED_JOB_STATUS);
    await openJob(tech);
    await expect(panel()).toContainText("Moisture reading: Subfloor, 31%", { timeout: T });
    await expect(panel()).toContainText("after close.jpg");
    const seen = stubbed;
    // A refused capture must not keep sending itself: a reload and a wait send nothing.
    await tech.reload();
    await expect(panel()).toContainText("Moisture reading: Subfloor, 31%", { timeout: T });
    await tech.waitForTimeout(10_000);
    expect(stubbed, "sends after the refusal").toBe(seen);
    await panel().scrollIntoViewIfNeeded();
    return "the queued reading was refused once, is listed on the job page with the photo, and was not sent again after a reload and ten seconds";
  });

  await must(office, "S10", "Office opens the job: only the accepted captures are on it", async () => {
    await openJob(office);
    await office.getByRole("tab", { name: /^Moisture(?! Map)/ }).or(office.getByRole("button", { name: /^Moisture(?! Map)/ })).first().click();
    await office.getByText("38%").first().waitFor({ timeout: T });
    await expect(office.getByText("24%").first()).toBeVisible();
    await expect(office.getByText("31%")).toHaveCount(0);
    await expect(office.getByText("19%")).toHaveCount(0);
    return "readings 38% and 24% are on the job; the refused 19% and 31% are not";
  });

  await must(tech, "S11", "Job reopened (stub off): Retry sends the photo and the reading", async () => {
    finished = false;
    await openJob(tech);
    let wait = saved("photos");
    await panel().getByRole("button", { name: "Retry upload" }).click();
    expect((await wait).ok(), "photo retry").toBe(true);
    await expect(panel()).not.toContainText("after close.jpg", { timeout: T });
    wait = saved("moisture");
    await panel().getByRole("button", { name: "Retry reading" }).click();
    expect((await wait).ok(), "reading retry").toBe(true);
    await expect(panel()).toHaveCount(0, { timeout: T });
    return "both were accepted and nothing is left on the device";
  });

  await must(office, "S12", "Office sees the retried reading and both photos on the job", async () => {
    await openJob(office);
    await office.getByRole("tab", { name: /^Moisture(?! Map)/ }).or(office.getByRole("button", { name: /^Moisture(?! Map)/ })).first().click();
    await office.getByText("31%").first().waitFor({ timeout: T });
    const list = await office.request.get(`/api/inspections/${job}/photos`);
    expect((await list.json()).photos).toHaveLength(2);
    return "reading 31% is on the job; the job holds exactly two photos, so the retry made no duplicate";
  });

  await techContext.close();
});
