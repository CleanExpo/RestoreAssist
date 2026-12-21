# RestoreAssist market strategy: options, 14/12/2026

Companion to `docs/audits/2026-12-14-platform-audit.md`. That audit says what is broken. This
document says what to change in the **strategy**: who we sell to, what we charge for, what we
build next, and what we stop doing. Each option names its evidence, cost and risk, so the owner
can choose rather than accept a single plan.

Decisions here are **Phill's**. Nothing in this document has been built or priced into code.

---

## 1. Where the market is

**Demand is large and growing.** The Insurance Council of Australia put 2025 extreme-weather
insured losses at **$4.8 billion across 294,000 claims**, with 255,000 of those claims in
Queensland (ICA, April 2026, revised up from $3.5 billion in January). Every one of those claims
is a site visit, a moisture record, a scope and an invoice that some contractor must produce.

**Insurers are consolidating and digitising their supply chains.**

- Suncorp re-tendered its home repair panel for five years: 30 existing partners plus 8 new
  repairers.
- Suncorp and ANZIIF are building one training and certification model, because panel builders
  serve several insurers, each with its own compliance paperwork.
- IAG runs a model on every property claim to decide whether a make-safe is needed, and promises
  suppliers, assessors and IAG one real-time view of schedules and milestones.
- ASIC keeps pressing insurers on claims handling quality and on cash settlements.

**What this means:** the buyer that matters is moving from "a contractor who wants a nicer
report" to "**a contractor who must stay on an insurer panel**". Panel membership is won and kept
on compliance, cycle time and evidence quality. Software that proves those three things is
worth far more than software that writes a report.

**The competition**

| Competitor | Position | Price signal |
| --- | --- | --- |
| Encircle | Field documentation and drying (Hydro). US-centric. | Flat plans, **unlimited users**, roughly US$270–650/month, custom above 600 jobs/year (Capterra, FitGap, TrustRadius; figures vary by listing). |
| Cotality DASH and Mitigate | Job management plus drying, with S500 guidance. US-centric. | Enterprise sales. |
| Loop Logics | AU and NZ insurance builders. Advertises direct integration with insurer repair-network platforms and ISO 27001. | Quote-based. |
| Ascora | General trades job management, Xero and MYOB. | Low-cost SME. |

**RestoreAssist today:** one A$99/month plan with a monthly report allowance, plus paid report
packs and paid integration add-ons (`lib/pricing.ts`). It is priced like a report writer. It
contains a whole restoration operating system.

---

## 2. The core strategic shift

> **From "AI report writer" to "the compliance and evidence system that keeps an Australian
> restorer on insurer panels".**

Three reasons:

1. **It is true of the product already.** The WHS and asbestos gates by state, the send gate
   that refuses missing evidence, chain-of-custody hashes, immutable drying history and
   Category and Class as required data are compliance infrastructure. The US-centric leaders do
   not have them and cannot copy them quickly.
2. **It is what the buyer is paid for.** Panel KPIs are cycle time, rework and evidence quality.
   A report writer saves an hour. A panel kept is the business.
3. **It justifies a different price.** Compliance and panel retention are priced per business
   and per job, not per PDF.

Everything below follows from that shift.

---

## 3. Options by area

### 3.1 Positioning and message

| Option | What changes | Risk |
| --- | --- | --- |
| **A. Panel-ready (recommended)** | Lead every page and demo with "an insurer-ready file on the first send": evidence complete, WHS gated, drying proven. The AI becomes a feature, not the headline. | Must be provably true. Depends on the "one job, one store" work (audit §10, sprints 3–4); until then the promise has gaps. |
| B. AI-first | Keep "AI report writing" as the lead. | Commoditising fast: every competitor and every generic AI tool can write a report. No moat. |
| C. Cheapest | Undercut Ascora. | Wrong buyer, low revenue per customer, no defensibility. |

**Customer copy caution:** the standards name and edition on customer pages is held until Phill
rules on RA-8844 (founder ruling, 14/12/2026). The pricing page bullet in `lib/pricing.ts`
currently names "S500:2021", which is the edition the ruling retires. Flagged, not changed.

### 3.2 Pricing and packaging

The A$99 report allowance caps revenue on the customers who use the product most, and it counts
the output (reports) instead of the value (jobs closed and paid).

| Option | Shape | Notes |
| --- | --- | --- |
| **A. Per business, tiered by jobs (recommended)** | Unlimited users. Tiers by jobs per month, for example Solo, Crew and Panel. Panel tier adds insurer intake, KPI reporting and priority support. | Matches Encircle's unlimited-user model, which buyers now expect. Removes the incentive to share one login, which also breaks the audit trail. |
| B. Per seat | Price per technician and office user. | Fights against the team features (assignment, roles) the product already has. |
| C. Keep A$99 and add more add-ons | Smallest change. | Pricing stays a report writer's, and add-on sprawl confuses buyers (the code already carries notes about honest cost disclosure). |

Also consider:

- **A catastrophe surge mode:** temporary capacity during declared events, priced per job. 2025
  showed how concentrated demand is (one state, a few events, 255,000 claims).
- **Lifetime deals:** `lib/lifetime-pricing.ts` exists. Review whether lifetime plans are still
  sold. They fit a tool, not a platform with running AI and storage costs.

Prices are a commercial decision and need customer interviews first. No figures are proposed.

### 3.3 Product priorities

Ranked by what moves panel KPIs, built on the audit's structural fixes.

