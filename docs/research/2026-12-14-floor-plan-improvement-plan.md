# Floor Plan — Review and Prioritised Improvement Plan

**Date:** 14/12/2026
**Scope:** The Floor Plan tab (`components/sketch/**`, `lib/sketch/**`, `/api/inspections/[id]/sketches/**`, the RoomPlan plugin), compared with the restoration products ANZ crews actually meet.
**Builds on:** `2026-08-02-floor-plan-sketching-competitive-ux-research.md` (US product deep dives), `2026-08-02-floor-plan-sketch-implementation-notes.md`, `2026-08-17-restoreassist-sketch-studio-encircle-workflow-parity.md`.
**Job-flow steps touched by the plan:** 4 (room by room on site), 7 (report), 9 (daily readings and equipment).

**How this was produced.** I read the code, schema, docs and tests, and ran web research on current competitors. I did **not** run the editor in a browser or on a LiDAR device, so the UX findings come from the code, not from watching someone use it. Each finding names the file it came from. Finding F1 is a code-reading result. Confirm it with a failing test before fixing it.

---

## 1. Verdict in one paragraph

The floor plan is not short of features. It already has room and wall tools, L and T templates, doors, windows and missing walls placed on walls, dimension lock, damage zones, equipment symbols, moisture and photo pins, underlay import with custody controls, AI import from a hand sketch, homeowner self-capture, a native Apple RoomPlan plugin, an offline save queue, multi-floor tabs and branded PDF output. There are about 900 unit tests and 5 e2e specs behind it. Most leading products have only part of that list. **The gap is not breadth. It is three things:**

1. Some measurements a technician enters are thrown away: length and width on the job form are not saved, and LiDAR wall heights are dropped. (Wall area is not billed from the plan, but that was a deliberate decision. See F1.)
2. A field technician has too many tools and modes in front of them.
3. Moisture and equipment data sit in parallel stores, so the day-by-day drying story, the part insurers pay on, is harder to tell than it should be.

Fix those, and make entry faster. The first speed step, an auto-built plan from a room list, is now built (section 6).

---

## 2. What exists today (architecture)

| Layer | What it is | Notes |
| --- | --- | --- |
| Editor | `SketchEditorV2.tsx` (4,957 lines, ~161 React hooks) + `SketchCanvas.tsx` (3,402 lines), Fabric.js | Mounted from `app/dashboard/inspections/[id]/page.tsx` under the alias `SketchEditor` |
| Toolbar | `SketchDockToolbar.tsx`: 16 tools + Quick edit / Advanced draw modes | Select, Room, Wall, Door, Window, Missing wall, Affected area, Damage marker, Equipment, Markup, Label, Arrow, Measure, Moisture, Photo, Pan |
| Storage | `ClaimSketch` per floor: Fabric JSON in `sketchData`, plus `moisturePoints` / `equipmentPoints` JSON | Derived on save into `SketchRoom` (stable `fabricObjectId`), `SketchElement`, `EvidencePin` |
| Room graph | `lib/sketch/sync-room-graph.ts` | Detach, not delete (`detachedAt`) protects evidence links. Good design |
| Trust | Provenance firewall (`operator_measured` / `underlay_reference` / `ai_suggested`), confirm step, correction history, underlay custody and watermark | Only operator-measured rooms are billed (`sketch-estimate-extractor.ts`) |
| Capture | Manual, underlay image/PDF, AI import from hand sketch, RoomPlan (`ios/App/App/Plugins/RoomPlanPlugin.swift`), homeowner token capture | RoomPlan is iOS LiDAR only, behind a feature check |
| Output | Server-rendered PNG, sketch PDF with north arrow, scale bar and legend, per-room moisture crop page, scope export, estimate seeding | |
| Offline | Debounced saves, then an offline queue (`nir-sync-queue`), stale-revision 409 handling | Capture mode has no offline queue |

---

## 3. Findings

### Correctness: measurements that do not reach the money

