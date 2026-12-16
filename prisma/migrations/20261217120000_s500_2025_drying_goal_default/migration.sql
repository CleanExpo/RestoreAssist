-- Founder ruling (AGENTS.md, Phill McGurk, 14/12/2026): where the water damage
-- standard is cited, it is AS-IICRC S500:2025. Move the DryingGoalRecord
-- citation default to that edition. Same clause (§12.5.7, Verifying Drying
-- Goals). Default only: existing rows keep the text they were saved with.
ALTER TABLE "DryingGoalRecord"
  ALTER COLUMN "iicrcReference" SET DEFAULT 'AS-IICRC S500:2025 §12.5.7';
