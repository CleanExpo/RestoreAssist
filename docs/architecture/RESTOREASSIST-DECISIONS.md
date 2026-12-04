# RestoreAssist — Decision Log

Append-only record of resolved product and architecture decisions. New decisions during implementation are appended here in the same change set that alters behaviour (spec §44). Format: Decision · Reason · Alternatives · Consequences · Evidence · Date · Owner.

---

### D-001 — Organisation rate card is the canonical pricing source

- **Decision:** `OrganizationPricingConfig` (per-organisation rate card) is the sole editable pricing source. No production path uses hardcoded restoration prices.
- **Reason:** RestoreAssist prescribes no prices; each organisation owns its commercials. The `$50/line` hardcode and hardcoded wizard rates were defects (RA-V1-READINESS, dry-run C).
- **Alternatives:** platform-standard price book (rejected — not RA's role); per-estimate free entry (rejected — no reuse, error-prone).
- **Consequences:** ScopeItem rates populate from the rate card; estimates snapshot rate-card version; the two other pricing stacks retire.
- **Evidence:** RA-ARCH-03 rows 9–11; founder directive 2.5. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-002 — Approved estimate stores an immutable commercial snapshot

- **Decision:** Approving an estimate freezes rate-card version, rate, unit, quantity, tax treatment, description, adjustment, approver, timestamp. Invoices derive from the snapshot; later rate-card changes do not alter approved estimates.
- **Reason:** Commercial defensibility and capture-once; prevents retroactive price drift.
- **Alternatives:** live re-pricing at invoice time (rejected — non-defensible).
- **Consequences:** `Estimate`/`EstimateLineItem` canonical; `CostEstimate` retired.
- **Evidence:** RA-ARCH-03 row 10; founder 2.5. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-003 — Drying: immutable history, latest-valid-reading state

- **Decision:** Historical readings are immutable; current drying state = latest valid reading per monitoring point/material/assembly/room. Invalidation is a controlled, audited action that never deletes the source.
- **Reason:** Legal evidence integrity; the prior full-history evaluation made certification unachievable and the only workaround was deleting the legal log (RA-V1-READINESS drying defect).
- **Alternatives:** delete-superseded (rejected — destroys evidence); full-history evaluation (rejected — never certifies).
- **Consequences:** moisture write path sets baseline/monitoring flags; certify guard evaluates latest-valid-per-point; drying thresholds come from authorised methodology, never AI.
- **Evidence:** RA-V1-READINESS §MUST-FIX 1; dry-run B; founder 2.6. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-004 — Completeness is deterministic and stage-specific, not one percentage

- **Decision:** Completeness is computed deterministically per claim type, stage, jurisdiction, org policy, hazards, work done, approvals, and evidence; returns facts/missing/conditional/contradictions/risks/next-actions/blocking/human-decisions with rule sources. V1 ships the water-damage pack; architecture is claim-type-extensible.
- **Reason:** A single universal percentage is meaningless and unsafe across claim types; deterministic rules keep AI out of compliance authorship.
- **Alternatives:** one global % (rejected); LLM-authored completeness (rejected — non-deterministic, unauditable).
- **Consequences:** one engine (`lib/margot/completeness.ts`) unifies the three prior gap engines; org rules extend but never weaken platform baselines.
- **Evidence:** RA-ARCH-04 ADR-4; RA-ARCH-07 gap 1; founder 2.7. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-005 — Scheduling and dispatch are in V1 (minimum viable)

- **Decision:** Minimum scheduling is a V1 release blocker; advanced optimisation is V1.x. Resolves the prior differentiation-vs-readiness contradiction.
- **Reason:** Every job-management incumbent ships scheduling; without it RA loses deals at demo before the compliance moat is seen (RA-ARCH-06).
- **Alternatives:** defer to V1.x (rejected — deal-loser); full optimisation in V1 (rejected — scope blowout).
- **Consequences:** new appointment/assignment surface + audit; route/capacity optimisation deferred.
- **Evidence:** RA-ARCH-06 differentiation thesis; RA-ARCH-07 contradiction 1; founder 2.8. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-006 — BYOK four-plane cost boundary

- **Decision:** Customer-facing generative AI is BYOK; four planes (deterministic platform / RA-funded / customer-key / optional fallback) with prohibited silent fallback. Existing provider abstraction retained and assessed before replacement.
- **Reason:** "AI is BYOK" was ambiguous while house-key call sites served customer features; costs must never silently shift.
- **Alternatives:** bundle AI into tiers (rejected — not RA's model); all-house-funded (rejected — margin).
- **Consequences:** `workspace-byok-dispatch` is the single client-plane gateway; house-key customer-feature call sites migrate.
- **Evidence:** RA-ARCH-04 ADR-5; founder 2.4. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-007 — CARSI train / RestoreAssist guide boundary

- **Decision:** CARSI owns formal courses/assessments/credentials/CE records. RA offers contextual guidance, safety prompts, SOPs, links into entitled CARSI learning, and completion checks where commercially required. No LMS is built into RA; an RA subscription does not grant paid CARSI courses.
- **Reason:** Prevents scope creep into an LMS the founder explicitly excluded; resolves the earlier "is LMS gating missing" question — it is out of scope by design.
- **Alternatives:** embed an LMS (rejected).
- **Consequences:** the Live Teacher asset is reframed as an operations coach (not a trainer), V1.x.
- **Evidence:** RA-INVENTORY LMS finding; RA-ARCH-07 contradiction 3; founder 2.3. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-008 — Report status distinguishes six facts; closure binds to real delivery

- **Decision:** Report state distinguishes generated/approved/sent/delivered/acknowledged/superseded. Closure's `report_sent` binds to a real delivery event, not user-settable `COMPLETED`.
- **Reason:** The overloaded `COMPLETED` let bulk-status spoof closure's delivery attestation into a hash-chained audit record (RA-ARCH-01 M2).
- **Alternatives:** keep single status (rejected — spoofable).
- **Consequences:** Draft PR #1967 is a temporary defence-in-depth fix pending the durable state-model change.
- **Evidence:** RA-ARCH-01 M2; RA-ARCH-02 C3; PR #1967. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-009 — Twin geometry canonical; Room models retired

- **Decision:** `ClaimSketch`/`SketchElement` (operator-measured provenance) is canonical for rooms/dimensions/area/volume; dormant `Room`/`RoomAnnotation` retire after a prod row-count check.
- **Reason:** Giving `Room` a writer would create a fourth geometry representation; the twin is the only one with provenance guards and e2e coverage.
- **Alternatives:** promote `Room` (rejected — new duplicate).
- **Consequences:** scope/equipment/PDF consume derived dims with a manual-override flag.
- **Evidence:** RA-ARCH-03 row 4; dry-run A dormant-Room finding. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-010 — Spec is the living source of truth; done means evidenced

- **Decision:** This spec is authoritative and kept current with implementation (§44); every completed backlog item requires named acceptance evidence, not "it compiles"; behaviour changes trigger a spec update + decision record.
- **Reason:** Founder reinforcement (2026-07-17) to prevent spec drift and false completion.
- **Evidence:** founder closing remarks. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-011 — Continuous Implementation Mode

- **Decision:** After both §13 reviews pass, implementation runs as a loop (top backlog item → implement → test → update docs → repeat) that pauses only on a real blocker; compile/merge are not completion.
- **Reason:** Founder request for momentum without drift.
- **Evidence:** founder closing remarks; spec Appendix B. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-012 — Water Category/Class, loss timeline, safety record, and disposal authority are required canonical datums

- **Decision:** V1 captures, as canonical `Inspection`/`Hazard`/`AuthorityFormInstance` data: water Category (S500 Cat 1/2/3) and Class (1–4) with citation; loss timeline (cause, date of loss, date notified, first-attendance); a signed pre-work safety record (SWMS/JSA); typed hazards (ACM/electrical/structural/biological) with WHS pathway; and authority-to-dispose gating any contents/strip-out disposal.
- **Reason:** Review B (restoration operations) found these load-bearing for operating and defending a water claim years later — classification drives PPE/containment/strip-out and equipment sizing; the loss timeline governs coverage and the mitigation duty; the safety record is the WHS defence; disposal authority prevents the most common post-job dispute.
- **Alternatives:** derive classification at report time (rejected — not a record); free-text incident (rejected — undefensible).
- **Consequences:** new §8 rows; §10/§12 required fields; §16 disposal gate; §25 water-pack baseline; seeded claim (§39) exercises all.
- **Evidence:** Review B M1–M4. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-013 — Closure financial precondition

- **Decision:** Closure requires an invoice that exists and is **reconciled** (issued with a balancing payment ledger); **full payment is not required to close by default** and is an organisation-configurable precondition.
- **Reason:** Review A (engineering ambiguity) M2 — `invoice_paid`-gates-closure was undefined; a wrong guess either blocks trivial-balance closures or closes with money owed.
- **Evidence:** Review A M2; traceability §E.9. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-014 — Xero is the V1 exit-gate accounting provider

- **Decision:** The seeded reference claim (§39) reconciles against **Xero**; QBO/MYOB remain supported but are not required for the V1 exit gate.
- **Reason:** Review A M3 — §39 is a hard gate and needs a named, deterministic provider; Xero is the most complete existing integration (dry-run C).
- **Evidence:** Review A M3. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-015 — Scheduling competency is an RA-local tag in V1

- **Decision:** "Required competency" is an RA-local skill/role tag on technician + appointment; CARSI-credential-gated dispatch is V1.x.
- **Reason:** Review A M4 — competency had no data model; a CARSI lookup would add a cross-system dependency V1 does not otherwise build; keeps §27 CARSI boundary clean.
- **Evidence:** Review A M4. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-016 — Completeness output is advisory; state machines authored

- **Decision:** The completeness projection is advisory (its `blockingRequirements` informs the human; enforcement lives in the §9 state machines and §23 closure gate). The per-machine state-transition tables §9 promised are authored in traceability §E. The water-damage rule _content_ carries the same scaffold latitude as drying thresholds.
- **Reason:** Review A M1 (absent state tables — the headline) and M5 (completeness enumeration/scaffold asymmetry).
- **Evidence:** Review A M1, M5; traceability §E. **Date:** 2026-07-17. **Owner:** Phill McGurk.

---

### D-017 — Retention is a matrix, not a universal period

- **Decision:** Retention is governed by a matrix (record category × claim type × jurisdiction × contractual/insurer/tax/employment/privacy obligation × litigation-hold/active-dispute), separately addressing claim records, reports, photographs, moisture readings, sketches, communications, contracts, estimates, invoices, payments, tax records, employee records, safety records, AI prompts/outputs, audit logs, portal records, deleted accounts, and backups. No universal "6–7 year" period is encoded. Until the matrix is formally approved with AU legal + privacy review, no automated destruction of claim evidence occurs; preservation/litigation holds are supported; account closure preserves legally relevant records; inactive/archived/restricted/deleted states stay distinct.
- **Reason:** Founder correction (2026-07-17) — a single hardcoded period is legally wrong across record types and jurisdictions.
- **Evidence:** founder addendum §8; spec §31, Appendix C §C-8. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-018 — Continuous Implementation Protocol governance

- **Decision:** The controlling implementation protocol (spec Appendix C) is (1) timeless — it embeds no specific PR numbers; operational artefacts like the interim closure-safeguard PR and the spec-consolidation PR live here in the decision log and in traceability, not in the protocol; (2) tool-agnostic — the `/goal start|status|pause|stop|reconcile` commands are project workflow conventions, not native CLI/agent features, and any tooling may implement them provided the behavioural intent is preserved; (3) adaptive — backlog priority and dependencies are re-evaluated after each completed workstream; (4) release-gated — _implementation complete_ is not _release ready_: production release requires a formal readiness review (security, migrations, rollback, founder approval); (5) single-source — no feature may introduce a second editable source of truth; the domain model is extended and reused only.
- **Reason:** Founder tightenings (2026-07-17) to keep the protocol clean, tool-agnostic, and safe.
- **Operational artefacts (kept out of the protocol body):** the interim closure-safeguard PR is #1967 (temporary defence-in-depth, unmerged); the spec-consolidation PR is #1968.
- **Evidence:** founder addendum §11; spec Appendix C. **Date:** 2026-07-17. **Owner:** Phill McGurk.

### D-019 — Job Story Spine is a projection, not an authority

- **Decision:** The Job Story Spine renders state derived from the unified claim/progress model. It authors no lifecycle state and creates no independent closure gate.
- **Reason:** RestoreAssist already has multiple domain lifecycles. A fifth writable lifecycle would create contradictions rather than continuity.
- **Alternatives:** a standalone spine state machine (rejected — duplicate authority); derive from one existing lifecycle before P1-7 (rejected — incomplete representation).
- **Consequences:** Job Overview, Field Capture and Consumer Overview spine screens depend on P1-7; projections must expose source facts and freshness.
- **Evidence:** `RESTOREASSIST-JOB-CONTINUITY-RECONCILIATION.md` §3.1 and §9. **Date:** 2026-08-28. **Owner:** Phill McGurk.

### D-020 — Continuity findings extend the single completeness engine

- **Decision:** Continuity findings are advisory output of the single deterministic completeness engine. Information and advisory findings are surfaced directly; required and critical outcomes are expressed by authored state-machine guards and the closure gate.
- **Reason:** This preserves D-004 and D-016 and prevents a competing rules engine from silently becoming a new compliance authority.
- **Alternatives:** a separate Continuity Check Engine (rejected — duplicate rules and enforcement ambiguity).
- **Consequences:** The Job Continuity checks land as rules within P4-3 and cross-job triage consumes those same findings.
- **Evidence:** `RESTOREASSIST-JOB-CONTINUITY-RECONCILIATION.md` §3.3 and §9. **Date:** 2026-08-28. **Owner:** Phill McGurk.

### D-021 — Organisation locale is the tenant authority

- **Decision:** `Organization.country` is the authoritative source for business identifier, currency, GST treatment, date format and default timezone. Per-record locale fields are derived or explicit snapshots; they never override the organisation implicitly.
- **Reason:** RestoreAssist serves Australia and New Zealand. Locale inferred from an individual sketch, address string or hardcoded GST constant can produce incorrect commercial and consumer output.
- **Alternatives:** infer locale per workflow (rejected — inconsistent); AU defaults with NZ exceptions (rejected — NZ becomes a second-class path).
- **Consequences:** setup captures AU/NZ country, jurisdiction-appropriate business identifier and timezone; GST callers converge on `getGstTreatment()`.
- **Evidence:** `RESTOREASSIST-JOB-CONTINUITY-RECONCILIATION.md` §5 and §9. **Date:** 2026-08-28. **Owner:** Phill McGurk.

---

### D-022 — Funded trial may use the platform Anthropic key (RA-6801)

- **Decision:** An in-date `TRIAL` account with `creditsRemaining >= 1` and a configured platform `ANTHROPIC_API_KEY` may generate reports without a workspace BYOK key. BYOK remains the optional upgrade path. `ACTIVE` / `CANCELED` / `PAST_DUE` / expired / zero-credit accounts must not receive that key.
- **Reason:** Founder choice on RA-6801 (2026-09-13): a stranger who starts a free trial must complete signup → first report without pasting a personal API key. D-006's silent-fallback ban still holds for paid workspaces.
- **Alternatives:** pre-signup BYOK disclosure only (rejected — leaves the trial non-working); copy the platform key into `ProviderConnection` (rejected — secret duplication).
- **Consequences:** `lib/ai/platform-trial-credential.ts` is the single predicate. Onboarding, check-credits, setup `byok_keys`, and `resolveWorkspaceAiKey` consume it. Report-gen routes keep calling `resolveWorkspaceAiKey`.
- **Evidence:** RA-6801 SPM walk 2026-09-13; founder AUTO option 1. **Date:** 2026-09-13. **Owner:** Phill McGurk.

---

### D-023 — One sharing rule owns who reaches a record, and lists compose it with AND (RA-7582)

- **Status:** Extends the rule already implemented and tested in `lib/auth/assert-tenancy.ts` (RA-1709 / P0-5). Adoption alone was not enough — see the reach split below.
- **Decision:** **Reach is resolved separately for reading and for writing.** A caller may *read* a record when they own it, OR are an `ACTIVE` member of its workspace, OR its owner belongs to the same organisation — where "same organisation" requires the caller's own `organizationId` to be non-null, and applies at **every** role, not only `ADMIN`. A caller may *write* a record only when they own it, are an `ACTIVE` member of its workspace, or are a tenant `ADMIN` widened to their own organisation — the pre-existing write rule, unchanged. Only a platform-support operator allowlisted by stable `User.id` (`PLATFORM_SUPPORT_USER_IDS`) crosses tenants, for either. `lib/auth/assert-tenancy.ts` remains the sole owner of this rule. Read-by-id paths call an `assert*Tenancy` helper; list paths call a `resolve*Reach` helper and merge the returned filter with **`AND`**, never by assigning `OR`.
- **Reason:** RA-7582 — `inspections`, `reports`, `clients` and `invoices` each hardcoded `{ userId: session.user.id }`, so a second user in the same business saw an empty product and the owner never saw the technician's work. The rule existed and was enforced on detail routes, but simply adopting it would have fixed only the owner's half: `resolveTenantScope` widened to the organisation only for `role === "ADMIN"` (`lib/auth/assert-tenancy.ts:92`), while invited team members are assigned `MANAGER` or `USER` and never `ADMIN` (`app/api/invites/[token]/route.ts:43`, `:578-579`). A technician would still have seen an empty product, because the one clause that could have saved them — active workspace membership — matches almost nothing while `workspaceId` goes unwritten on create. Splitting read reach from write reach delivers the rule the ticket asked for: everyone in the business sees the business's work; role still decides what they may change.
- **Alternatives:** Scope by the `workspaceId` column on each model (rejected — it is nullable and is not written by the create paths, so scoping by it would match only rows whose workspace is null). Give every user their whole organisation unconditionally (rejected — a null `organizationId` would collapse every solo operator into one shared tenant; `resolveTenantScope` already refuses this at `lib/auth/assert-tenancy.ts:96-100`). Add a Prisma `$extends` tenancy middleware (rejected for now — it hides the filter from the route that must justify it, and `lib/prisma.ts` is deliberately 72 lines with no middleware).
- **Consequences:** `resolveInspectionReach` gains siblings for `Client`, `Invoice` and `Report`. The four list endpoints and their read-by-id, update and delete siblings consume them. **Composition is `AND`, never `OR`.** The search filters on inspections, clients and invoices assign `where.OR = [...]` directly (`app/api/inspections/route.ts:164`, `clients/route.ts:38`, `invoices/route.ts:36`); a tenancy filter expressed as `OR` would be silently overwritten by that assignment and the endpoint would return other tenants' rows. Widening reach from one user to an organisation also widens every list's result set, so the `take` limit required by RULES.md rule 4 is load-bearing, not cosmetic.
- **Evidence:** RA-7582; `lib/auth/assert-tenancy.ts:39-49` (scope kinds), `:96-100` (null-organisation guard), `:107-119` (ownership clauses), `:220-232` (`resolveInspectionReach`); `app/api/inspections/route.ts:151`; `docs/session-handoffs/audits-20260920/audit-1-crm.md` §3. **Date:** 2026-09-20. **Owner:** Phill McGurk.
- **Amendment (RA-7641, 27/09/2026):** Minting a share link (`POST /api/reports/[id]/share-link`) is a **read**. Anyone who can read the report under the read reach above may share it; the route resolves the report through `resolveReportReach`, merged with `AND`, instead of its own `userId` clause, which 404'd an owner pressing Share on a technician's report. A user in another organisation still gets 404. Default taken per RA-7641 recommendation; founder may tighten to MANAGER+.
- **Amendment (RA-7771, 27/09/2026):** Share-link minting uses the **financial** reach (MANAGER and above), the same as insurer-link, because the homeowner view it opens (`app/reports/[id]/view/page.tsx`) shows `totalCost`. This tightens the RA-7641 amendment: the route now resolves the report through `resolveReportFinancialReach`, merged with `AND`. An owner or MANAGER in the business may still share a technician's report, and the creator may share their own; a USER colleague gets 404. The homeowner view is unchanged. Default taken per RA-7771 recommendation.
- **Amendment (RA-8494, 21/11/2026):** Money is decided by role before reach. A caller sees a price only when they are `ADMIN` or `MANAGER`, or have no organisation at all (a solo account is its own owner), and also hold the reach above over the record. A `USER` inside a business — a technician — never receives money, **including on a record they created**: the `{ userId }` owner clause no longer carries money to a technician. `lib/auth/redact-money.ts` owns the rule (`canSeeMoney`, `assertMoneyViewer`) and the field list (`redactMoney`, `moneySafe`). Handlers whose whole answer is money (invoices, estimates, cost estimates, scope variations, scopes, cost-estimation and priced report exports) refuse a technician up front with 403; handlers that return a job or report strip the money from it. Exports that mix money and job detail (report Excel, export package, detailed PDF, bulk Excel, assessment PDF) fail closed for a technician until a redacted variant exists. Share links (founder ruling 22/11/2026): only a caller who may see money can mint a homeowner or insurer link, and a link opened while signed in as a technician shows no price (the view page withholds it; the report PDF refuses). Default taken per the RA-8494 brief (DRC S1: technicians must not see costs); the founder may relax the creator case. The report PDFs built from stored priced text (scope of works, inspection report, enhanced report), Ascora revenue leakage and a scope record are also money-only and refuse a technician. Contents pack-out values (D-028), the equipment calculator's electricity running cost and the NIR blob stored in `Report.moistureReadings` are withheld as money. A static guard (`technician-no-money.guard.test.ts`) fails CI when a route or server page touching a money model or field neither calls the owner nor carries a stated reason. Money is also found by value: any JSON text is redacted like a record, and a change entry naming a money field has its values withheld. The scope narrative stored on an inspection (`generatedNarrative`) is withheld whole from a technician, and the past-job values in its prompt are left out when a technician asks; an imported PDF's raw text goes back only to a money viewer and is no longer copied into the technician field report. The cached client summary and AI synopsis (written from priced inputs) and the links to the stored priced Excel and inspection PDF exports are withheld whole. The report narrative in `Report.detailedReport` is written from priced equipment lines, so a technician gets its structured form with prices stripped and its prose form withheld whole; a technician's save never writes that field, so a technician cannot edit the narrative (or mark it human-edited for ownership acknowledgement) until a price-free variant exists. Open for the founder: the contents manifest's `estimatedValue` (a contents valuation entered or drafted on site) is still shown to a technician, because withholding it would blank the values on the technician's next draft save.


---

### D-024 — Live trial-reminder cron is GitHub Actions against restoreassist.app (RA-7597)

- **Decision:** Production day-3 / last-chance trial-reminder emails are scheduled by `.github/workflows/cron-production-trial-reminders.yml`, which GETs `https://restoreassist.app/api/cron/trial-reminders` with `CRON_SECRET`. They are not scheduled as DigitalOcean App Platform `jobs`.
- **Reason:** `vercel.json` crons run only on the Vercel project (sandbox database). The reviewed `.do/app.yaml` is a single `web` service; `digitalocean-production-release.py` `validate_app_identity` refuses any `jobs` / `workers` group, so adding a DO scheduler would break the release contract and is not a $0 change. GitHub Actions already reaches the live host (`smoke-prod.yml`, `trigger-ascora-sync.yml`).
- **Alternatives:** DO scheduled job in `.do/app.yaml` (rejected — release contract + extra App Platform component); in-process timer on the web service (rejected — restarts duplicate work, no durable audit); leave Vercel-only (rejected — production never emails).
- **Consequences:** Welcome emails and the founder sign-up alert stay on the sign-up request path and are unchanged. Manual dispatch defaults to a local dry-run that does not hit production — the current live route ignores `?dryRun=1` and would send. After this SHA is serving restoreassist.app, `probe_production=true` queries candidates without sending or writing `CronJobRun`. The production `CRON_SECRET` must exist as a repo Actions secret, the same requirement as `trigger-ascora-sync.yml`.
- **Evidence:** RA-7597; `scripts/ci/digitalocean-production-release.py` `validate_app_identity`. **Date:** 2026-09-21. **Owner:** Phill McGurk.

---

### D-025 — Billing filters allow-list `operator_measured` (missing tag still bills); decompose default stays (RA-7611)

- **Decision:** `measuredSketchData()`, `roomsFromSavedGraph` (`lib/sketch-estimate-extractor.ts`) and `isMeasuredRoom` share `isOperatorMeasuredProvenance`. That predicate is true for `operator_measured` **and** for a missing tag (`undefined` / `null` / `""`). Any *explicit* value other than `operator_measured` (`ai_suggested`, `underlay_reference`, unknown tags) does not bill. A new `ai_suggested` tier lands Vision/cloud-AI rooms; Confirm (optional dimension correction) promotes them to `operator_measured` and stores confirmation on `SketchRoom`, not `SketchElement`. `lib/sketch/decompose-elements.ts` still defaults a missing provenance tag to `operator_measured` — that default is **not** changed in RA-7611. On sketch save, unconfirmed → confirmed stamps `confirmedBy` from the session user id and `confirmedAt` from server time; client-supplied values for both are ignored.
- **Reason:** Founder decision 2026-09-21 on RA-7611. The three filters were deny-lists that excluded only `underlay_reference`, so AI geometry could bill. A strict `=== "operator_measured"` allow-list then dropped legacy untagged rooms (SketchEditor polygons with no `data`, pre-RA-6760 V2 import) and silently lost them on PDF/scope routes that use `serverAuthoritativeFloors` with no saved-graph fallback. Changing the decompose default would silently re-tag every existing sketch that has no provenance on its Fabric objects; that needs a fixture of production data before it is safe.
- **Alternatives:** keep the deny-list and add `ai_suggested` to it (rejected — any future tag would bill); change the decompose default in the same PR (rejected — existing untagged sketches would flip meaning without a data survey); treat missing tags as non-measured (rejected — regresses technician-drawn rooms that have always billed).
- **Consequences:** Untagged Fabric objects still pass the three billing filters, matching pre-RA-7611 behaviour. Vision import writes `ai_suggested` + `captureAdapter: "cloud_ai"`. RoomPlan stays `underlay_reference` until Confirm. Provenance legend counts must use the same predicate so untagged rooms appear as hand-drawn, not "reference only".
- **Evidence:** RA-7611; founder comment 2026-09-21; independent review of #2265 (P0 missing-tag). **Date:** 2026-09-21. **Owner:** Phill McGurk.

---

### D-026 — Photo AI accept/reject is `ai_suggested`; ACM may raise the WHS gate and may never clear it (RA-7613)

- **Decision:** `auto-classify-photo` results stay suggestions until a technician accepts them. Accepted labels persist as `ai_suggested` on `InspectionPhoto.metadata.photoAi` (existing JSON column — no schema change) and produce zero billable quantities until Confirm promotes provenance to `operator_measured` (RA-7611 allow-list). A classification that includes `ASBESTOS_SUSPECT` raises the existing WHS strip-out gate (`evaluateWhsGate`). AI output can raise that latch and cannot clear it, including a later no-ACM classification; only a person recording a WHS pathway clears the block. Voice transcripts map onto ANZ material slugs, `cat1|cat2|cat3`, and numeric dimensions by exact catalog match; unmatched terms are shown for confirmation and never guessed.
- **Reason:** Photo AI and voice notes currently never become job data (zero UI callers for auto-classify; no voice-to-fields mapper). Letting AI write measured quantities or clear a suspected-ACM flag would bill unconfirmed geometry and silently drop a safety gate.
- **Alternatives:** copy classifier JSON straight into labelled columns as measured (rejected — RA-7611); let a later no-ACM vision run clear the gate (rejected — AI must not undo a safety raise); fuzzy-match voice materials (rejected — guessed slugs become job data).
- **Consequences:** Classify is propose; accept writes `ai_suggested` job fields; Confirm is the person. Accept merges AI labels into existing technician columns and must never drop `ASBESTOS_SUSPECT`. Classify (and classification-review) lock the `InspectionPhoto` row with `SELECT … FOR UPDATE` then re-read `metadata` so an overlapping no-ACM run cannot reset `aiRaisedAcm`. Reject does not overwrite a `HUMAN_TECH` `labelledBy`. Evidence submission is never blocked (RA-7076). Strip-out stays blocked until a recorded WHS pathway.
- **Evidence:** RA-7613; RA-7611 D-025; RA-7035 propose→confirm; RA-7076 flags-never-block. **Date:** 2026-09-21. **Owner:** Phill McGurk.

---

### D-027 — One manifest decides which cron jobs run on the live site (RA-7645; supersedes D-024's single workflow)

- **Decision:** `lib/cron/production-schedule.ts` lists every `app/api/cron` route as either `PRODUCTION_ENABLED` (with a cadence) or `PRODUCTION_EXCLUDED` (with a reason). `.github/workflows/cron-production.yml` runs `scripts/ci/trigger-production-crons.mjs`, which GETs the due routes on `https://restoreassist.app` with `CRON_SECRET`. A quarter-hour tick carries the 15-minute, 30-minute and hourly jobs; each daily job has its own schedule line, so a late GitHub start can neither skip nor repeat it. Wave 1: sync-xero-payments, retry-failed-webhooks, sync-invoices, storage-mirror, storage-mirror-recovery, cron-watchdog, trial-reminders, winback, pricing-setup-reminders. `cron-production-trial-reminders.yml` is retired, so trial reminders fire from one place only. The watchdog alarms only on enabled jobs.
- **Reason:** D-024 moved one job to the live host; the other 26 in `vercel.json` still ran only on the sandbox, and the coverage test read `vercel.json`, so it passed while production ran nothing but trial reminders. The DigitalOcean release contract still forbids a `jobs` component.
- **Alternatives:** one workflow per job (rejected — 27 files, no single place to see what production runs); fire every enabled route every 15 minutes and rely on each job's idempotency (rejected — the watchdog alert and daily emails are not safe at that rate); read `vercel.json` directly (rejected — the coverage test would become a tautology).
- **Consequences:** Adding a cron route fails CI until it is placed in one of the two lists. Enabling a wave-2 job is a one-line manifest change plus a schedule line for a new daily hour; the coverage test checks the workflow and manifest agree. The workflow fails loudly until `CRON_SECRET` is a repository Actions secret (founder step). Manual dispatch defaults to a dry run that calls nothing; `probe_production` calls only routes that honour `?dryRun=1`.
- **Evidence:** RA-7645; `app/api/cron/cron-watchdog/__tests__/coverage.test.ts`; `scripts/__tests__/production-cron-scheduler.test.ts`. **Date:** 2026-09-22. **Owner:** Phill McGurk.

---

### D-028 — The assigned technician may create and update field data on the job (codifies RA-7721 / RA-7755)

- **Status:** Amends D-023's write reach for one person per job. The rule stays in `lib/auth/assert-tenancy.ts`; no new helper.
- **Decision:** The technician the owner assigned to a job (`Inspection.technicianId` is the caller, and the caller's organisation, read from the database, equals the job owner's) may **create and update** field data on that job, and nothing more: every handler they reach is a POST, PUT or PATCH. That covers environmental and psychrometric readings, drying goal, equipment calculation, affected areas, water classification, moisture readings and their grouping, photo metadata and labels, make-safe actions, the monitoring report, the floor plan, contents manifest edits, scope items, sketches and their pins, hazards, sketch moisture and underlay, homeowner sketch promotion, the field assessments (biohazard, carpet, circuit, fire and smoke, HVAC, mould, storm, checklist), evidence batch upload and the voice copilot. Each of those handlers gates on `assertInspectionAssignedWrite` (RA-7721), and every write it makes re-checks that reach at write time: updates carry the helper's `inspectionWhere` / `childInspectionFilter`, and creates and upserts run inside `writeWithinInspectionScope(inspectionManyWhere, …)` (or a transaction whose scoped parent write claims the job first). None uses a `where: { ..., userId }` creator filter, which matches 0 rows for the technician. **Certifying the drying goal stays owner/manager:** the technician may initialise the goal and evaluate it, but a PUT that would mark it ACHIEVED is refused for them, and for everyone the recorded `signedOffBy` is the signed-in user, never a name from the request body. **Deletes and contents pack-out remain owner/manager:** on the technician's path no handler deletes a row it did not create in the same request, whatever its HTTP method. Where a handler shared with the owner deletes, the delete runs only for the owner's reach (`ownerReach = !tenancy.data.viaAssignment`): the water-damage panel's clear leaves the reviewed Classification row for the technician (it may be the owner's); a technician's sketch save does not rebuild the geometry elements that hazards link to, detaches stale rooms instead of deleting them, and only adds pin moisture readings, so a removed or changed pin keeps its earlier reading until the owner's next save; and on the technician's path the equipment calculator is create-only: if the job already has any scope row of its equipment types (the owner's earlier calculation, tagged or not and perhaps edited since, or a Category 3 checklist's air scrubber) it answers 409 and writes nothing, so the owner or a manager recalculates; on a job with none it creates the rows. The calculator tags its rows `source: "equipment_calculator"` (the existing column D-030 uses), but the tag records the route, not who ran it, so it never licenses a delete. Every DELETE handler keeps its pre-D-028 gate (RULES 21 chain of custody: an assignee removing evidence from a submitted job was never authorised), and contents pack-out, whose items carry `replacementValueAud` and `restorationCostEstimate`, is money. The **draft snapshot** PUT is owner/manager only for the same reason as the deletes: one save deletes the moisture readings, affected areas and scope lines the form loaded and no longer holds (RA-8756: never a row it did not load), and the classification choice. It keeps `resolveInspectionWrite`; the assigned technician (checked against their own current organisation, as the helper does) gets 403 and records field data through the per-record routes instead; a technician removed from the team gets the opaque 404 (review of 4773ca1f, P1). Also owner and manager only, unchanged: generate-invoice, cost-estimates, accept, dispute-pack, close, reopen, sign, inspection DELETE, capture-invite, client-portal-link, insurer-profile, handover and guidewire.
- **Reason:** Founder decision 2026-10-11 ("Yes, field data only"); the create-and-update boundary and the pack-out exclusion are the coordinator's ruling derived from it on 2026-10-12 (money, lifecycle and administration stay with the owner or a manager). Nearly every mutating field route refused the assigned technician: most checked `Inspection.userId` inline, and the rest used `assertInspectionTenancy` / `resolveInspectionWrite`, which admit only the owner's reach. The technician doing the work on site could add evidence and readings (RA-7755), step the workflow and submit (RA-7721), but could not fix an area, edit a sketch or record an assessment.
- **Alternatives:** Organisation-wide write for every colleague (rejected — D-023 keeps write reach narrow; an unassigned colleague is still refused). Widen `assertInspectionTenancy` itself (rejected — it gates around forty handlers, including money and lifecycle routes). Let the technician delete their own rows while the job is a DRAFT, as the evidence route does (rejected for now — most field models record no creator, and deletes were not part of the decision). Keep creator-only and route all field work through the owner (rejected — the technician is the one on site).
- **Consequences:** Tenancy does not widen: another organisation gets 404, an unassigned colleague gets 404, a reassignment between the check and the write changes 0 rows, and removing the technician from the team clears their organisation and revokes the access. A scoped create bumps `Inspection.updatedAt`, because the claim is a scoped `updateMany` on the job row; that row lock is what serialises the write against a concurrent reassignment. The static guard (`field-data-write-gate.test.ts`) fails if a gated handler deletes rows: every `delete` / `deleteMany` it reaches, through `prisma`, an alias of it or any transaction callback parameter, must match an exception keyed to its exact `where` (the sketch's own elements, its evidence-free stale rooms, its `source: "pin"` readings, the owner's recalculation of auto equipment rows, the reviewed classification) and sit in the then-branch of an `if` with `ownerReach` as a bare `&&` operand; `ownerReach` must be `!tenancy.data.viaAssignment` wherever it is declared, and a helper parameter of that name must be passed `ownerReach` at every call site. The guard follows the client through aliases, transaction parameters of any name, `prisma["model"]` and destructured models. It also fails if a gated handler writes outside the helper's filters or `writeWithinInspectionScope`, or passes that helper a scope that resolves to a literal (aliases are followed to their assignments; comments are stripped before a filter name counts), if any DELETE, excluded handler, AI-spend handler or owner-only route file reaches `assertInspectionAssignedWrite` / `assertInspectionCapturable`, or if a creator-only filter returns. It cannot see writes made inside library helpers (`persistInspectionClassification`, `createSession`), or tell whether a scoped write inside a transaction is conditional; those were checked by hand. Known limits, accepted for now: (a) the voice session and observation writes go through the shared client inside the scoped transaction, so each such request holds two pool connections (the pool is 5), and heavy concurrency on one instance can starve it until the connection timeout — passing `tx` through `lib/voice/session.ts` is the fix; (b) the write-time filter re-checks `technicianId` and the job owner's organisation, not the technician's current membership, so a team removal that commits between the check and the write lets that one write through, and the next request is refused; (c) the unit-test mocks of `writeWithinInspectionScope` run the work unconditionally, and the client-mutation ledger test now asserts the lookup its own gate mock makes, so proof that the claim scopes rests on the database-gated integration table; (d) the guard models deletes, not destructive updates (a foreign key set to null, a soft-delete flag): group-readings PATCH can still clear `affectedArea` on readings the regroup leaves out, and raw SQL is not inspected; (e) whether pin moisture readings count as sketch edits or as moisture evidence is for the founder to confirm — on the technician's path they are now only added, so a changed pin leaves both readings on record; (f) after a technician's sketch save the geometry elements stay as the owner's last save left them, out of step with the canvas until the owner saves again; (g) group-readings PATCH with `clearUnlisted` records counts in its audit row, not the labels it cleared, so those labels cannot be recovered. To file: (d), (e), (f) and (g). Audit and actor fields (`auditLog.userId`, `reviewedBy`, `completedByUserId`, `capturedByUserId`, the voice session) record the technician; idempotency keys and the client-mutation ledger stay keyed to the caller, as RA-7586 set. Left owner-only for now, each needing its own decision: handlers that spend the workspace's AI key (generate-scope, group-readings POST, contents-manifest POST, sketches/import-from-image, assessments/[type]/generate), because spending the owner's key at a technician's request is a cost decision; australian-compliance, which carries insurer, claim and an asbestos removal quote; and the sketch insurance pathway, which follows insurer-profile. The evidence route keeps its own RA-7721 delete rule (own rows, DRAFT only). Several field GETs still use the creator check or `assertInspectionTenancy`, so the technician can write some records they cannot yet read back; that is a read-reach follow-up under D-023.
- **Evidence:** RA-7721 (`assertInspectionAssignedWrite`), RA-7755 (`assertInspectionCapturable`); `app/api/inspections/[id]/__tests__/field-data-write-gate.test.ts` (static guard); `app/api/inspections/[id]/__tests__/technician-field-capture.integration.test.ts` (D-028 table). **Date:** 2026-10-11. **Owner:** Phill McGurk.

---

### D-029 — A trial business gets one free technician seat for 15 days, then the seat must be paid

- **Status:** Amends the "every technician needs a purchased seat" ruling of 26/09/2026, which lives in the header of `lib/billing/technician-seats.ts` as J-09 / D-006. That D-006 label predates this log; the D-006 here is about BYOK and is unrelated.
- **Decision:** Founder ruling 02/11/2026, in the founder's words: "trail seat is free..After 15 days the seat needs to be paid". An owner on a current trial may invite a technician with no plan and no payment. After 15 days that seat must be paid. Paid plans include no free seat. A seat can be bought during the trial. Three working defaults the founder has not yet confirmed: one free seat per business; the 15 days count from the owner's signup, so swapping technicians cannot restart them; and from day 15 the technician is stopped from working until the seat is paid, with nothing deleted and a clear path to pay for the owner.
- **Reason:** A new owner should see a technician reach a real job before paying for anything. Counting from signup, not from the invite, means the free period cannot be renewed by replacing the person.
- **Alternatives:** A new `User` or `Organization` column to hold the date (rejected: migrations do not run at deploy, RULES 29, so the column would not exist when the code did). Seat free until the trial ends (rejected: the ruling says 15 days). Deleting or suspending the technician on day 15 (rejected: their work must survive).
- **Consequences:** Taking the free seat writes an inactive `FeatureEntitlement` marker row with `stripePriceId` `trial-seat`, under the organisation lock, so concurrent invites cannot exceed the seats. A paid checkout overwrites the marker. Only a business holding the marker can be locked, so technicians already working in a live business without a seat are never touched. The lock is a session claim refreshed in `lib/auth.ts` and enforced in `proxy.ts`: mutating API calls answer 402 and `/dashboard` goes to `/seat-required`. Known limits: the claim is stale until the session is next read; mobile bearer tokens do not pass the cookie check; moving a technician to manager clears the lock; buying a seat and cancelling it leaves no lock; and a first purchase during the 15 days bills for the technician on the free seat as well as the new one.
- **Evidence:** `lib/billing/__tests__/trial-seat.test.ts`; `e2e/one-setup-path/one-setup-path.spec.ts`. **Date:** 2026-11-02. **Owner:** Phill McGurk.

### D-031 — The live app reports a stopped production scheduler (RA-8843; adds to D-027)

- **Decision:** The web service on `https://restoreassist.app` checks every 15 minutes when a quarter-hour tick job last started (`CronJobRun`). After 120 minutes of silence it emails `CRON_ALERT_EMAIL`, repeating every six hours. It only reports: it runs no job and changes no schedule, and `cron-production.yml` stays the only scheduler.
- **Reason:** `cron-watchdog` is fired by the scheduler it watches, and `smoke-prod.yml` runs on the same GitHub account, so one account-level stop silenced both while every timed job stopped.
- **Alternatives:** a second scheduler on another host (not decided here: it moves scheduling); running the due jobs from the in-app timer (rejected, as in D-024: restarts duplicate work); answering `/api/health` with a failure when the scheduler is quiet (rejected: the host would restart a healthy app).
- **Consequences:** One alert per outage across instances, plus a reminder every six hours, claimed under a database lock and recorded in `CronJobRun` as `scheduler-deadman`. A send that returns no message id is retried, so a provider that accepted it but timed out can produce a second email: a repeated alarm costs less than a missed one. It cannot see the app being down or the email provider refusing mail, and a job fired by hand counts as a run.
- **Evidence:** RA-8843; `lib/cron/__tests__/scheduler-deadman.test.ts`; `lib/cron/__tests__/scheduler-deadman.integration.test.ts`. **Date:** 2026-12-03. **Owner:** Phill McGurk.

### D-032 — The live app fires the production jobs when GitHub goes silent (RA-8843; amends D-024, D-027, D-031)

- **Decision:** `cron-production.yml` stays the primary scheduler. The web service on `https://restoreassist.app` also checks every five minutes, and once no outside call to a quarter-hour tick job has been recorded for 120 minutes it calls the due routes of the same enabled list itself, one at a time, at the same public address. A daily job is fired only when its hour passed at least 120 minutes ago and nothing has called or run it since. Every enabled route passes one slot gate (`lib/cron/cron-slots.ts`): the backup claims a slot under a database lock before it calls, and an outside call for a slot the backup has run, or is running, is answered as skipped. Claims and outside calls are `CronJobRun` rows with fixed ids, so there is no migration.
- **Reason:** D-031 reports a stopped scheduler but every timed job stays stopped until someone fixes GitHub. From 1 November to 1 December 2026 GitHub never left more than 81 minutes between two scheduled runs (2,946 runs), so 120 minutes of silence is a stop and not a late start.
- **Alternatives:** a second scheduler on another host (not decided here: another account and another copy of the secret); running the jobs from the in-app timer all the time (rejected, as in D-024: this timer fires only into silence, and the claim is what stops two instances or a late GitHub call repeating a slot).
- **Consequences:** The alarm of D-031 now reads the last outside call, so backup runs do not silence it. Real work, including customer email from the daily jobs, continues while GitHub is stopped. Named limits:
  - The off switch is revert and deploy (about 16 minutes). An environment switch would need an app specification change.
  - It cannot help while the app is down.
  - It starts only after 120 minutes of silence, so a daily job whose hour fell in a shorter stop is still missed.
  - A claim whose call failed is not retried by the backup for that slot, so a daily job whose call did not get through is then missed that day. The log and the claim row say so.
  - A failed claim, or one left running for ten minutes, does not prove the job did not run. If the answer was lost, took longer than 330 seconds, reported an error after part of the work was done, or could not be written down, an outside call for the same slot is not refused and can run the job again.
  - A job due in a quarter hour that has ended before its turn comes, because earlier jobs ran long, is skipped for that period.
  - A tick job's slot is the quarter hour. An outside call arriving after that quarter hour has ended runs, even for a half-hourly or hourly job the backup has just run.
  - A call fired by hand, including from the admin cron page, counts as an outside call: it stands the backup down and quiets the alarm for 120 minutes, and it is answered as skipped for a slot the backup ran.
  - A call that arrives while the backup is still running that slot is refused and not recorded, because the backup's own call arriving without its claim header looks the same. If the header were lost, the backup would run nothing, mark each claim failed, and leave the alarm sounding; the exception is a call that also arrives after its slot has ended, which runs and counts as an outside call.
  - A claim lets one call through, and only in the slot it was taken for. A backup call that arrives after its slot has ended, or whose claim the gate cannot confirm, runs nothing and the claim reads failed. A claim reads completed only if the gate accepted its call and the answer was a success.
  - If the slot gate cannot reach the database on an outside call, the job runs.
- **Evidence:** RA-8843; `lib/cron/__tests__/scheduler-backup.integration.test.ts`; `lib/cron/__tests__/scheduler-backup.test.ts`; `lib/cron/__tests__/cron-slot-gate.test.ts`. **Date:** 2026-12-03. **Owner:** Phill McGurk.

---

### D-030 — Every business on a current trial has the full plan until its trial ends

- **Status:** Supersedes D-029's 15-day seat limit while a trial runs, and the trial-length refusals for add-on packs, external integrations and exhausted report credits. D-029's lock still applies once the trial has ended. D-022 is unchanged.
- **Decision:** Founder ruling 30/11/2026, in the founder's words: "Free full open plan for all Business Trailing is required". The founder chose every trial, existing and new. While the business owner's plan is `TRIAL` with an end date still ahead, the business has every add-on, unlimited technician seats and every external integration, and running out of report credits no longer refuses its work. On the AI cost, the founder: "The client inserts their API key to use and work the system.. It is not costing or using my API Keys".
- **Reason:** Trial businesses are evaluating the whole product. A pack, seat or integration the trial cannot open is a part of the product they cannot judge.
- **Alternatives:** Writing complimentary grant rows for every trial (rejected: rows to clean up when each trial ends, and a second source of truth beside the owner's plan). Lifting the credit counter altogether (rejected: credits also decide the D-022 platform-key fallback).
- **Consequences:** `lib/billing/trial-full-plan.ts` is the one owner of the rule, read at request time; nothing is written for the trial. The plan judged is the owner's, so invited technicians follow it. A `TRIAL` without a valid end date fails closed. Report credits still count down. At zero credits a trial report goes ahead uncharged only on the business's own key: `deductCreditsAndTrackUsage` refuses when the caller says the work runs on the platform's key, the adjuster pilot (RestoreAssist's own hosted model) is still refused at zero, and the D-022 fallback stops by itself at zero credits. An uncharged report is never refunded a credit. The trial-seat marker is still written, so D-029's lock applies after the trial if no seat was bought. Founding Trial grants keep their workspace binding for bookkeeping connections; other trial connections stay unbound, as a paid business's do. A bulk job asking for more credits than a current trial holds is charged the credits that remain (a compare-and-set on the observed balance with bounded retries, failing closed with nothing charged), and a failed create refunds exactly that charge; a report charge records which counter it moved, so a refund after the owner moves from TRIAL to ACTIVE reverses that counter, never a paid monthly slot. A connection made during the trial stays CONNECTED after it ends, so every cron, webhook drain and queue consumer asks `ownerMayDispatchIntegrationWork` before external work (Ascora's webhook, labour cron and CRON_SECRET sync ask `ascoraOwnerMayDispatch`, which uses the SERVICE_CRM add-on rule). One rule, `decideIntegrationWork`, answers for background dispatch and for the user-triggered invoice sync and NIR sync: they are refused only for a business that has never paid whose trial or Founding Trial access has ended. `ownerHasPaidHistory` counts lifetime access, a Stripe `subscriptionId`, or a plan of ACTIVE, PAST_DUE or CANCELED (written only by payment paths and admin scripts), so "never paid" means TRIAL or EXPIRED with neither. For every business with paid history, including PAST_DUE, CANCELED and ACTIVE with a stale `subscriptionEndsAt`, behaviour on those paths is unchanged from before RA-8728; RestoreAssist's own Ascora sync account is ACTIVE and needs no special case. The decision takes the exact Integration row the external call will use (its own id, userId, provider and workspaceId, never caller-supplied ids), every path to the call goes through it, and no second lookup of the connection happens between the decision and the call; the Zoho queue selects once, never calls out when that selection finds no ready connection, and delivers through the checked row. Ascora's CRON_SECRET sync loads its row once (the bootstrap creates it from env first), checks that row and syncs with it. A refused row is skipped, never deleted or re-statused. Provider webhooks are stored at ingest as before; the dispatch side closes a refused owner's events and Zoho jobs as SKIPPED with a reason, and they are not replayed when the owner later pays. Interactive connect and the other interactive gates still refuse unpaid plans through `checkIntegrationAccess`. `processNextBatch` (InvoiceSyncJob) has no caller; wiring it up requires the dispatch check per job.
- **Evidence:** `lib/billing/__tests__/trial-full-plan.test.ts`, `lib/__tests__/trial-full-plan-credits.test.ts`, `lib/__tests__/trial-full-plan-bulk.test.ts`, `lib/integrations/__tests__/trial-full-plan-integrations.test.ts`, `lib/integrations/__tests__/trial-full-plan-dispatch.test.ts`, `app/api/cron/__tests__/trial-full-plan-dispatch.test.ts`, `app/api/webhooks/__tests__/trial-full-plan-webhooks.test.ts`, `app/api/ascora/__tests__/trial-full-plan-ascora-dispatch.test.ts`, `lib/integrations/__tests__/trial-full-plan-nir-sync.test.ts`, `app/api/invoices/[id]/sync/__tests__/trial-full-plan-invoice-sync.test.ts`. **Date:** 2026-11-30. **Owner:** Phill McGurk.

---

_Non-blocking owner inputs still open (do not block V1 start): authorised drying-goal methodology source; the full per-stage water-damage completeness rule list (baseline minimum is specified; engine scaffolds now); per-organisation completeness baseline content; the approved retention matrix (D-017 — legal/privacy review before any automated destruction); pilot-partner selection. Tracked here, not escalated._
