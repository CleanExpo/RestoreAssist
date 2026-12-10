---
name: premium-visuals-spm-sda
description: >-
  Customer-visible pages: Premium Visual Standard (AGENTS.md), SPM spec before
  build, SDA evidence gate. Use for marketing, landing, pricing, public routes,
  or when adding motion, hero video, or media.
---

# Premium visuals — SPM → build → SDA

> **Hard rule (Phill, 2 Nov 2026):** Customer-visible pages fail CI if they violate `check-visuals`. No code-drawn graphics; real media only; `@cleanexpo/premium-visuals` patterns.

## When this skill applies

- Any route under marketing / public layout
- New hero, carousel, testimonial, or page transition
- New image or video asset on a customer page

## Protocol

1. **SPM** — Spec before build: media plan + `media.prompts.json` entries; list assets in `media.manifest.json` (`source`, `credit`, `alt`).
2. **Build** — Start from `scripts/premium-visuals/marketing-page.template.tsx.txt`; use `PremiumHero`, `MotionSection`, `Carousel`; `navigateWithTransition` / View Transitions; honour `prefers-reduced-motion`.
3. **Type** — Fraunces + Manrope + JetBrains Mono via next/font (no Inter/Roboto/Arial).
4. **Budgets** — AVIF/WebP ≤ 450 KB, video ≤ 6 MB, no PNG/JPG > 80 KB, no `.mov`.
5. **SDA gate** — `skills/visual-qa`, `sda_evidence_gate.py`: Playwright 390/768/1440, reduced-motion, video frame review. Non-zero = HOLD.
6. **Generate media** — `npx generate-media --prompts media.prompts.json` (dry run default; `--go` only with keys in env, never print keys). Blender: `npx blender-render model.glb --id <id>`.

## Must pass before PR

```bash
npm run check-visuals
# SDA rubric per visual-qa skill when page is customer-facing
```

## Replaces

Do not use `design-intelligence` scraper flows or BMAD UX theater for shipping pages — use this skill + `design-system` only for token lookup.

## Reference

- `AGENTS.md` — Premium Visual & Motion Standard
- `scripts/premium-visuals/`