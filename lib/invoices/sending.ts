import { EMAIL_SEND_TIMEOUT_MS } from "@/lib/email/send-transactional";

/** Longer than a send can take: the email's own limit, and the saves round it. */
export const SENDING_MS = EMAIL_SEND_TIMEOUT_MS + 10_000;
