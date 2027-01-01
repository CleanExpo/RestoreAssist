/**
 * Which jobs are demos, so no real text ever goes out for one.
 *
 * `Inspection.isSample` is the marker. Demo jobs seeded before it existed do
 * not carry it, so the other signs refuse them too. Every sign only ever adds
 * a refusal: a wrong match means no text is sent, never that one is.
 */
import { isDemoOrReservedRecipient } from "@/lib/email/reserved-recipient";

/**
 * Job numbers our own seeds use: the demos, the app store reviewers' jobs, and
 * the test helpers'. Every real job is NIR-, the year and month, then hex,
 * which none of these are. demo-job-seeds.guard.test.ts makes new seeds set
 * the marker, so this list is only for jobs seeded before it.
 */
const DEMO_JOB_NUMBERS = [
  /^NIR-\d{4}-\d{2}-DEMO(-|$)/,
  /^NIR-2026-05-PLAY1$/,
  /^NIR-2026-04-RVW[12]$/,
  /^(TEST|V1|GAP|REH)-/,
];

/**
 * What the accounting import gives a real client who has no email. Email must
 * never go there, but it says nothing about whether the job is a demo.
 */
const NO_EMAIL_PLACEHOLDER = /@client\.(invalid|local)$/i;

const isDemoEmail = (email: string) =>
  !NO_EMAIL_PLACEHOLDER.test(email.trim()) && isDemoOrReservedRecipient(email);

const DEMO_MOBILES = new Set([
  // Seeded before this change. Neither is reserved, so a real person may hold it.
  "+61412345678",
  "+61400000000",
  // Reserved by the ACMA for TV, film and creative works. Single numbers, not
  // a range: their neighbours can be real.
  ...[
    "570006", "570156", "570157", "570158", "570159", "570110", "570313", "570737",
    "571266", "571491", "571804", "572549", "572665", "572983", "573770", "573087",
    "574118", "574632", "575254", "575789", "576398", "576801", "577426", "577644",
    "578957", "578148", "578888", "579212", "579760", "579455",
  ].map((rest) => `+61491${rest}`),
]);

export function isDemoJob(
  job: {
    isSample: boolean;
    inspectionNumber: string;
    report: { isSample: boolean } | null;
    client: { isSample: boolean; email: string | null } | null;
  },
  /** The client's mobile in international form. */
  mobile: string | null,
): boolean {
  return (
    job.isSample ||
    DEMO_JOB_NUMBERS.some((seeded) => seeded.test(job.inspectionNumber)) ||
    job.report?.isSample === true ||
    job.client?.isSample === true ||
    (Boolean(job.client?.email) && isDemoEmail(job.client!.email!)) ||
    (mobile !== null && DEMO_MOBILES.has(mobile))
  );
}
