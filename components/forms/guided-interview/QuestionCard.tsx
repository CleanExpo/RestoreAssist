/**
 * Question Card Component
 * Renders individual interview questions with appropriate input controls
 */

"use client";

import { useState, useCallback } from "react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { HelpCircle, Loader2, ArrowRight } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Question } from "@/lib/interview";
import { answerProblem, answerText, isBlank } from "@/lib/interview/answer-value";

/** What is on a card and not saved, and why it was not. */
export interface AnswerDraft {
  answer: unknown;
  problem: string | null;
}

interface QuestionCardProps {
  question: Question;
  /** What the card opens with: something left unsaved, or the saved answer. */
  initial?: AnswerDraft;
  /** The answer that is saved, which clearing the card does not remove. */
  saved?: unknown;
  /** Told of every change, so that leaving the card loses nothing. */
  onDraft?: (draft: AnswerDraft) => void;
  /** Rejects, with why, when the answer was not saved. */
  onAnswer: (answer: any) => Promise<void> | void;
  /** Which question this is, of those that are asked. */
  questionNumber?: number;
  totalQuestions?: number;
  progressPercentage?: number;
}

/**
 * Question Card Component
 */
export function QuestionCard({
  question,
  initial,
  saved,
  onDraft,
  onAnswer,
  questionNumber = 1,
  totalQuestions = 0,
  progressPercentage = 0,
}: QuestionCardProps) {
  const [answer, setAnswerState] = useState<any>(initial?.answer ?? null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [problem, setProblem] = useState<string | null>(initial?.problem ?? null);
  const [selectedItems, setSelectedItems] = useState<Set<string>>(
    new Set(Array.isArray(initial?.answer) ? initial.answer : []),
  );

  // A question with no choices of its own to offer is answered in words.
  const [lines, setLines] = useState(
    Array.isArray(initial?.answer) ? initial.answer.join("\n") : "",
  );

  // Nothing changes while an answer is being saved: what is on the card is
  // what was sent.
  const setAnswer = useCallback(
    (next: unknown) => {
      if (isSubmitting) return;
      setAnswerState(next);
      // That was about what was there before.
      setProblem(null);
      onDraft?.({ answer: next, problem: null });
    },
    [isSubmitting, onDraft],
  );

  /**
   * Handle question answer
   */
  const handleSubmit = useCallback(async () => {
    const invalid = answerProblem(question, answer);
    setProblem(invalid);
    if (invalid) return;

    setIsSubmitting(true);
    try {
      await onAnswer(answer);
    } catch (error) {
      // What was entered stays, so it can be sent again.
      const why =
        error instanceof Error && error.message
          ? error.message
          : "Your answer was not saved. Check your connection and try again.";
      setProblem(why);
      onDraft?.({ answer, problem: why });
    } finally {
      setIsSubmitting(false);
    }
  }, [answer, onAnswer, onDraft, question]);

  /**
   * Handle checkbox selection for multiselect
   */
  const handleCheckboxChange = useCallback(
    (value: string, checked: boolean) => {
      if (isSubmitting) return;
      const newSelected = new Set(selectedItems);
      if (checked) {
        newSelected.add(value);
      } else {
        newSelected.delete(value);
      }
      setSelectedItems(newSelected);
      setAnswer(Array.from(newSelected));
    },
    [isSubmitting, selectedItems, setAnswer],
  );

  /** Put the saved answer back on a card that was cleared. */
  const keepSaved = () => {
    setSelectedItems(new Set(Array.isArray(saved) ? saved : []));
    setLines(Array.isArray(saved) ? saved.join("\n") : "");
    setAnswer(saved);
  };

  /**
   * Render appropriate input based on question type
   */
  const renderInput = () => {
    // An older interview can hold a yes or no as true or false.
    const chosen = answer === true ? "yes" : answer === false ? "no" : answer;
    switch (question.type) {
      case "yes_no":
        return (
          <RadioGroup value={chosen} onValueChange={setAnswer}>
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="yes" id="yes" />
              <Label htmlFor="yes" className="cursor-pointer">
                Yes
              </Label>
            </div>
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="no" id="no" />
              <Label htmlFor="no" className="cursor-pointer">
                No
              </Label>
            </div>
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="unsure" id="unsure" />
              <Label htmlFor="unsure" className="cursor-pointer">
                Unsure
              </Label>
            </div>
          </RadioGroup>
        );

      case "multiple_choice":
        if (!question.options?.length) {
          return (
            <Input
              aria-label={question.text}
              placeholder="Enter your answer..."
              value={answer || ""}
              onChange={(e) => setAnswer(e.target.value)}
            />
          );
        }
        return (
          <RadioGroup value={chosen} onValueChange={setAnswer}>
            <div className="space-y-3">
              {question.options?.map((option) => (
                <div
                  key={option.value}
                  className={cn(
                    "group relative flex items-start space-x-3 p-4 rounded-xl border-2 transition-all duration-200 cursor-pointer",
                    "hover:border-primary/50 hover:shadow-md hover:bg-accent/30",
                    answer === option.value
                      ? "border-primary bg-primary/5 shadow-sm dark:bg-primary/10"
                      : "border-border bg-card/50 hover:bg-accent/20",
                  )}
                  onClick={() => setAnswer(option.value)}
                >
                  <RadioGroupItem
                    value={option.value}
                    id={option.value}
                    className="mt-0.5"
                  />
                  <div className="flex-1 min-w-0">
                    <Label
                      htmlFor={option.value}
                      className="cursor-pointer font-medium text-base text-foreground group-hover:text-primary transition-colors"
                    >
                      {option.label}
                    </Label>
                    {option.helperText && (
                      <p className="text-sm text-muted-foreground mt-1.5 leading-relaxed">
                        {option.helperText}
                      </p>
                    )}
                  </div>
                  {answer === option.value && (
                    <div className="absolute top-3 right-3">
                      <div className="w-2 h-2 rounded-full bg-primary animate-pulse" />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </RadioGroup>
        );

      case "multiselect":
        if (!question.options?.length) {
          return (
            <Textarea
              aria-label={question.text}
              placeholder="Enter each answer on its own line..."
              value={lines}
              onChange={(e) => {
                if (isSubmitting) return;
                setLines(e.target.value);
                const given = e.target.value.split("\n").map((line) => line.trim());
                setAnswer([...new Set(given.filter(Boolean))]);
              }}
              rows={4}
            />
          );
        }
        return (
          <div className="space-y-3">
            {question.options?.map((option) => (
              <div key={option.value} className="flex items-start space-x-2">
                <Checkbox
                  id={option.value}
                  checked={selectedItems.has(option.value)}
                  onCheckedChange={(checked) =>
                    handleCheckboxChange(option.value, checked as boolean)
                  }
                />
                <div className="flex-1">
                  <Label
                    htmlFor={option.value}
                    className="cursor-pointer font-normal"
                  >
                    {option.label}
                  </Label>
                  {option.helperText && (
                    <p className="text-xs text-muted-foreground mt-1">
                      {option.helperText}
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>
        );

      case "checkbox":
        return (
          <div className="flex items-center space-x-2">
            <Checkbox
              id="checkbox-answer"
              checked={answer === true}
              onCheckedChange={(checked) => setAnswer(checked)}
            />
            <Label htmlFor="checkbox-answer" className="cursor-pointer">
              {question.helperText || "Confirm"}
            </Label>
          </div>
        );

      case "text":
        return (
          <Textarea
            placeholder={question.exampleAnswer || "Enter your answer..."}
            value={answer || ""}
            onChange={(e) => setAnswer(e.target.value)}
            rows={4}
          />
        );

      case "numeric":
        return (
          <Input
            type="number"
            placeholder={question.exampleAnswer || "Enter a number..."}
            value={answer ?? ""}
            onChange={(e) =>
              setAnswer(e.target.value ? Number(e.target.value) : "")
            }
          />
        );

      case "measurement":
        return (
          <div className="flex gap-2">
            <Input
              type="number"
              placeholder="Value"
              value={answer?.value ?? ""}
              onChange={(e) =>
                setAnswer({
                  ...answer,
                  value: e.target.value,
                })
              }
              className="flex-1"
            />
            <Select
              value={answer?.unit || ""}
              onValueChange={(unit) =>
                setAnswer({
                  ...answer,
                  unit,
                })
              }
            >
              <SelectTrigger className="w-24">
                <SelectValue placeholder="Unit" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="celsius">°C</SelectItem>
                <SelectItem value="fahrenheit">°F</SelectItem>
                <SelectItem value="percent">%</SelectItem>
                <SelectItem value="meters">m</SelectItem>
                <SelectItem value="feet">ft</SelectItem>
              </SelectContent>
            </Select>
          </div>
        );

      case "location":
        return (
          <Input
            placeholder="Enter location (e.g., Living Room, Master Bedroom)"
            value={answer || ""}
            onChange={(e) => setAnswer(e.target.value)}
          />
        );

      default:
        return (
          <Input
            placeholder="Enter your answer..."
            value={answer || ""}
            onChange={(e) => setAnswer(e.target.value)}
          />
        );
    }
  };

  return (
    <Card className="border-2 border-border/70 shadow-lg hover:shadow-xl transition-all duration-300 bg-gradient-to-br from-card via-card to-card/95">
      <CardHeader className="pb-4">
        <div className="flex items-start justify-between gap-4">
          <div className="flex-1 space-y-3">
            <div className="flex items-start gap-3">
              <div className="flex-shrink-0 mt-1">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-primary/20 to-primary/10 flex items-center justify-center border border-primary/20">
                  <span className="text-sm font-bold text-primary">
                    {questionNumber}
                  </span>
                </div>
              </div>
              <div className="flex-1 min-w-0">
                <CardTitle className="text-xl sm:text-2xl font-bold leading-tight text-foreground mb-2">
                  {question.text}
                </CardTitle>
                {question.helperText && (
                  <div className="flex items-start gap-2 mt-2">
                    <HelpCircle className="h-4 w-4 text-muted-foreground/70 mt-0.5 flex-shrink-0" />
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {question.helperText}
                    </p>
                  </div>
                )}
                {question.standardsJustification && (
                  <CardDescription className="text-sm mt-2 text-muted-foreground/90 italic">
                    {question.standardsJustification}
                  </CardDescription>
                )}
              </div>
            </div>

            {/* Standards badges - Enhanced display */}
            {question.standardsReference &&
              question.standardsReference.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-2">
                  {question.standardsReference.map((std) => (
                    <Badge
                      key={std}
                      variant="secondary"
                      className="text-xs font-medium bg-info-subtle/80 text-info-subtle-foreground border border-info-subtle-foreground/30/80 px-2.5 py-1 hover:bg-blue-200 dark:hover:bg-blue-900/60 transition-colors"
                    >
                      {std}
                    </Badge>
                  ))}
                </div>
              )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-6 pt-2">
        {/* Input field */}
        <div className="space-y-4">
          <fieldset
            disabled={isSubmitting}
            className="animate-in fade-in slide-in-from-bottom-2 duration-300"
          >
            {renderInput()}
          </fieldset>
        </div>

        {isBlank(answer) && !isBlank(saved) && (
          <p role="status" className="text-sm text-muted-foreground">
            This answer is still saved: {answerText(question.id, saved)}. Enter
            another to replace it, or{" "}
            <button type="button" className="underline" onClick={keepSaved} disabled={isSubmitting}>
              keep the saved answer
            </button>
            .
          </p>
        )}

        {problem && (
          <p role="alert" className="text-sm font-medium text-destructive">
            {problem}
          </p>
        )}

        {/* Submit button - Enhanced */}
        <div className="flex gap-3 pt-2">
          <Button
            onClick={handleSubmit}
            disabled={
              answer === null ||
              answer === undefined ||
              answer === "" ||
              isSubmitting
            }
            className={cn(
              "flex-1 h-12 text-base font-semibold shadow-lg transition-all duration-200",
              "bg-gradient-to-r from-primary to-primary/90 hover:from-primary/90 hover:to-primary/80",
              "hover:shadow-xl hover:scale-[1.02] active:scale-[0.98]",
              "disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100",
            )}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="h-5 w-5 mr-2 animate-spin" />
                Processing...
              </>
            ) : (
              <>
                Continue
                <ArrowRight className="h-5 w-5 ml-2 group-hover:translate-x-1 transition-transform" />
              </>
            )}
          </Button>
        </div>

        {/* Progress indicator - Enhanced */}
        {totalQuestions > 0 && (
          <div className="pt-2 border-t border-border/50">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                Question {questionNumber} of {totalQuestions}
              </span>
              <span className="font-medium">
                {progressPercentage}% complete
              </span>
            </div>
            <div className="mt-2 h-1.5 bg-muted rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-primary to-primary/80 rounded-full transition-all duration-500 ease-out"
                style={{
                  width: `${progressPercentage}%`,
                }}
              />
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