| Priority | Build | Why it wins | Depends on |
| --- | --- | --- | --- |
| 1 | **One job, one store** (decision D-034) | Without it every gate, report and KPI counts different things. This is the foundation of the panel promise. | Owner decision (audit P1-6, I-1, I-2). |
| 2 | **Equipment record with sizing to the standard and day-rate billing** | Equipment day rates are what insurers query most. Encircle and Cotality already advertise sizing. | Priority 1. |
| 3 | **Stalled-drying alerts** | Catches a failing dry before the insurer does, and saves a revisit. Office managers check exactly this. | Single readings store. |
| 4 | **Cycle-time and evidence KPIs per job and per insurer** | This is what panel managers judge. Show the contractor their own scorecard before the insurer does. | Priority 1. |
| 5 | **Insurer-network intake** | Loop Logics' main advantage. Start with the one panel the pilot customers use most. | Priorities 1 and 4. |
| 6 | **Push and email notifications on assignment** | Steps 3 and 9 of the job flow depend on the technician knowing. Device tokens are stored but never read (audit P1-7). | None. |

**What to stop or pause:** new standalone modules, a second report path (the "Make a Report"
flow that bypasses the job record), and new AI features that do not feed the evidence stores.

### 3.4 Trust and certification

Insurers ask suppliers about security before they ask about features.

- **ISO 27001** (Loop Logics claims it) or SOC 2: start the readiness plan now. It takes
  months, and the audit's architecture and security findings are the gap list.
- **Merge Phill's `ra-ops-safety` branch** (error capture, health watch, data breach plan). The
  breach plan supports the OAIC notifiable data breach duties. Owner decision.
- **Publish a plain-English data page:** where data lives (Australia), who can see what, retention.

### 3.5 Go to market

| Option | Approach |
| --- | --- |
| **A. Queensland first (recommended)** | 87% of 2025 claims by count were in Queensland. Concentrate sales, case studies and support hours there, including the state's own 1989 asbestos rule, which the product already handles. |
| B. Through ANZIIF and panel training | Suncorp and ANZIIF are building a shared training model. Offer RestoreAssist as the tool that produces the evidence that training asks for. |
| C. Through accountants and Xero | Lower intent buyers. Use as a secondary channel. |

**Proof assets to build:** one published case study measuring insurer information requests per
claim before and after, and cycle time from first visit to invoice.

### 3.6 New Zealand

The product already handles NZ GST at 15% (`lib/gst-rules.ts`) and NZ locale formatting. Treat
NZ as phase two after the Queensland proof: same panel story, separate WHS regime (WorkSafe NZ),
which needs its own rules before any sales push.

---

## 4. Ninety-day plan (if option A is chosen in each area)

| Weeks | Product | Commercial |
| --- | --- | --- |
| 1–2 | Ship the committed audit fixes after review (sign-off, invoices, Xero, WHS gate, security). Approve or reject the credit-note migration. | Interview 10 Queensland contractors on panel KPIs and pricing. |
| 3–6 | Decision D-034, then the single equipment and readings stores. Notifications on assignment. | Draft tiered pricing from the interviews. Start ISO 27001 readiness. |
| 7–10 | Equipment sizing, stalled-drying alerts, per-job KPI view. | Two pilot customers on the new tiers. Measure information requests per claim. |
| 11–13 | First insurer-intake integration, scoped with a pilot customer's panel. | Publish the first case study. |

**How to know it worked:**

- Fewer insurer information requests per claim for pilot customers.
- Shorter time from first visit to invoice.
- Revenue per customer above the A$99 plan, with no increase in churn.
- The ten-step job-flow walk passing end to end on a fresh database.

---

## 5. Decisions needed from Phill

1. Adopt the "panel-ready" positioning (§3.1)?
2. Move from report allowances to per-business job tiers with unlimited users (§3.2)?
3. Approve decision D-034, one job record and one store per evidence type (§3.3)?
4. Start ISO 27001 or SOC 2 readiness, and merge `ra-ops-safety` (§3.4)?
5. Queensland-first go to market (§3.5)?
6. Rule on RA-8844 so the standard edition can appear correctly on customer pages (§3.1).

---

## Sources

- Insurance Council of Australia, [Hail events push extreme weather costs to $4.8 billion in 2025](https://insurancecouncil.com.au/wp-content/uploads/2026/04/20260421-Hail-events-push-extreme-weather-costs-to-4.8-billion-in-2025.pdf) (April 2026); [Extreme weather cost $3.5 billion in 2025](https://insurancecouncil.com.au/resource/extreme-weather-cost-3-5-billion-in-2025) (January 2026)
- Insurance News, [Suncorp finalises list of home repairs partners](https://insurancenews.com.au/daily/suncorp-finalises-list-of-home-repairs-partners); [Training scheme to help home repairers meet expectations](https://www.insurancenews.com.au/the-professional/training-scheme-to-help-home-repairers-meet-expectations); [IAG acts to end claims "triangle of confusion"](https://www.insurancenews.com.au/insurtech/iag-acts-to-end-claims-triangle-of-confusion)
- iTnews, [IAG uses GenAI to decide whether to send tradies for make-safe repairs](https://www.itnews.com.au/news/iag-uses-genai-to-decide-whether-to-send-tradies-for-make-safe-repairs-619245)
- ASIC, [Home insurance claims handling improvements need to go further](https://asic.gov.au/about-asic/news-centre/articles/home-insurance-claims-handling-improvements-need-to-go-further-asic-says/)
- QBE, [Preferred property builders and restorers](https://www.qbe.com/au/brokers/claims/preferred-property-builders-and)
- Loop Logics, [Insurance builders](https://looplogics.com/solutions/insurance-builders/)
- Encircle pricing listings: [Capterra](https://www.capterra.com/p/160202/Encircle/pricing/), [TrustRadius](https://www.trustradius.com/compare-products/encircle), [FitGap](https://us.fitgap.com/products/021681/encircle), [G2](https://www.g2.com/products/encircle/pricing)
- Competitor and standards sources: see the platform audit's Sources section.
