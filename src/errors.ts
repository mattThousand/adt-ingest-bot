/** Why a message was rejected. Fixed codes, so logs and alerts can count them. */
export type MessageErrorCode =
  | 'MALFORMED_HL7'
  | 'UNSUPPORTED_MESSAGE_TYPE'
  | 'MISSING_REQUIRED_FIELD'
  | 'UNKNOWN_SENDER';

/**
 * The message itself is at fault. The handler answers with a negative
 * acknowledgement (AR), and nothing is written.
 *
 * The text names fields ("PID-3 is missing") and never quotes a value from the
 * message, because it is returned to the sender in the ERR segment.
 */
export class MessageError extends Error {
  constructor(
    readonly code: MessageErrorCode,
    message: string,
    /** MSH-10 of the message, when parsing got far enough to read it. */
    readonly messageId?: string
  ) {
    super(message);
    this.name = 'MessageError';
  }
}

/**
 * A partner's stored settings are incomplete or malformed. The message may be
 * valid, so the handler fails the run (the sender retries) and does not reject.
 */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigurationError';
  }
}
