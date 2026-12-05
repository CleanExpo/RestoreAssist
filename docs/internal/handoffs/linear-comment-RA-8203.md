**Engineering Update — RA-8203 complete (client + contractor) — 30 Nov 2026**

**Status:** Pushed to GitHub · Not merged · Not deployed  
**Branch:** `program/full-functionality-waves-1-6`  
**Commit:** _(see latest on branch after contractor concierge commit)_  

**Completed (100% implementation scope)**

**Client portal concierge**
- `POST /api/portal/concierge/chat` + `PortalConcierge` on all client portal shells, signed-in `/portal`, public invoice view
- Env: `CLIENT_CONCIERGE_ENABLED`, `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED`

**Contractor pilot concierge (Kalach/DRC)**
- `POST /api/concierge/contractor/chat` + `ContractorConcierge` on dashboard (replaces floating Chatbot when flag on)
- Grounded on `lib/concierge/pilot-help.ts` (jobs, capture, Zoho, integrations, privacy, support escalation)
- Org summary: open job count + connected integration providers only
- Env: `CONTRACTOR_CONCIERGE_ENABLED`, `NEXT_PUBLIC_CONTRACTOR_CONCIERGE_ENABLED`

**Local verification — passed**
- `npm run test:unit -- --run lib/portal/concierge lib/concierge app/api/portal/concierge app/api/concierge` — **33** tests
- `npm run type-check` — **PASS**
- `npm run build` — **PASS**

**Still before “Done” in Linear**
- Staging flag enablement + Kalach smoke
- PR merge / CI
- Phil pilot sign-off

**Outcome:** RA-8203 product surfaces are implemented for both homeowners and contractors; ready for **In review** once staging is exercised.