**F1. Wall area is not billed from the plan. This is a decision, not a bug (corrected 14/12/2026).** The first draft of this report called it a defect. Wrong: commit `d9d8255c4` (RA-7610, 23/09/2026, co-authored by the founder) deliberately stopped the sketch save writing `SketchRoom.heightM` ("stop billing height"). A test pins that behaviour (`sync-room-graph.test.ts`, "does not copy fabric ceiling height onto the room-graph node (billing)"). The ceiling height is still kept on the drawing (`data.ceilingHeightM`) for display and volume. Billing wall area from the plan is a product decision for the owner, not a fix. The reason is not written in `RESTOREASSIST-DECISIONS.md`; it should be.

**F2. RoomPlan scans drop the wall height.** `RoomPlanPlugin.swift` has `surface.dimensions.y` for every wall, but neither `roomplan-to-fabric.ts` nor `ingest-roomplan.ts` turns it into `ceilingHeightM`. A LiDAR scan should give the most trustworthy ceiling height in the product, and today that value is thrown away.

**F3. There is no default ceiling height.** Most ANZ residential ceilings are 2.4 m, with 2.55–2.7 m in newer builds. With no default, a drawn room has no volume. (The auto-built plan below now applies a default and flags it.)

**F4. Moisture lives in three places.** These are `ClaimSketch.moisturePoints` (JSON), `SketchMoistureReading` (sketch-scoped rows) and `MoistureReading` (job rows, linked via `jobMoistureReadings`). They are joined by back-fills (`scripts/backfill-moisture-reading-sketch-room.ts`) and sync code (`moisture-readings-sync.ts`). This is the "same data, two tables, readers disagree" class (`data-source-ssot` skill). It blocks a reliable day-over-day drying map.

**F5. Equipment is only JSON.** `ClaimSketch.equipmentPoints` has no room link, no placed or removed dates, and no asset id. Equipment-days are among the most disputed lines on a water job. The plan shows where a dehumidifier was, but cannot prove how long it ran in which room.

### Field UX

**F6. Too many tools for a technician in wet socks.** The dock has 16 tools, two editor modes, and sub-pickers (damage library, severity, affected-area category, equipment type, room template). Leading field apps show 4–6 actions and hide the rest. Quick edit / Advanced is the right idea. The next step is to build the default around the job, not the drawing.

**F7. The defaults are US, not ANZ.** The default tap room is 3.86 m square (`room-defaults.ts`), which is Xactimate's 12′8″. An ANZ bedroom is closer to 3.0 × 3.0 to 3.6 m. Imperial parsing is fine to keep, but metric should be the only thing shown. I found no ANZ room-name preset list (Ensuite, Laundry, WIR/Robe, Rumpus, Powder room, Alfresco, Garage, Sub-floor). Room colour labels exist, but naming is free text.

