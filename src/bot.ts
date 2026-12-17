import { Hl7Message, Hl7Segment, type BotEvent, type MedplumClient } from '@medplum/core';
import { ConfigurationError, MessageError, type MessageErrorCode } from './errors';
import { mapAdt } from './map';
import { parseAdt } from './parse';
import { settingsFor } from './partner';
import { writeResources } from './write';

/**
 * Write one JSON log line. Entries hold MSH-10, an outcome from a fixed list
 * and server resource ids only: nothing from PID, PV1 or IN1, and no server
 * error text, since a Bot's console output is stored in an AuditEvent.
 *
 * @param entry - The fields to log.
 */
function log(entry: Record<string, unknown>): void {
  console.log(JSON.stringify(entry));
}

/** HL7 table 0357 (message error condition) code for each rejection reason. */
const HL7_ERROR_CODE: Record<MessageErrorCode, string> = {
  MALFORMED_HL7: '100',
  MISSING_REQUIRED_FIELD: '101',
  UNSUPPORTED_MESSAGE_TYPE: '200',
  UNKNOWN_SENDER: '207',
};

/**
 * Build a negative acknowledgement: MSA-1 `AR` (rejected, do not resend as-is)
 * with an ERR segment carrying the table 0357 code in ERR-3, severity `E` in
 * ERR-4 and the reason in ERR-8.
 *
 * @param message - The message being rejected, for its MSH header.
 * @param error - Why it was rejected.
 * @returns The ACK to return to the sender.
 */
function rejection(message: Hl7Message, error: MessageError): Hl7Message {
  const err = new Hl7Segment(['ERR', '', '', HL7_ERROR_CODE[error.code], 'E', '', '', '', `${error.code}: ${error.message}`]);
  return message.buildAck({ ackCode: 'AR', errSegment: err });
}

/**
 * Bot entry point. Accepts one HL7 v2 ADT^A01 or ADT^A08 message, as ER7 text
 * or already parsed, and writes Patient, Encounter and Coverage.
 *
 * Parse, partner lookup and map all run before the first write, so a message
 * that fails any of them writes nothing.
 *
 * @param medplum - The Medplum client, authenticated as the Bot.
 * @param event - The Bot event; `event.input` is the message.
 * @returns An ACK. MSA-1 is `AA` when the message is processed; `AR`, with an
 *   ERR segment, when the message is rejected; `AE`, with an ERR segment, when
 *   the failure is on our side (a server error, or incomplete partner
 *   settings). After `AE` the sender can resend, which is safe because every
 *   write is repeatable.
 * @throws The original error when the input is not HL7 at all, so there is no
 *   header to acknowledge.
 */
export async function handler(medplum: MedplumClient, event: BotEvent<string | Hl7Message>): Promise<Hl7Message> {
  const text = typeof event.input === 'string' ? event.input : event.input.toString();

  let messageId: string | undefined;

  try {
    const adt = parseAdt(text);
    messageId = adt.source.messageId;

    const settings = await settingsFor(medplum, adt.source.sendingApp, adt.source.sendingFacility, adt.source.messageId);

    const mapped = mapAdt(adt, settings);

    const result = await writeResources(medplum, mapped);

    log({
      event: 'adt.processed',
      messageId: adt.source.messageId,
      messageType: `ADT^${adt.source.event}`,
      outcome: 'ok',
      ...result,
    });

    return Hl7Message.parse(text.trim().replace(/\r\n|\n/g, '\r')).buildAck();
  } catch (error) {
    if (error instanceof MessageError) {
      log({ event: 'adt.rejected', messageId: error.messageId, outcome: error.code });

      const normalised = text.trim().replace(/\r\n|\n/g, '\r');
      if (normalised.startsWith('MSH|')) {
        return rejection(Hl7Message.parse(normalised), error);
      }
      throw error;
    }

    if (error instanceof ConfigurationError) {
      log({ event: 'adt.failed', messageId, outcome: 'configuration_error', detail: error.message });
    } else {
      log({ event: 'adt.failed', messageId, outcome: 'error' });
    }

    const normalised = text.trim().replace(/\r\n|\n/g, '\r');
    if (normalised.startsWith('MSH|')) {
      return failure(Hl7Message.parse(normalised));
    }
    throw error;
  }
}

/**
 * Build an error acknowledgement: MSA-1 `AE` (not processed because of a
 * problem on our side, so the sender can resend) with an ERR segment carrying
 * table 0357 code 207 (application internal error) in ERR-3 and severity `E`
 * in ERR-4. ERR-8 is a fixed text: the cause goes to the log, never into the
 * reply, since a server error can quote patient data.
 *
 * @param message - The message that could not be processed, for its MSH header.
 * @returns The ACK to return to the sender.
 */
function failure(message: Hl7Message): Hl7Message {
  const text = 'INTERNAL_ERROR: the message was not processed and can be resent';
  const err = new Hl7Segment(['ERR', '', '', '207', 'E', '', '', '', text]);
  return message.buildAck({ ackCode: 'AE', errSegment: err });
}
