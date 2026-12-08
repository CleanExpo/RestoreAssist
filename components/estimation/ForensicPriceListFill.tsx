"use client";

import { useState } from "react";
import { ListChecks, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  forensicEstimateLines,
  parseForensicFill,
  type ForensicFillForm,
} from "@/lib/forensic-pathway/estimate-fill";

const emptyVisit = { date: "", hours: "", callOutHours: "" };
const emptyForm: ForensicFillForm = {
  visits: [emptyVisit],
  chemicalsQty: "",
  foggerQty: "",
  ozoneQty: "",
  materialsQty: "",
  afdDays: "",
  afdFilterQty: "",
  dehumidifierDays: "",
  tipFee: "",
};

const QUANTITIES: [Exclude<keyof ForensicFillForm, "visits">, string][] = [
  ["chemicalsQty", "Chemicals (number of lots)"],
  ["foggerQty", "Fogger uses"],
  ["ozoneQty", "Ozone treatments"],
  ["materialsQty", "Materials (number of lots)"],
  ["afdDays", "Air filtration device days"],
  ["afdFilterQty", "Air filtration device filters"],
  ["dehumidifierDays", "Dehumidifier days"],
  ["tipFee", "Tip fee as paid, including GST"],
];

interface Props {
  disabled: boolean;
  existingLineCount: number;
  onFill: (lines: ReturnType<typeof forensicEstimateLines>) => void;
}

export function ForensicPriceListFill({
  disabled,
  existingLineCount,
  onFill,
}: Props) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<ForensicFillForm>(emptyForm);
  const [error, setError] = useState<string | null>(null);

  const setVisit = (index: number, key: keyof typeof emptyVisit, value: string) =>
    setForm((prev) => ({
      ...prev,
      visits: prev.visits.map((visit, i) =>
        i === index ? { ...visit, [key]: value } : visit,
      ),
    }));

  const fill = () => {
    try {
      onFill(forensicEstimateLines(parseForensicFill(form)));
      setError(null);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not fill the estimate");
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" disabled={disabled}>
          <ListChecks className="mr-2" size={16} />
          Fill from bio price list
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Fill from bio price list</DialogTitle>
          <DialogDescription>
            Australian list prices, ex GST. Each visit bills at least 4 hours and
            the job at least $2,500 before the tip fee.{" "}
            {existingLineCount > 0
              ? `This replaces all ${existingLineCount} line${existingLineCount === 1 ? "" : "s"} on the estimate`
              : "The lines are added to this estimate"}
            , and sets overheads, profit, contingency, escalation and rounding to
            zero. Nothing is saved until you save the estimate.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {form.visits.map((visit, index) => (
            <div key={index} className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
              <div>
                <Label htmlFor={`visit-date-${index}`}>Visit {index + 1} date</Label>
                <Input
                  id={`visit-date-${index}`}
                  type="date"
                  value={visit.date}
                  onChange={(e) => setVisit(index, "date", e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor={`visit-hours-${index}`}>Visit {index + 1} hours worked</Label>
                <Input
                  id={`visit-hours-${index}`}
                  inputMode="decimal"
                  value={visit.hours}
                  onChange={(e) => setVisit(index, "hours", e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor={`visit-callout-${index}`}>After-hours call-out hours</Label>
                <Input
                  id={`visit-callout-${index}`}
                  inputMode="decimal"
                  value={visit.callOutHours}
                  onChange={(e) => setVisit(index, "callOutHours", e.target.value)}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                aria-label={`Remove visit ${index + 1}`}
                disabled={form.visits.length === 1}
                onClick={() =>
                  setForm((prev) => ({
                    ...prev,
                    visits: prev.visits.filter((_, i) => i !== index),
                  }))
                }
              >
                <Trash2 size={16} />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              setForm((prev) => ({ ...prev, visits: [...prev.visits, emptyVisit] }))
            }
          >
            <Plus className="mr-2" size={16} />
            Add visit
          </Button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {QUANTITIES.map(([key, label]) => (
            <div key={key}>
              <Label htmlFor={`fill-${key}`}>{label}</Label>
              <Input
                id={`fill-${key}`}
                inputMode={key === "tipFee" ? "decimal" : "numeric"}
                value={form[key]}
                onChange={(e) => setForm((prev) => ({ ...prev, [key]: e.target.value }))}
              />
            </div>
          ))}
        </div>

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="button" onClick={fill}>
            Replace estimate lines
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
