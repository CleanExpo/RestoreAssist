/**
 * Progress Ring Component
 * Circular progress indicator showing interview progress by tier
 * Allows jumping back to previous tiers/questions
 */

"use client";

import { Lock } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { Question } from "@/lib/interview";

interface ProgressRingProps {
  current: number;
  total: number;
  tier: number;
  onQuestionSelect?: (questionId: string) => void;
  allQuestions?: Question[];
  /** Whether the answers so far mean a question is asked. */
  isAsked?: (question: Question) => boolean;
  onUpgrade?: (tier: number) => void;
}

/** Which part of the interview a question belongs to. */
export function tierOf(question: Question | null): number {
  const place = question?.sequenceNumber;
  if (!place || place <= 5) return 1;
  if (place <= 8) return 2;
  return place <= 13 ? 3 : 4;
}

/**
 * Progress Ring Component
 * Displays circular progress with tier segments
 */
export function ProgressRing({
  current,
  total,
  tier,
  onQuestionSelect,
  allQuestions = [],
  isAsked = () => true,
  onUpgrade,
}: ProgressRingProps) {
  const questionsIn = (tierNum: number) =>
    allQuestions.filter((q) => tierOf(q) === tierNum);

  const percentage = total > 0 ? (current / total) * 100 : 0;

  /**
   * Get tier color
   */
  const getTierColor = (tierNum: number): string => {
    switch (tierNum) {
      case 1:
        return "from-blue-500 to-blue-600";
      case 2:
        return "from-green-500 to-green-600";
      case 3:
        return "from-amber-500 to-amber-600";
      case 4:
        return "from-teal-500 to-teal-600";
      default:
        return "from-slate-500 to-slate-600";
    }
  };

  /**
   * Get tier label
   */
  const getTierLabel = (tierNum: number): string => {
    switch (tierNum) {
      case 1:
        return "Essential";
      case 2:
        return "Environmental";
      case 3:
        return "Compliance";
      case 4:
        return "Specialized";
      default:
        return "Interview";
    }
  };

  /**
   * Handle tier click
   */
  const handleTierClick = (tierNum: number) => {
    const first = questionsIn(tierNum).find(isAsked);
    // The page decides whether it can be gone back to yet.
    if (first) onQuestionSelect?.(first.id);
  };

  return (
    <TooltipProvider>
      <div className="flex flex-col items-center gap-3">
        {/* Circular progress ring */}
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="relative w-24 h-24 flex items-center justify-center">
              {/* SVG Circle */}
              <svg
                className="w-24 h-24 transform -rotate-90 absolute"
                viewBox="0 0 100 100"
              >
                {/* Background circle */}
                <circle
                  cx="50"
                  cy="50"
                  r="40"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-muted"
                />

                {/* Progress circle */}
                <circle
                  cx="50"
                  cy="50"
                  r="40"
                  fill="none"
                  stroke="url(#progress-gradient)"
                  strokeWidth="2"
                  strokeDasharray={`${(percentage / 100) * 251.2} 251.2`}
                  strokeLinecap="round"
                  className="transition-all duration-500"
                />

                {/* Gradient definition */}
                <defs>
                  <linearGradient
                    id="progress-gradient"
                    x1="0%"
                    y1="0%"
                    x2="100%"
                    y2="100%"
                  >
                    <stop offset="0%" stopColor="#3b82f6" />
                    <stop offset="100%" stopColor="#1e40af" />
                  </linearGradient>
                </defs>
              </svg>

              {/* Center content */}
              <div className="text-center">
                <div className="text-2xl font-bold">
                  {Math.round(percentage)}%
                </div>
                <div className="text-xs text-muted-foreground">
                  {current} / {total}
                </div>
              </div>
            </div>
          </TooltipTrigger>
          <TooltipContent>
            <div className="text-sm">
              <p className="font-semibold">{percentage.toFixed(0)}% Complete</p>
              <p className="text-xs text-muted-foreground">
                {current} of {total} questions answered
              </p>
            </div>
          </TooltipContent>
        </Tooltip>

        {/* Tier indicators */}
        <div className="flex gap-1">
          {[1, 2, 3, 4].map((tierNum) => {
            const tierQuestions = questionsIn(tierNum);
            // The plan decided which questions this interview has. One with
            // some of a tier's has that tier.
            const isLocked = allQuestions.length > 0 && tierQuestions.length === 0;

            return (
              <Tooltip key={tierNum}>
                <TooltipTrigger asChild>
                  <button
                    onClick={() =>
                      isLocked && onUpgrade
                        ? onUpgrade(tierNum)
                        : handleTierClick(tierNum)
                    }
                    disabled={!onQuestionSelect && !isLocked}
                    className={`
                      w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold
                      transition-all duration-200 cursor-pointer
                      ${
                        isLocked
                          ? "bg-amber-100 text-amber-500 border border-amber-300 cursor-pointer hover:bg-amber-200"
                          : tierNum === tier
                            ? `bg-gradient-to-r ${getTierColor(tierNum)} text-white shadow-lg scale-110`
                            : tierNum < tier
                              ? "bg-success-subtle text-success-subtle-foreground hover:bg-green-200"
                              : "bg-muted text-muted-foreground cursor-default"
                      }
                      ${onQuestionSelect && !isLocked ? "hover:shadow-md" : ""}
                    `}
                  >
                    {isLocked ? <Lock size={12} /> : tierNum}
                  </button>
                </TooltipTrigger>
                <TooltipContent>
                  <div className="text-sm">
                    <p className="font-semibold">
                      Tier {tierNum}: {getTierLabel(tierNum)}
                    </p>
                    {isLocked ? (
                      <p className="text-xs text-amber-600">
                        Upgrade to {tierNum <= 3 ? "Premium" : "Enterprise"} to
                        unlock
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        {tierQuestions.filter(isAsked).length} questions
                        {tierNum < tier && ` (Completed)`}
                      </p>
                    )}
                  </div>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>

        {/* Current tier label */}
        <div className="text-center text-xs">
          <p className="font-semibold text-foreground">Tier {tier}</p>
          <p className="text-muted-foreground">{getTierLabel(tier)}</p>
        </div>
      </div>
    </TooltipProvider>
  );
}
