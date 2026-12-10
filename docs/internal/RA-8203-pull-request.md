## Summary

RA-8203 concierge: **client portal** help (`POST /api/portal/concierge/chat`) and **contractor pilot** (`POST /api/concierge/contractor/chat`), flag-gated (404 when off), rate-limited, grounded on client-help / pilot-help corpora.

## Linear

https://linear.app/unite-group/issue/RA-8203

## Key SHAs

- `684dfa28b` — client portal concierge
- `521a51526` — contractor pilot concierge

## Environment (staging / prod)

- `OPENROUTER_API_KEY` (platform)
- `CLIENT_CONCIERGE_ENABLED`, `NEXT_PUBLIC_CLIENT_CONCIERGE_ENABLED`
- `CONTRACTOR_CONCIERGE_ENABLED`, `NEXT_PUBLIC_CONTRACTOR_CONCIERGE_ENABLED`

## Test plan

- [ ] CI: `.github/workflows/ra-8203-concierge-gates.yml`
- [ ] `npx vitest run app/api/portal/concierge/chat/__tests__/route.test.ts app/api/concierge/contractor/chat/__tests__/route.test.ts lib/portal/concierge/__tests__ lib/concierge/contractor/__tests__`
- [ ] Staging walkthrough with flags on (Kalach/DRC pilot)

## Merge note

This branch includes broader program commits (~68 vs `main`). Prefer concierge-only review using the SHAs above, or a sliced PR if release ops require it.