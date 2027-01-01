<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Premium Visual & Motion Standard (HARD RULE — Phill McGurk, 2 Nov 2026)

This applies to every page a customer can see. It is enforced in CI by `check-visuals`; a PR that fails it is not done.

1. **No code-drawn graphics.** Zero TypeScript/CSS/SVG/canvas illustrations, decorative shapes, conic/radial gradient "art", clip-path shapes or placeholder images. UI icons come from a real icon set (lucide-react); logos are marked `data-pv-allow="logo"`.
2. **Real media only, in this order:** the client's own photos/video → licensed real stock (downloaded and self-hosted, never hot-linked) → Higgsfield photoreal images/video using the `cinematic-au-restoration` preset → Blender renders for products/equipment (offline turntables, never heavy runtime WebGL). Every file is listed in `media.manifest.json` with `source` (client|stock|generated|blender), `credit` and `alt`.
3. **Every marketing page uses the standard package** `@cleanexpo/premium-visuals`: `<PremiumHero>` with a muted, looping, lazy-loaded video (AV1 MP4 + WebM + H.264 MP4, poster required) or a real photo; at least one `<MotionSection>`; `<Carousel>` (Embla) for galleries, testimonials, services/courses; page transitions via `navigateWithTransition`/View Transitions; all motion honours `prefers-reduced-motion`. Start new pages from `scripts/premium-visuals/marketing-page.template.tsx.txt`.
4. **Premium type and layout:** Fraunces display + Manrope body + JetBrains Mono data via next/font (or the repo's approved brand system). No system/Inter/Roboto/Arial.
5. **Media budgets:** AVIF/WebP images ≤ 450 KB, videos ≤ 6 MB, no PNG/JPG > 80 KB, no .mov.
6. **Visibility pillars first:** Find → Crawl → Index → Ranking are set up before any SEO/AEO/GEO tactics.
7. **Process:** plan the page with the **SPM** skill (`/spm` — spec before build, include the media plan and prompt manifest), then pass the **SDA visual and commercial evidence gate** (`skills/visual-qa`, `sda_evidence_gate.py`: real Playwright screenshots at 390/768/1440, reduced-motion check, video frame review, named SDA rubric). Non-zero = HOLD.
8. Generate media with `npx generate-media --prompts media.prompts.json` (dry run by default; `--go` uses the existing Higgsfield plan; keys from env, never printed). Render 3D with `npx blender-render model.glb --id <id>`.

## Founder rulings, Phill McGurk, 14/12/2026

- **Standard edition.** Where the water damage standard is cited, it is AS-IICRC S500:2025. Never S500:2021.
- **Customer surfaces.** This does not override RA-8844 (Phill, 03/12/2026): no IICRC name or S500 designation is added to
  anything customers see. Until Phill rules on that conflict, only internal lines change edition.

## Founder rulings, Phill McGurk, 21/12/2026

- **Trial credits (R1).** "The free trial gives 10 report credits (not 50)." New sign-ups only. D-034.
- **Mark paid on every licence (R2).** "Every licence (A$99/month) can record a payment / mark an invoice paid (e.g. bank transfer) without the A$11 Payments add-on. The Payments add-on keeps online card payments only." D-035.
- **Water standard on customer pages (R3).** Customer-facing pages may name the water standard as "AS-IICRC S500:2025". This resolves the RA-8844 conflict above for the water standard. Use `CUSTOMER_WATER_STANDARD` / `customerStandardLabel()` from `lib/nir-standards-mapping.ts`, never a hand-typed year. Never S500:2021 on customer surfaces. D-036.
- **Reports, PDFs and AI prompts (R4).** Reports, PDFs and the AI's own prompts and instructions cite the water standard as AS-IICRC S500:2025 too, not S500:2021. Through the owner: `standardCite("S500")`, `standardLabel()`, `standardDesignation("S500")`, `WATER_STANDARD` in `lib/nir-standards-mapping.ts`; legacy stored references go through `normaliseWaterCitation()` / `rewriteLegacyWaterCitations()`. Cite, never quote. Guarded by `lib/__tests__/water-standard-everywhere.r4-r7.test.ts`. D-039.
- **Payments add-on (R5).** Keep selling the A$11 Payments add-on while online card payments are switched off; it is labelled "Coming soon" (`addonComingSoon()` / `ADDON_COMING_SOON_LABEL` in `lib/billing/addon-access.ts`). No change to price or purchase flow. D-038.
- **Trial hard limit (R6).** "The free trial is a hard limit of 10 reports, whatever AI key is used." A trial cannot create an 11th report, even on its own key. Overrides the 30/11/2026 trial full plan (D-030) for report credits only; paid plans unchanged. Enforced at `lib/report-limits.ts` (`deductCreditsAndTrackUsage`, `chargeDeferredReport`, `trialReportLimitRefusal`). D-037; the trial-only charge it introduced is replaced by R9 and R10.
- **New Zealand (R7).** NZ uses the same citation as AU: AS-IICRC S500:2025 everywhere. Overrides the rule that NZ cites the ANSI original, for the water standard (`hasAsAdoption("S500", "NZ")` is true). D-040. Mould in NZ: see R8.
- **New Zealand mould (R8).** NZ mould also cites the Australian adoption, AS-IICRC S520:2025, the same as AU. Through the owner (`hasAsAdoption` / `applicableStandard` / `standardLabel` / `reportStandardsFooterLine` in `lib/nir-standards-mapping.ts`): an NZ job names exactly what an AU job names. Guarded by `lib/__tests__/nz-mould-standard.r8.test.ts`, which also fails the build if code picks an S520 designation by country. D-041.
- **Paid plans count every report (R9).** On paid plans, reports started from the inspection form and reports created by integration imports count toward the 50-a-month allowance. One owner, `lib/report-limits.ts`, atomic (guarded `updateMany`). At the allowance: `monthlyReportLimitRefusal()` (code `MONTHLY_REPORT_LIMIT`, the add-on packs / plans page); an import stops and lists every job not imported. D-042.
- **Charge on report creation (R10).** A trial credit (or paid monthly slot) is used when the job's first report is actually created, not when a job is started from the inspection form with a client. The shell report carries `Report.reportChargePending`; `chargeDeferredReport()` takes the charge once, when the report is first generated or written. Credits already charged for abandoned jobs are not refunded automatically (decision open with Phill). D-043.

## Release sign-off

Before signing off a release, run /full-journey-audit from the skills library; standard LIVE AND PROVEN.
