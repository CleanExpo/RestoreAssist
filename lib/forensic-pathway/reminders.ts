/**
 * Reminders for the operator on a forensic job. They appear in the app only;
 * the type has no way to name a client address, so a reminder cannot email the
 * client. Sending a completion notice or invoice stays a deliberate act.
 */
export interface ForensicReminder {
  id: string;
  label: string;
  dueOn?: string;
  channel: "in_app";
  notifiesClient: false;
}

export interface ReminderFacts {
  photosTaken: boolean;
  handoverConditionRecorded: boolean;
  crewAndHoursRecorded: boolean;
  swmsIssuedOn: string | null;
  completionNoticeSent: boolean;
  invoiceSent: boolean;
  nextVisitDate: string | null;
  today: string;
}

export function buildReminders(f: ReminderFacts): ForensicReminder[] {
  const out: ForensicReminder[] = [];
  const add = (id: string, label: string, dueOn?: string) =>
    out.push({ id, label, dueOn, channel: "in_app", notifiesClient: false });
  if (f.nextVisitDate && f.nextVisitDate >= f.today) {
    add("next-visit", `Next visit on ${f.nextVisitDate}`, f.nextVisitDate);
  }
  if (!f.photosTaken) add("photos", "Take and review the site photos");
  if (!f.handoverConditionRecorded) add("handover-condition", "Record the handover condition");
  if (!f.crewAndHoursRecorded) add("crew-hours", "Record crew and hours");
  if (!f.swmsIssuedOn) add("swms-issue-date", "Issue the SWMS and record its issue date");
  if (!f.completionNoticeSent) add("completion-notice", "Send the completion notice");
  if (!f.invoiceSent) add("invoice-send", "Send the invoice");
  return out;
}
