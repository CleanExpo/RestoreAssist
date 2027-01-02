/** Pure module, safe for the edge proxy. */
export const TRIAL_SEAT_ENDED_MESSAGE =
  "Your technician seat isn't being paid for right now. Your work is safe. Ask your business owner to pay for your seat to keep going.";

/** What the owner reads on the Team page, by why technicians can't work. */
export const SEAT_LOCK_HEADLINE = {
  free_ended:
    "Your free trial seat has ended, and your technician can't work until it is paid for. Nothing has been deleted.",
  not_paid:
    "Your technician seats aren't being paid for, so your technicians can't work. Nothing has been deleted.",
  too_few:
    "You have more technicians than paid seats, so your technicians can't work until there is a seat for each. Nothing has been deleted.",
} as const;
