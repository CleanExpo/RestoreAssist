# RestoreAssist platform audit, 14 December 2026 (report only)

## Scope and method

- **Run type:** report only. No code, data, settings, credentials or deployments were changed.
  Nothing was merged or pushed.
- **Code read:** local `main` at `b0f85cf30`. That is remote `main` (`de83e72e3`) plus 14 local
  floor plan commits not yet pushed. Every file and line cited below is from that tree.
- **How:** the 607 API routes were scanned for authentication. The Prisma schema (239 models)
  was read for how a job's data is stored. The ten-step job flow in `.claude/JOB-FLOW-WALK.md`
  (the founder's definition of "the job works") was traced through code. Every High or
  Critical finding in the two earlier audits was rechecked against today's code:
  `docs/audits/2026-10-06-role-walkthroughs.md` and
  `docs/audits/journey-audit-2026-11-05.md`.
- **Not done, and why:**
  - No live walk while signed in. No local database was running, and RA-7228 bars an agent
    from entering test accounts on the live site.
  - Findings about what a person sees on screen are therefore inferred from code, and each
    is labelled "confirm in a walk".
  - The ten-step walk on a local walk database (RA-8946) is the way to confirm them.
- **Research:** standards, regulators and competitor claims were checked against published
  sources (listed at the end). Competitor claims come from vendors' own pages unless noted.

Severity:

| Level | Meaning |
| --- | --- |
| **P0** | Production blocker: money, legality, or a step of the job flow that cannot be done |
| **P1** | High: a real business or functional failure with a workaround, or a compliance risk |
| **P2** | Important product and UX improvement, or engineering risk |
| **P3** | Future enhancement |

---

## 1. Overall assessment

RestoreAssist is broad and deep. Few products in this market cover so much in one job record:

- intake, scheduling and site visits;
- room-by-room capture;
- water Category and Class;
- psychrometrics and drying goals;
- LiDAR and auto-built floor plans;
- WHS and asbestos gates by state;
- contents, SWMS, authority forms;
- reports, a client portal, an insurer portal;
- quotes, invoices, Stripe billing, Xero;
- bring-your-own-key AI.

The engineering culture is unusually disciplined: 2,302 test files, 35 CI workflows, a written
decision log (D-001 to D-033), owner gates, and audits that are followed up.

**The weakness is not missing features. It is that the same thing is stored in several places,
and the places disagree.** Most of the serious findings below trace back to three splits:

1. **Two job records.** A job is either an `Inspection` (65 models hang off it) or a `Report`
   (20 models hang off it). The navigation's highlighted action, "Make a Report", starts the
   `Report` flow (`app/dashboard/nav-config.ts:80-85`). "My Jobs" lists `Inspection`s. Two
   5,000-line intake forms serve the two paths.
2. **Two business identities.** Reports are headed from the organisation owner
   (`lib/reports/workspace-business.ts`). Invoices are headed from whichever staff member
   created them (`app/api/invoices/[id]/pdf/route.ts:66-95`).
3. **"Creator owns it" left over from single-user days.** Numbering and some writes are still
   keyed to the user who created the record, not to the business.

Fix those three and a large share of the open findings close together. The product's next
leap is not more modules. It is **one job, one source for each kind of evidence, one business
identity**, which is also what insurers and auditors reward.

**Status of earlier audits.** Much has been fixed since November. These were confirmed closed
in today's code:

- Report sending now refuses when required field evidence is missing
  (`app/api/reports/[id]/send/route.ts:145`, RA-8184 S5-1).
- Public invoices no longer serve internal notes (`app/api/invoices/public/[token]/route.ts:34`).
- `/offline` and `/subscribe` now exist.
- Readiness now reports "unavailable" instead of 0 blockers when its read fails
  (`app/api/inspections/[id]/comms-readiness/route.ts:115-119`).
- The assigned technician can now write environmental readings, affected areas and scope items.
- Pricing-configuration writes re-check the role (RA-8602, RA-9101).

The findings below are those **still open today**, plus new ones.

---

## 2. Critical findings (P0)

### P0-1. A technician cannot sign off a job the office created (decision needed, D-028)
- **Module:** job flow steps 4 and 6 (field capture and completion).
- **Evidence:**
  - `app/api/inspections/[id]/sign/route.ts:81-88` updates only
    `where: { id, userId: userId }`, so only the job's creator can sign.
  - Step 2 of the job flow has the **office** create the job, and step 3 allocates a
    **technician**. That technician's sign-off matches no row.
  - The not-found check at line 114 has the same creator-only filter, so the technician gets
    a 404 "Inspection not found".
  - `app/api/inspections/[id]/generate-scope/route.ts:159` has the same creator-only filter.
- **Correction (14/12/2026, after implementation was attempted):** this is a **recorded
  decision**, not a missed fix. Phill's D-028 static guard
  (`app/api/inspections/[id]/__tests__/field-data-write-gate.test.ts`, `OWNER_ONLY_FILES`)
  keeps `sign/route.ts` owner-only as "lifecycle", and `generate-scope/route.ts` owner-only
  because the AI call spends the caller's key and subscription: "spending the owner's key is a
  cost decision D-028 does not make". A change admitting the technician was written, failed
  that guard, and was reverted.
- **Why it still matters:** the flow says the office creates the job and the technician
  completes it on site. Today the office must sign on the technician's behalf, so the record of
  who signed names the office user.
- **Decision for Phill:** (a) keep both owner-only and record that the office signs; (b) let
  the assigned technician sign (lifecycle), keeping scope generation owner-only; or (c) also
  let the technician generate scope on the owner's key and plan. Then update `OWNER_ONLY_FILES`
  to match before any route change.

### P0-2. Credit-note numbers collide across businesses
- **Module:** invoicing, credit notes.
- **Evidence:**
  - `app/api/invoices/credit-notes/route.ts:145-149` counts credit notes
    `where: { userId }` and formats `CN-${year}-${count+1}`.
  - `prisma/schema.prisma:5405` makes `creditNoteNumber` `@unique` across the whole platform.
- **Why it matters:** once one business has issued `CN-2026-0001`, the first credit note of
  every other business, and of every other user in the same business, produces the same
  number and fails with a uniqueness error. A refund or correction cannot be issued.
  - Open since the October audit (#6).
- **Fix:** number per organisation inside a transaction, as the job numbers already do
  (`OrganizationJobSequence`, `schema.prisma:2577`). Make uniqueness `(organizationId, number)`.
  This needs a migration, which is owner-gated (RULES 29).
- **Outcome:** every business has its own unbroken credit-note sequence.

### P0-3. A tax invoice can show the wrong seller, or no ABN
- **Module:** invoices (PDF), business identity.
- **Evidence:**
  - `app/api/invoices/[id]/pdf/route.ts:66-95` reads the seller from `invoice.user`, the
    staff member who created the invoice.
  - If that user has no `businessName`, the seller is printed as their personal name or the
    literal `"RestoreAssist"` (line 92), and `businessABN` comes from the same user (line 95).
  - Reports were already fixed to read the organisation owner
    (`lib/reports/workspace-business.ts:14-34`). Invoices were not.
  - The ABN collected at setup is stored on `Organization.abn` (`schema.prisma:1057`), which
    the invoice never reads.
- **Why it matters:**
  - The ATO requires a tax invoice to show the seller's identity and ABN (ATO, *Tax
    invoices*).
  - Job flow step 8 says the office (owner **or manager**) raises the invoice.
  - An invoice raised by a manager can therefore name the wrong business, or none. That
    customer cannot claim the GST credit, and the business looks unprofessional to insurers.
- **Fix:** resolve the seller once, from the organisation, for both invoices and reports. This
  is one shared function; do not copy the owner lookup a second time. Block invoice issue
  when the organisation has no ABN and the business is GST-registered.
- **Outcome:** every document a client sees carries the same legal identity.
- **Confirm in a walk:** a manager raises an invoice, and the PDF heading is checked.

---

## 3. High-priority functional and business findings (P1)

| ID | Module | Finding | Evidence | Fix and outcome |
| --- | --- | --- | --- | --- |
| P1-1 | Xero integration | The webhook reads fields Xero does not send, so every event is likely skipped. Only the 15-minute poll keeps invoices and payments in step. | `app/api/webhooks/xero/route.ts:143-150` branches on `event.resourceType`. Xero's payload carries `eventCategory` and `eventType` (`INVOICE`, `CREATE`/`UPDATE`); see Hookdeck's guide and Xero's own prepayments post. Open since October (#11). | Read `eventCategory`. Add a test built from a recorded Xero payload. Payments then show as paid within seconds, not up to 15 minutes. |
| P1-2 | Invoicing | Invoice numbers are counted per user, so two staff in one business can issue the same number. | `InvoiceSequence @@unique([userId, year])`, `schema.prisma:5116-5127`, used by `app/api/invoices/route.ts:403` and `generate-invoice/route.ts:798`. | One sequence per organisation, the same fix as P0-2. Note: the ATO does not list an invoice number as a mandatory tax-invoice field, so this is about duplicate numbers in Xero and in the books, not legality. |
| P1-3 | Invoicing | Recurring invoices are never generated. | Only `app/api/invoices/recurring/route.ts` and its page reference `nextInvoiceDate`; no cron reads it. Open since October (#7). | Either add the job to the cron manifest (D-027, D-033) or hide the feature until it works. A feature that silently does nothing is worse than none. |
| P1-4 | Standards (AI and documents) | "S500:2021" appears 733 times in `app`, `lib` and `components`, including the scope-of-works AI prompt. The founder ruled today that the cited edition is AS-IICRC S500:2025. | `lib/ai/constants.ts:65` ("cites IICRC S500:2021 by section number"); `lib/ai/constants.ts:6-13`. Files include `app/portal/insurer/[token]/page.tsx`, `app/compliance/page.tsx` and `app/features/page.tsx`. The single source `standardCite()` exists but most citations are hand-typed. Standards Australia published AS-IICRC S500:2025 on 28/03/2025, adopted from S500:2021. | **Internal lines and AI prompts:** move to `standardCite()`, which is allowed now under the 14/12 ruling. **Customer-visible pages:** on hold. The ruling defers to RA-8844 (no IICRC name on customer surfaces) until Phill decides the conflict. This needs his ruling, not an agent's. |
| P1-5 | Security (test helpers) | The second key that blocks session-minting test routes in production only works on Vercel. Production runs on DigitalOcean. | `app/api/test/_helpers.ts:92-96`: blocked unless `ALLOW_TEST_HELPERS==="true"`, and also blocked when `VERCEL_ENV==="production"`. `VERCEL_ENV` is never set by `.do/app.yaml`, so on the real host one variable stands between the internet and `app/api/test/sign-in-as`. | Not exploitable today unless that variable is set. Make the block positive: helpers run only when a non-production marker is present, or when the host is localhost. Add a CI check that `ALLOW_TEST_HELPERS` is absent from `.do/app.yaml`. |
| P1-6 | Architecture and UX | Two ways to start a job, writing two different records. | Nav "Make a Report" goes to `/dashboard/reports/new`, which uses `components/InitialDataEntryForm.tsx` (5,247 lines). It links to a job only if an `inspectionId` is passed (`app/api/reports/initial-entry/route.ts:240-249`). "My Jobs" lists `Inspection`s, created through `NIRTechnicianInputForm.tsx` (5,017 lines). `Report` repeats `clientName` and `propertyAddress` (`schema.prisma:723-760`). | Decide one entry point. The ten-step flow is `Inspection`-based, so "New job" should create the job, and the report should be an output of it. Retire the standalone path behind a redirect, after checking how many recent reports have no job. Outcome: details are entered once, and every report has a job behind it. |
| P1-7 | Notifications | Assigning a job does not push to the technician. | Device tokens are written (`app/api/push/subscribe/route.ts:38`) and no code reads them; there is no `web-push` or other push sender in `app` or `lib`. Email on assignment was not verified here. | Send a push (and email) on assignment and on booking changes. This is the cheapest way to cut "the tech didn't know" delays in steps 3 and 9. |
| P1-8 | Team management | Removing a staff member does not hand their jobs to anyone. | `app/api/team/members/[id]/route.ts:240-252` clears `organizationId` and records `organizationLeftId`; there is no reassignment step. October #2 and November S2-6. | On removal, show their open jobs and require a new assignee. Outcome: no orphaned jobs or invoices. |

---

## 4. Restoration industry gaps

Assessed against the ten-step flow, AS-IICRC S500:2025, and state WHS asbestos rules.

**What is already strong:**

- **Water Category and Class are required datums (D-012).** Inspection, drying and reporting
  centre on them, as the standard does.
- **Asbestos rules by state, with sources.** `lib/compliance/asbestos-era.ts` and
  `lib/nir-jurisdictional-matrix.ts` encode the national 31 December 2003 register trigger and
  Queensland's 31 December 1989 one. This matches Safe Work Australia's asbestos registers
  guide (August 2023).
  - Destructive work on suspected asbestos is gated (`lib/anz/whs-gate.ts`).
  - AI may raise that gate but never clear it (D-026).
- **Drying record and evidence:**
  - Drying history is immutable (D-003).
  - Meter-photo readings exist (RA-8229), which competitors such as Encircle market as a
    headline feature.
  - Evidence carries chain-of-custody hashes (RULES 21).
- **Other job types:** trauma and biohazard (S540, RA-9008), mould (S520) and fire (S700) all
  have their own paths.

**Gaps (each verified in code):**

| ID | Gap | Evidence | Recommendation |
| --- | --- | --- | --- |
| I-1 (P1) | **Equipment is stored in three shapes.** Equipment logs are what insurers pay day rates on. | `EquipmentDeployment` hangs off `Report`, not the job (`schema.prisma:9321-9326`). The floor plan keeps `equipmentPoints` as JSON (`:7361`). `CircuitAssessment.equipmentList` is JSON (`:2907`). | One equipment record per job: placed on the plan, with a start and end date and run hours. Day-rate billing and the drying report both read it. |
| I-2 (P1) | **Moisture is stored in three tables, photos in five.** | Moisture: `MoistureReading`, `SketchMoistureReading`, `PsychrometricReading`. Photos and evidence: `InspectionPhoto`, `EvidenceItem`, `MediaAsset`, `EvidencePin`, `ClientEvidenceSubmission`. The submission gate reads only `EvidenceItem` (`lib/evidence/submission-gate.ts:75`). | Pick one store each, and make the others projections of it. Every completeness or evidence check then counts the same things the technician captured. |
| I-3 (P2) | **The floor plan's asbestos gate never knows the building's age.** | `SketchSelectionPanel` takes a `propertyYearBuilt` prop (`:147`) and no caller passes it. The gate therefore treats every house as pre-ban (`whs-gate.ts:122-127`). That is safe, but a 2015 house gets asbestos prompts. Latent trap: a database `null` year is not `undefined`, and `presumeAsbestosFromEra(null)` returns `false` (`asbestos-era.ts:93`). | Pass the job's `propertyYearBuilt` to the floor plan. Treat `null` like "unknown, assume at risk" inside the gate itself, not in each caller. |
| I-4 (P2) | **A second, older asbestos rule.** | `lib/auto-triggers.ts:25-40` flags asbestos only for "Pre-1970" and "1970-1985". It currently has no importer outside tests, so it is dead code that contradicts the regulatory rule. | Delete it, so nobody wires it back in. |
| I-5 (P2) | **No equipment sizing aid and no "stalled drying" alert.** | No calculator suggests air movers or dehumidifiers from chamber size and Class. Drying goals exist (`DryingGoalRecord`), but nothing warns when readings stop falling. Encircle Hydro and Cotality Mitigate both market both features. | Add both on top of the single readings store (I-2). They save a site revisit and are exactly what a project manager checks from the office. |
| I-6 (P3) | **No insurer repair-network connection.** | The Ascora webhook only logs (November audit). Loop Logics (AU and NZ) advertises automatic job intake from insurer repair networks, insurer KPI tracking (cycle time, completion) and invoices from scope. | Build after the core data splits are fixed. Start with the one panel insurer the pilot customers use most. |

---

## 5. UX and customer journey findings

Mostly inferred from code. Each needs confirming in the ten-step walk.

| ID | Priority | Finding | Evidence | Recommendation |
| --- | --- | --- | --- | --- |
| U-1 | P1 | The main call to action creates a report, not a job (see P1-6). A new user's first action produces a record "My Jobs" does not show. | `nav-config.ts:80-85`, `highlight: true` | Rename it "New job" and send it to the job intake. |
| U-2 | P2 | The two intake forms are 5,000+ lines each, and room data is typed twice: affected areas on the form, then rooms on the floor plan. | Component sizes above; November S4-10 (rooms joined by name). The new room-list builder pre-fills the plan from affected areas, which helps. Length and width are still dropped on save (`AffectedArea` keeps only area and height). | Save length and width. Let the floor plan be the room list, and let affected areas be rooms selected on it. |
| U-3 | P2 | "Completeness 100%" when the job type requires nothing. | `lib/evidence/submission-gate.ts:157` | Show "nothing required for this job type" instead of a score. |
| U-4 | P2 | Roles: only `USER`, `MANAGER` and `ADMIN`. There is no accounts or bookkeeper role, and no revoke for a pending invite. | `schema.prisma:981-985`; October #15 | Add an Accounts role (sees money, not field writes). This matches how restoration offices are actually staffed. |
| U-5 | P3 | Navigation mixes product areas, admin tools and internal tooling: "NIR Pilot", "Content Gate", "Margot", "Governance". | `nav-config.ts:191-196` | Keep internal tools behind the platform-operator context only. Confirm in a walk which roles see them. |

What is already good for field use: offline capture with idempotent replay (RULES 24); meter
photo readings; LiDAR room scan; and, now, a floor plan built from a typed room list.

---

## 6. Architecture and code quality

| ID | Priority | Finding | Evidence | Recommendation |
| --- | --- | --- | --- | --- |
| A-1 | P1 | Two roots for a job, two business identities, and creator-keyed ownership (see section 1). | P0-1, P0-2, P0-3, P1-2, P1-6 | Write one decision (D-034) for each split before fixing, so fixes converge rather than add a third copy. |
| A-2 | P2 | Very large components. | `InitialDataEntryForm.tsx` 5,247 lines; `NIRTechnicianInputForm.tsx` 5,017; `SketchEditorV2.tsx` 5,008; `app/dashboard/inspections/[id]/page.tsx` 3,959 | Do not rewrite. Extract one section at a time when a ticket touches it. Retiring one intake path (P1-6) removes about 5,000 lines outright. |
| A-3 | P2 | 1,167 uses of `any` or `as any`. | `grep` count over `app`, `lib`, `components` | Ban new ones in lint for changed lines only, and burn down in money and auth code first. |
| A-4 | P2 | AI model ids are hardcoded in about 15 files and span several generations (`claude-sonnet-4-6` 67 times, `claude-haiku-4-5` 33, `claude-opus-4-7` 15). | `lib/ai/model-router.ts`, `generate-scope/route.ts`, `byok-client.ts` and others | One model registry by task, which `model-router.ts` already half is. Upgrades become a one-line change and an evaluation run. |
| A-5 | P2 | No external error tracking on `main`. 308 `console.error` calls in API routes. | No Sentry, Pino or similar in `package.json`. Phill's unmerged branch `ra-ops-safety` adds a health watch, error capture with redaction, and restore rehearsal. | Land Phill's branch (owner decision). It touches none of the files the floor plan work changed, and a trial merge was clean. |
| A-6 | P2 | Legacy and duplicate modules kept alive. | Sketch editor v1, unused `Room`, `LidarScan` and `FloorPlan` models (floor plan research, 14/12), `lib/auto-triggers.ts` (I-4) | Remove in small, single-purpose pull requests, each with a search for importers. |

---

## 7. Security and performance

| ID | Priority | Finding | Evidence | Recommendation |
| --- | --- | --- | --- | --- |
| S-1 | P1 | Test-helper production guard is Vercel-only (P1-5). | `app/api/test/_helpers.ts:92-96` | As P1-5. |
| S-2 | P2 | Floor-plan image upload has no size cap (it does check file type by magic bytes). | `app/api/inspections/[id]/floor-plan/route.ts:50-63` reads the whole file into memory. | Cap the size before `arrayBuffer()`, as the other upload routes do. |
| S-3 | P2 | About 25 API files have at least one list query with no visible `take` limit. This is a heuristic count, so each needs reading. | Script over `app/api` | Paginate list routes, which review dimension 14 already requires. |
| S-4 | P3 | Privacy breach readiness. Small businesses under $3 million turnover are mostly outside the Notifiable Data Breaches scheme, but RestoreAssist holds many businesses' client data, and the OAIC expects an assessment within 30 days. | OAIC NDB guidance. Phill's `ra-ops-safety` adds a breach plan. | Merge it, and link the plan from the support SLA. |

**Positive security findings, verified in code:**

- Of 607 routes, the only ones without a session check are public by design (registration,
  password reset, the rate-limited public contractor directory, portal routes behind
  `requireClientAuth`, signed webhooks).
- Stripe webhooks are signature-checked and replay-safe.
- Tenancy goes through one rule (D-023).
- The role on pricing writes is re-read from the database.

---

## 8. Competitor comparison

| Capability | RestoreAssist | Encircle | Cotality DASH and Mitigate | Loop Logics (AU and NZ) | Ascora (AU) |
| --- | --- | --- | --- | --- | --- |
| Restoration-specific job record | Yes (split, see A-1) | Field documentation | Yes | Yes | General trades |
| Moisture maps and drying logs | Yes (three stores) | Yes (Hydro) | Yes (Mitigate) | Yes | Not advertised |
| Meter photo capture | Yes (RA-8229) | Yes (OCR) | Not advertised | Not advertised | No |
| Equipment sizing to S500 | **No** | Yes | S500 guidance in app | Equipment logs | No |
| Stalled drying alerts | **No** | Yes | Not advertised | Not advertised | No |
| Floor plan | LiDAR plus auto-built from a typed room list | Sketch | DocuSketch and Matterport integrations | Not advertised | No |
| AU asbestos and WHS rules by state | **Yes, with sources** | No (US-centric) | No (US-centric) | Health and safety module | No |
| Insurer network intake | **No** | Insurer integrations | Claims Connect | **Yes**, AU panels | No |
| Accounting | Xero (webhook bug P1-1), MYOB | QuickBooks | QuickBooks, Sage | Xero, MYOB, NetSuite | Xero, MYOB |
| Security certification | Not found | Not checked | Not checked | ISO 27001 claimed | Not checked |

**Where RestoreAssist can win:**

1. **AU compliance built into the work**, not added on: asbestos, WHS, state rules, and
   AS-IICRC S500:2025 once P1-4 is resolved. The US-centric leaders cannot match this quickly.
2. **The fastest site capture.** Typed room list to floor plan, LiDAR, meter photo readings and
   voice already exist. A single readings and equipment store (I-1, I-2) turns them into
   automatic drying reports and stall alerts.
3. **An insurer-ready file on the first send.** The send gate now refuses missing evidence.
   Making every gate read the same stores turns that into a measurable promise: fewer insurer
   information requests per claim.

**Where it is behind:** insurer repair-network intake and KPI reporting (Loop Logics), and
equipment sizing and stall alerts (Encircle, Cotality). A security certification such as ISO
27001 is now a sales expectation with insurers.

---

## 9. Missing features (only where the gap is verified)

| Feature | Why | Priority |
| --- | --- | --- |
| Push and email on job assignment and booking changes | Steps 3 and 9 depend on the technician knowing | P1 |
| Job reassignment on staff removal | Orphaned jobs (P1-8) | P1 |
| Working recurring invoices, or remove the feature | P1-3 | P1 |
| Accounts role | Office staffing reality (U-4) | P2 |
| Equipment sizing and stall alerts | Market parity (I-5) | P2 |
| Saving room length and width | Room data entered once (U-2) | P2 |
| Insurer repair-network intake | Market differentiation in AU (I-6) | P3 |

---

## 10. Roadmap

Each item is small and independent unless noted. Owner-gated steps are marked.

**Sprint 1: unblock money and the job flow (P0)**

1. Sign-off and generate-scope for the assigned technician (P0-1). **Phill decides first (D-028 keeps both owner-only).** Walk
   step 4.
2. One seller identity for invoices and reports (P0-3). Walk step 8 as a manager.
3. Per-organisation numbering for credit notes and invoices (P0-2, P1-2). **Migration: owner
   approval.**
4. Xero webhook field names (P1-1), with a recorded-payload test.

**Sprint 2: safety and trust**

5. Test-helper guard that does not depend on Vercel (P1-5).
6. S500 citations through `standardCite()` in AI prompts and internal lines (P1-4, first half).
   **Customer pages: Phill to rule on RA-8844.**
7. Merge `ra-ops-safety`: error capture, health watch, breach plan (A-5). **Owner decision.**
8. Upload size cap and list pagination (S-2, S-3).

**Sprint 3–4: one job, one store (the structural fix)**

9. Decision D-034: the job is `Inspection`, the report is an output, and there is one store per
   evidence type. **Owner decision.**
10. Make "New job" the main call to action; standalone reports redirect (P1-6, U-1).
11. One equipment record per job (I-1), then readings (I-2). Gates and reports read only them.
12. Notifications on assignment (P1-7), reassignment on removal (P1-8).

**Then: differentiate**

13. Equipment sizing to S500 and stalled drying alerts (I-5).
14. Accounts role (U-4), and saving room length and width (U-2).
15. The first insurer-network intake (I-6), and a security certification plan.

**How to know it worked:** the ten-step walk passes end to end on a fresh database with no
`BYPASS` steps; credit notes and invoices issue in a second test business; and insurer
information requests per claim go down once evidence lives in one place.

---

## Sources

- Standards Australia, [AS-IICRC S500:2025](https://store.standards.org.au/product/as-iicrc-s500-2025); [Cleanfax: Australia standard published](https://cleanfax.com/australia-standard-published-as-iicrc-s500-standard-for-professional-water-damage-restoration/); [IICRC S500](https://iicrc.org/s500/) <!-- standards-cite-ignore: the match is the store page's web address -->
- Safe Work Australia, [Managing asbestos risks](https://safeworkaustralia.gov.au/safety-topic/hazards/asbestos/managing-risks) and [Asbestos registers guide, August 2023](https://www.safeworkaustralia.gov.au/sites/default/files/2023-09/guidance_material_-_asbestos_registers_guide_-_august_2023.pdf); [SafeWork NSW asbestos registers](https://www.safework.nsw.gov.au/resource-library/asbestos-publications/asbestos-registers-and-management-plans-fact-sheet)
- ATO, [Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices)
- OAIC, [Notifiable data breach scheme](https://www.oaic.gov.au/privacy/privacy-guidance-for-organisations-and-government-agencies/preventing-preparing-for-and-responding-to-data-breaches/data-breach-preparation-and-response/part-4-notifiable-data-breach-ndb-scheme)
- Xero, [Prepayments webhooks (payload example)](https://developer.xero.com/introducing-prepayments-webhooks-a-more-efficient-way-to-sync-data); [Hookdeck guide to Xero webhooks](https://hookdeck.com/webhooks/platforms/guide-to-xero-webhooks-features-and-best-practices)
- Encircle, [Moisture](https://www.getencircle.com/moisture) and [Hydro](https://www.getencircle.com/hydro)
- Cotality, [DASH](https://www.cotality.com/products/dash), [DASH Compliance Tasks in Mitigate](https://content.cotality.com/restoration/dash-compliance-tasks/)
- Loop Logics, [Restoration builders](https://looplogics.com/solutions/restoration-builders/)
- Ascora, [Software Advice listing](https://www.softwareadvice.com.au/software/474293/Ascora)
