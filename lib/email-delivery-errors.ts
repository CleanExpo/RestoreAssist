/**
 * A deterministic failure proven to have happened before provider I/O.
 * These failures are safe to retry after configuration/input is repaired.
 */
export class EmailDeliveryNotAttempted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryNotAttempted";
  }
}

/** Starts the error kept with a message that we held back, not the provider. */
export const WITHDRAWN = "Withdrawn: ";

/** Not wanted any more by the time it was to be handed over, so it was not. */
export class EmailDeliveryWithdrawn extends EmailDeliveryNotAttempted {
  constructor(message: string) {
    super(WITHDRAWN + message);
    this.name = "EmailDeliveryWithdrawn";
  }
}

/**
 * The provider returned a definitive rejection response. No message was
 * accepted, so retrying after the input/configuration is repaired is safe.
 */
export class EmailDeliveryRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailDeliveryRejected";
  }
}
