/**
 * Knowledge Factory — RestoreAssist's own restoration IP.
 * See docs/architecture/knowledge-factory.md for the design and roadmap.
 */

export * from "./types";
export { ALL_ATOMS } from "./atoms";
export { FACTS } from "./facts";
export { SOURCES, getSource, citeSource } from "./sources";
export { runKnowledgeFactory, evaluateCondition } from "./engine";
export type { FactoryResult, ScopeLine, ClearanceTest, Question } from "./engine";
export { calibrate, priorFor, update, lowerBound, upperBound, mean, PROMOTION, REVIEW_LINE, TIER_PRIOR } from "./calibration";
export type { AtomStanding, Belief, Outcome } from "./calibration";
export { scorecard, isFullChain } from "./scorecard";
