/**
 * Finishing Engine question bank — room and moisture-reading questions.
 *
 * Source of truth: the `finishing-engine` skill in CleanExpo/skills-library
 * (references/question-bank-v0.json, PR #450). This file mirrors version v0
 * for the room, moisture_reading_record and moisture_reading_photo element
 * types only. Change the bank there first, bump its version, then mirror it
 * here. Never edit a question in place.
 *
 * clauseRef is copied verbatim from the bank (which copies it from this
 * repo's standards mapping) or null where no clause is mapped yet. The S500
 * edition update is PR #2874; do not change clause text here.
 */

export const QUESTION_BANK_VERSION = "v0" as const;

export type BankElementType =
  "room" | "moisture_reading_record" | "moisture_reading_photo";

export type BankQuestionType = "yes_no" | "choice" | "score";

export interface BankQuestion {
  readonly id: string;
  readonly elementType: BankElementType;
  readonly type: BankQuestionType;
  readonly options: readonly string[];
  readonly clauseRef: string | null;
  readonly question: string;
}

export const ROOM_WALK_QUESTIONS: readonly BankQuestion[] = Object.freeze([
  {
    id: "PHO-01",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question:
      "Is the meter's screen legible in the photo (no glare, blur or obstruction)?",
  },
  {
    id: "PHO-02",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Is the meter's make or model visible in the photo?",
  },
  {
    id: "PHO-03",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10",
    question: "Is a numeric reading value visible on the meter screen?",
  },
  {
    id: "PHO-04",
    elementType: "moisture_reading_photo",
    type: "choice",
    options: ["PERCENT_MC", "WME", "RH", "CELSIUS", "not visible"],
    clauseRef: "S500:2021 §10",
    question: "Which unit does the meter screen show?",
  },
  {
    id: "PHO-05",
    elementType: "moisture_reading_photo",
    type: "choice",
    options: [
      "pin",
      "non_invasive",
      "hygrometer",
      "infrared",
      "not identifiable",
    ],
    clauseRef: null,
    question: "Which meter type is shown?",
  },
  {
    id: "PHO-06",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §9.2.5",
    question:
      "Is the material being measured visible in the photo (meter placement on the surface)?",
  },
  {
    id: "PHO-07",
    elementType: "moisture_reading_photo",
    type: "choice",
    options: [
      "drywall",
      "wood",
      "carpet",
      "concrete",
      "other",
      "not identifiable",
    ],
    clauseRef: "S500:2021 §10",
    question: "Which material is being measured?",
  },
  {
    id: "PHO-08",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §9.2.5",
    question: "Does the photo carry a capture timestamp?",
  },
  {
    id: "PHO-09",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §9.2.5",
    question: "Does the photo carry a GPS geotag?",
  },
  {
    id: "PHO-10",
    elementType: "moisture_reading_photo",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10",
    question:
      "Does the extracted reading value match the value entered on the record?",
  },
  {
    id: "REC-01",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Does the reading record a specific location (findable again)?",
  },
  {
    id: "REC-02",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10",
    question: "Does the reading record the material measured?",
  },
  {
    id: "REC-03",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Does the reading record surface or subsurface depth?",
  },
  {
    id: "REC-04",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10",
    question: "Does the reading record its unit?",
  },
  {
    id: "REC-05",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Does the reading name the meter (vendor or model)?",
  },
  {
    id: "REC-06",
    elementType: "moisture_reading_record",
    type: "choice",
    options: ["WITHIN GOAL", "MONITORING", "ABOVE GOAL", "REFERENCE"],
    clauseRef: "S500:2021 §10",
    question: "Where does this reading sit against the material's drying goal?",
  },
  {
    id: "REC-07",
    elementType: "moisture_reading_record",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Is the reading tied to a room on the floor plan?",
  },
  {
    id: "ROO-01",
    elementType: "room",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10",
    question: "Does the room have at least one valid moisture reading?",
  },
  {
    id: "ROO-02",
    elementType: "room",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Does the room record its flooring material?",
  },
  {
    id: "ROO-03",
    elementType: "room",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: null,
    question: "Does the room record a measured affected area?",
  },
  {
    id: "ROO-04",
    elementType: "room",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §10.4.1",
    question: "Does the room record its water category?",
  },
  {
    id: "ROO-05",
    elementType: "room",
    type: "choice",
    options: ["unknown", "wet", "drying", "dry"],
    clauseRef: null,
    question: "What is the room's drying status?",
  },
  {
    id: "ROO-06",
    elementType: "room",
    type: "yes_no",
    options: ["yes", "no"],
    clauseRef: "S500:2021 §9.2.5",
    question: "Is the room's affected area photographed?",
  },
]);

const BY_ID: ReadonlyMap<string, BankQuestion> = new Map(
  ROOM_WALK_QUESTIONS.map((q) => [q.id, q]),
);

/** The bank question for an id, or undefined when the id is not in v0. */
export function bankQuestion(id: string): BankQuestion | undefined {
  return BY_ID.get(id);
}
