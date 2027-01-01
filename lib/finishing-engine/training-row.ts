import { createHash } from "node:crypto";

import { QUESTION_BANK_VERSION, bankQuestion } from "./question-bank";

/**
 * Turn one answered room-walk check into a Finishing Engine training row
 * (label schema v0, skills-library finishing-engine skill).
 *
 * Founder rule, 17/12/2026: no client personal data is ever captured, and
 * training data never leaves Phill's own server. So this helper:
 *   - accepts only a bank question id and one of that question's own options
 *     (free text is refused, never stored);
 *   - hashes the inspection, room and technician ids, so a row cannot be
 *     joined back to a client record;
 *   - returns the row shape only. It writes nothing: no database, no file,
 *     no network. Storage lives on Phill's server, outside this app.
 */

export interface AnsweredCheck {
  questionId: string;
  inspectionId: string;
  roomId: string | null;
  /** Must be one of the bank question's options, e.g. "yes" or "no". */
  answer: string;
  /** The technician's user id; stored only as a hash. */
  technicianId: string;
  /** Basis for using this input in training, e.g. "internal-test-job". */
  consent: string;
  labelledAt: Date;
  appSha?: string;
}

export interface TrainingRow {
  example_id: string;
  question_id: string;
  question_bank_version: typeof QUESTION_BANK_VERSION;
  input: {
    surface: "record_json";
    ref: string;
    inspection_id: string;
    room_id: string | null;
  };
  model_answer: Record<string, never>;
  verdict: {
    answer: string;
    source: "human_review";
    clause_ref: string | null;
  };
  labeller: { kind: "technician"; id_hash: string };
  labelled_at: string;
  provenance: {
    app: "restoreassist";
    app_sha?: string;
    consent: string;
    split: "train" | "validation" | "test";
  };
  pii_redacted: true;
  storage: "local";
}

export type TrainingRowResult =
  { ok: true; row: TrainingRow } | { ok: false; reason: string };

/** An app id: letters, digits, dash and underscore only, no spaces. */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

/** 70 / 15 / 15 by job, so every row of one inspection lands in one split. */
export function splitForInspection(
  inspectionHash: string,
): "train" | "validation" | "test" {
  const bucket = parseInt(inspectionHash.slice(0, 8), 16) % 100;
  if (bucket < 70) return "train";
  if (bucket < 85) return "validation";
  return "test";
}

export function toTrainingRow(check: AnsweredCheck): TrainingRowResult {
  const question = bankQuestion(check.questionId);
  if (!question) {
    return { ok: false, reason: `unknown question id ${check.questionId}` };
  }
  if (!question.options.includes(check.answer)) {
    return {
      ok: false,
      reason:
        "answer is not one of the question's options; free text is never stored",
    };
  }
  for (const [name, value] of [
    ["inspectionId", check.inspectionId],
    ["technicianId", check.technicianId],
    ...(check.roomId === null ? [] : [["roomId", check.roomId]]),
  ] as const) {
    if (!ID_SHAPE.test(value)) {
      return { ok: false, reason: `${name} is not an app id` };
    }
  }
  if (!check.consent.trim()) {
    return { ok: false, reason: "no consent basis recorded" };
  }

  const inspectionHash = hash(`inspection:${check.inspectionId}`);
  const roomHash = check.roomId === null ? null : hash(`room:${check.roomId}`);
  const labelledAt = check.labelledAt.toISOString();

  return {
    ok: true,
    row: {
      example_id: hash(
        `${QUESTION_BANK_VERSION}:${question.id}:${inspectionHash}:${roomHash ?? "-"}:${labelledAt}`,
      ),
      question_id: question.id,
      question_bank_version: QUESTION_BANK_VERSION,
      input: {
        surface: "record_json",
        ref: `inspection/${inspectionHash}/room/${roomHash ?? "-"}`,
        inspection_id: inspectionHash,
        room_id: roomHash,
      },
      model_answer: {},
      verdict: {
        answer: check.answer,
        source: "human_review",
        clause_ref: question.clauseRef,
      },
      labeller: {
        kind: "technician",
        id_hash: hash(`user:${check.technicianId}`),
      },
      labelled_at: labelledAt,
      provenance: {
        app: "restoreassist",
        ...(check.appSha ? { app_sha: check.appSha } : {}),
        consent: check.consent.trim(),
        split: splitForInspection(inspectionHash),
      },
      pii_redacted: true,
      storage: "local",
    },
  };
}
