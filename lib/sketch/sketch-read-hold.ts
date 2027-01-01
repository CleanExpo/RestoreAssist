/**
 * RA-1707 / P0-2: what one workspace sketch read holds against the daily
 * budget while it runs. It must be at least sketchReadWorstCaseUsd() in
 * lib/services/ai/import-sketch-from-image.ts (RA-9232: a hold is the worst
 * case of the call, never an average); a test keeps it so as the prompt grows.
 * The real cost replaces it when the read finishes.
 */
export const SKETCH_READ_HOLD_USD = 0.04;