**F8. No dimension capture from tools technicians already carry.** magicplan syncs Leica DISTO and Bosch GLM lasers ([Leica](https://magicplan.app/integrations/leica-disto-laser-measures), [Bosch](https://magicplan.app/integrations/bosch-laser-measures)) and Tramex meters ([Tramex](https://magicplan.app/blog/magicplan-and-tramex-announce-integration-for-moisture-measurement)). Here, `lib/capacitor-bluetooth-bridge.ts` exists, but its own header says it is "NOT REACHED TODAY": both meters are `VENDOR_PENDING`.

### Technical quality

**F9. The editor is a god component.** About 8,400 lines across two files, with ~161 hooks in one component. The many `ra####` regression test files (stale room, race, reload conflict, first-save remount) show that changes here keep breaking state. That is the cost of the size, not of any one bug.

**F10. Dead code that still costs reviewers.** `SketchEditor.tsx` (v1, 847 lines) and `SketchToolbar.tsx` are still exported. The comment in `app/dashboard/inspections/[id]/page.tsx` says v1 was kept "for one release cycle" in April 2026. The `LidarScan` / `FloorPlan` Prisma models (point-cloud era) have no `prisma.` callers that I found. The `/api/inspections/[id]/floor-plan` Cloudinary upload runs alongside the custody-controlled underlay route.

---

## 4. What the market does (and what matters in ANZ)

| Product | What they do well that is relevant here |
| --- | --- |
| magicplan | Typed dims + lock, room assembly snap, Bluetooth laser (PrecisionLink) and Tramex meter sync, day-over-day moisture maps, AI "Affected Areas" on walls in 3D ([affected areas](https://magicplan.app/product/affected-areas), [moisture mapping](https://magicplan.app/product/moisture-mapping)) |
| Encircle | Video-walk scan to a 2D plan in about 2 h (vendor claims ~95%, ~97% with LiDAR), readings taken before the plan arrives, room crop for moisture maps, works offline ([FAQ](https://help.encircleapp.com/hc/en-us/articles/12200869740557-Encircle-Floor-Plan-FAQ)) |
| Xactimate / XactRestore | Room-first drawing, one-tap default room, red-diamond resize, readings per room ([XactRestore](https://www.verisk.com/products/xactrestore/)) |
| DocuSketch / Hover | Capture in the field, plan made by a service. Field users never draw |
| Loop Logics (ANZ) | Insurer-network connections and an auditable job record for ANZ insurers. I found no public evidence of a floor-plan or moisture-map tool ([site](https://looplogics.com/solutions/insurance-jobs/)) |

**What that means for ANZ.** The US leaders compete on Xactimate ESX export, which matters less to ANZ insurers and builders. The ANZ products I could find compete on insurer workflow, but none showed a strong plan-based drying record. **So the place to win in ANZ is to tie the plan to the drying record and the invoice, with measurements that are provably real.** That is where this codebase's provenance and custody work is already ahead.

---

## 5. Prioritised plan

Each item is sized for one PR or a short series. "Done when" lines follow `.claude/JOB-FLOW-WALK.md`: the named role does the step on real screens.

### P0: Make every measurement count (correctness, about 1–2 weeks)

| # | Change | Where | Done when |
| --- | --- | --- | --- |
| P0-1 | **Owner decision first:** should wall area (perimeter × ceiling height) be billed from the plan? It was switched off on purpose in RA-7610. If yes, write the reason into the decisions log, then persist `heightM` and update the pinned test | `lib/sketch/sync-room-graph.ts`, `RESTOREASSIST-DECISIONS.md` | The owner has ruled, and the ruling is recorded |
| P0-2 | Carry RoomPlan wall height into `ceilingHeightM` (median of wall heights), so a scan gives height with no typing | `RoomPlanPlugin.swift` encode → `roomplan-to-fabric.ts` | A LiDAR scan lands rooms with heights |
| P0-3 | Floor-level default ceiling height for hand-drawn rooms (the auto-built plan already does this) | `room-defaults.ts`, floor tabs | New rooms show a volume. The report marks defaulted heights |
| P0-4 | Save length and width on affected areas. The technician form collects them but only the area is stored, so the plan cannot rebuild a room's true shape from the job | `AffectedArea` (migration), draft-snapshot zod schema | A room typed on the form appears in the plan at its true shape |
| P0-5 | ANZ defaults: tap room 3.0 × 3.0 m, metric-only display, ANZ room-name chips | `room-defaults.ts`, `SketchSelectionPanel.tsx` | Naming a room is one tap |

### P1: Field speed (about 3–5 weeks)

| # | Change | Why |
| --- | --- | --- |
| P1-1 | **Job-shaped tool rail.** Default to 5 actions: *Room*, *Door/Window*, *Moisture*, *Photo*, *Equipment*. Everything else goes under "More". Choose by job stage: on first visit, geometry comes first; on re-attendance (step 9), open straight into Moisture with the plan locked | F6. A re-attending technician should never see wall tools |
| P1-2 | **Lock the plan once confirmed.** After "Mark complete", geometry is read-only by default and unlocks on purpose. Pins and readings stay editable | Stops accidental drags that change billed m² on day 3 |
| P1-3 | **Bluetooth laser into the dimension field.** Start with Leica DISTO and Bosch GLM, using the existing `@capacitor-community/bluetooth-le` bridge. A reading fills the focused L/W/wall field | F8. This is what makes manual drawing as fast as scanning for small losses |
| P1-4 | **Per-room checklist strip.** For each room show: named, measured, height, category, readings, photo. This builds on `SketchRoomCoveragePanel` / `rooms-needing-measurement.ts`, so add no new data | One glance tells the technician what is left before leaving site |
| P1-5 | **Capture-mode offline.** The homeowner/token path has no offline queue. Add a local draft (IndexedDB) and replay | Homeowners on poor mobile coverage lose work today |

### P2: The ANZ differentiator, a plan-based drying record (about 4–6 weeks)

| # | Change | Why |
| --- | --- | --- |
| P2-1 | **One moisture store.** Make `MoistureReading` (with `sketchRoomId` + plan coordinates) the single owner. Make `moisturePoints` JSON and `SketchMoistureReading` read-through, then retire them with a two-step migration | F4. This has to come before P2-2 |
| P2-2 | **Daily drying map.** The same plan with a day slider. Each point is coloured against its dry standard, wet → drying → dry, and the room fill follows. The PDF gets a "Day 1 / Day N" page per affected room | This is the evidence an insurer assessor actually reads |
| P2-3 | **Equipment as records.** Placed and removed timestamps, room link, optional asset tag. Equipment-days are calculated from the record, not typed | F5. Equipment-days you can defend |
| P2-4 | **Affected height on walls.** For each affected wall, record the wet height or flood-cut height in mm. This gives plasterboard m² removed and skirting lm, which feed scope | A practical, 2D version of magicplan's 3D Affected Areas |
| P2-5 | **Drying-chamber suggestion.** From room volume (area × height, now real after P0) and the water category, suggest equipment counts. The technician confirms. Cite standards only via `standardCite()` | Uses the geometry already captured. Keep it a suggestion, never automatic |

### P3: Engineering health (in parallel, small slices)

| # | Change |
| --- | --- |
| P3-1 | Delete `SketchEditor.tsx` v1 and `SketchToolbar.tsx`. Remove the unused `LidarScan` / `FloorPlan` models after confirming production holds no rows (owner-gated migration). Route the old `/floor-plan` upload through the underlay custody path or retire it |
| P3-2 | Split `SketchEditorV2` along seams that already exist: a save/sync hook (queue, 409, revision), a floors hook, a capture/ingest hook (RoomPlan, underlay, AI), and a panel controller. Move one per PR, keep behaviour identical, and keep the regression tests green |
| P3-3 | Add the floor-plan job-flow walk (steps 4 → 7 → 9) to `e2e/walkthrough/`. It should cover drawing a room, setting the height, taking readings, seeing them in the report and the estimate, then re-attending and adding readings |

### Deliberately not recommended

- **3D views and full CAD.** They add cost and the field user gains nothing.
- **Video-walk cloud scanning (Encircle-style).** RoomPlan plus manual drawing plus a laser covers ANZ needs without a processing service.
- **ESX/FML export now.** Build it only when an ANZ insurer or builder customer asks for it. The 17/08/2026 parity doc already rules out faking it.
- **Matterport.** It is already excluded by the RoomPlan plan.

---

## 6. Built on 14/12/2026: auto floor plan from a room list

The first "intelligent" step is built on local `main` and not yet pushed. No competitor I found builds a whole plan from rooms the technician has already typed. magicplan and Xactimate draw one room at a time; Encircle needs a video walk and a processing wait.

**What the technician does.** On an empty floor, choose **Build from a room list** (marked *Fastest*). Type, paste or dictate rooms, one per line: `Kitchen 4.2x3.6`, `Lounge 5 by 4.5 h2.7`, `Bed 2 3000x3200`, `Bathroom 6.25 m2`. Or tap **Use the N rooms on this job** to pre-fill from the inspection's affected areas. A to-scale preview updates as they type. **Build floor plan** places every room, wall and door on the canvas, fitted to the screen.

**What it does for them.**
- **Reads real field input:** metres or millimetres, `x`, `×` or `by`, a decimal comma, ceiling height (`h2.7`, `x2.7`, `ceiling 2.7`, `2.7 high`), several rooms on one line, and bullets.
- **Sorts rooms the way an ANZ house is built:** a front band (garage, laundry, kitchen, dining, living, alfresco), the hallway as the spine, and a private band (master, then its ensuite, bedrooms with shared bathrooms between them). It centres both wings on the hall.
- **Adds doors with real rules:**
  - Hallway doors swing into the room.
  - The ensuite opens from its own bedroom only.
  - The hall opens into the open-plan living area once.
  - Kitchen, dining and living are joined by open gaps.
  - The laundry opens into the kitchen or garage, and the alfresco from the living room.
  - Every room is checked for a way in. It never routes access through a bathroom, and a room with no sensible door is named for the technician.
- **Never invents a size:**
  - A room without a size is listed for the technician to finish.
  - An area-only room is drawn square and flagged amber.
  - Sizes are locked, so dragging a room moves it but cannot stretch it.
- **Creates the plan through the same code as the drawing tools:** the Room and Door factories and room-edge hosting. The plan therefore saves, syncs to `SketchRoom`, re-anchors doors on drag, reports and bills exactly like a hand-drawn one. Rooms are `operator_measured` because the technician typed the sizes.

**Files.** `lib/sketch/room-list-parser.ts`, `lib/sketch/auto-layout.ts`, `lib/sketch/auto-plan-canvas.ts`, `components/sketch/SketchAutoPlanBuilder.tsx`; wiring in `SketchStartOverlay.tsx`, `SketchCanvas.tsx` (`placeAutoPlan`), `SketchEditorV2.tsx` and the inspection page (`roomSeeds`).

**Evidence.**
- 47 new unit tests pass, and the full sketch suite passes (155 files, 1,568 tests).
- Lint is clean and type-check is clean for these files. The only remaining type error is pre-existing, in `app/dashboard/inspections/page.tsx`.
- Checked in the browser on the real `SketchCanvas`: 12 rooms and 24 openings placed, no console errors, the saved room data is operator-measured with exact areas, the server's room sync reads all 12 rooms, and dragging a room carries its doors.
- Not walked end to end on the inspection page, because no local database was running.
- `check-visuals` lists the live preview SVG as `inline-svg-art`. It lists the main canvas and the existing sketch layers the same way, and the check is in report mode.

**Next on this track.**
1. P0-4: save length and width, so pre-filled rooms keep their true shape.
2. Voice entry through the existing voice path.
3. "Add rooms to an existing plan", which snaps new rooms to the current layout.
4. Two-storey plans: rooms marked "upstairs" go to the next floor tab.
5. The recorded job-flow walk (step 4) on a local walk database.

## 7. Suggested order

1. **P0-1 (owner ruling), then P0-2 → P0-4** first. They are small, they stop measurements being thrown away, and they make P2-5 possible.
2. **P3-1** alongside, as a cheap clean-up.
3. **P1-1, P1-2, P1-4**, so the editor feels simple.
4. **P2-1, then P2-2 and P2-3**. This is the product story: "the plan is your drying record".
5. **P1-3 (laser)** and **P2-4 / P2-5** as capacity allows.
6. **P3-2** continuously, one extraction at a time.

## Sources

- [magicplan moisture mapping](https://magicplan.app/product/moisture-mapping), [affected areas](https://magicplan.app/product/affected-areas), [Tramex integration](https://magicplan.app/blog/magicplan-and-tramex-announce-integration-for-moisture-measurement), [Leica DISTO](https://magicplan.app/integrations/leica-disto-laser-measures), [Bosch](https://magicplan.app/integrations/bosch-laser-measures)
- [Encircle Floor Plan FAQ](https://help.encircleapp.com/hc/en-us/articles/12200869740557-Encircle-Floor-Plan-FAQ)
- [Verisk XactRestore](https://www.verisk.com/products/xactrestore/)
- [Loop Logics: insurance jobs](https://looplogics.com/solutions/insurance-jobs/), [restoration builders](https://looplogics.com/solutions/restoration-builders/)
- Earlier US deep dives: `docs/research/2026-08-02-floor-plan-sketching-competitive-ux-research.md`
