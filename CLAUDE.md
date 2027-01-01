@AGENTS.md

# RestoreAssist

Job system for Australian and New Zealand restoration contractors: one job
carries site capture, evidence, sketch, report, scope and invoice. Next.js App
Router, Prisma, 221 models, ~3,200 TypeScript files.

## Act on the request

When Phill asks for something, deliver the whole thing, not the smallest version of it: research how the best teams do it, then design it, build the back end, wire it up and test it end to end. Go past the literal ask. Add what he hasn't thought of, and show him what is possible that he didn't know about. Never ask whether to do the next step of something he has already asked for. Stop and ask only before you spend money, change production or live data, use or create a secret, delete something, or merge. If a detail is missing, pick the sensible default, say which one in one line, and keep going.

## Read before you write

Claude Code auto-loads this file, `AGENTS.md` and `.claude/rules/*.md` — nothing
else. Everything below has to be opened deliberately.

| Read | When |
| --- | --- |
| `.claude/RULES.md` | **Before any change to auth, data, billing, AI calls, or `lib/progress/**`.** 33 rules, most written after an incident. Also lists the owner-gated actions no agent may execute. |
| `.claude/JOB-FLOW-WALK.md` | **Planning or finishing any ticket that changes one of the ten job-flow steps.** The finish line, how to tell, and the recorded walk. |
| `.claude/STANDARDS.md` | IICRC citations, copyright guard, `standardCite()`. |
| `AGENTS.md`, "Founder rulings, Phill McGurk, 14/12/2026" | **Before citing the water damage standard or changing any text a customer can see.** |
| `.claude/DESIGN.md` | Brand tokens and UI conventions. |
| `.claude/TESTING.md` | What runs where, and which globs CI actually picks up. |
| `.claude/ARCHITECTURE.md` | Where a thing belongs before you add it. |
| `docs/architecture/RESTOREASSIST-DECISIONS.md` | D-001 onward. A decision here outranks a plausible-sounding alternative. |
| `docs/session-handoffs/index.md` | What the last session left running. |

## Single sources of truth

Each of these has one owner and several tempting near-duplicates. Import the
owner; do not re-derive the value.

| Concern | Owner | Not |
| --- | --- | --- |
| GST and currency | `lib/gst-rules.ts` (AU 10%, NZ 15%) | a hardcoded `0.1`, `?? 10`, or `/ 11` |
| Locale formatting | `lib/locale/format.ts` | `lib/formatters.ts`, which pins `en-AU` |
| IICRC citations | `standardCite()` in `lib/nir-standards-mapping.ts` | a hand-typed edition or year |
| Brand colour | `app/globals.css` `--color-brand-*` | a hex literal in a component |
| Room identity | `SketchRoom`, keyed by `fabricObjectId` | a free-text room name column |
| Stripe API version | `STRIPE_API_VERSION` in `lib/stripe.ts` | a second `apiVersion:` literal; one drifted four versions behind unnoticed |

## Costly to get wrong here

- **Prisma `onDelete: SetNull` on evidence.** Deleting a `SketchRoom` does not
  fail and does not cascade — it silently blanks the room link on pins,
  moisture readings and hazards. Detach instead; see `partitionStaleRooms()`.
- **Token-gated routes** (`/sign`, `/capture`, `/invite`, `/invoices/public`,
  `/portal/<token>`) are protected only by the secrecy of the URL. They must
  serve `noindex`, and `robots.txt` must not `Disallow` them — a Disallow stops
  the crawler reading the `noindex`.
- **`gitleaks --no-git` ignores `.gitignore`.** Verify against a
  `git checkout-index` export, which is what CI scans.
- **Merging to `main` deploys production.** The DigitalOcean app auto-deploys
  on push to `main` (about 16 minutes); `/api/health` reports the live
  `deploymentSha`. `deploy-production.yml` is not the release path.

## Release sign-off

Before signing off a release, run /full-journey-audit from the skills library; standard LIVE AND PROVEN.

## Australian and New Zealand English

Product copy, comments and documentation use AU/NZ spelling — `organisation`,
`colour`, `authorised`. `npm run check:au-english` enforces it. Identifiers and
API fields keep whatever spelling the code already uses.

## Review lane

Use whichever independent reviewer the release gate (`pr-release-gate`) currently accepts. This
file does not name a vendor: lane choices change week to week, and a dated vendor rule here once
blocked every push (it banned the only working reviewer). If the founder gives a newer lane
instruction in the session, that instruction wins. If no lane works, record the exact error as a
named blocker and keep doing the build and test work that needs no review.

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
