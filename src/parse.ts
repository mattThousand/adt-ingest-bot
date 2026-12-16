import { Hl7Message, type Hl7Field, type Hl7Segment } from '@medplum/core';
import { MessageError } from './errors';
import type { AdtMessage, HlId } from './types';

const SUPPORTED_EVENTS = ['A01', 'A08'] as const;

/**
 * Read one component using HL7 numbering: `text(pid, 5, 1)` is PID-5.1.
 *
 * @param segment - The segment to read from.
 * @param field - Field number, 1-based.
 * @param component - Component number, 1-based.
 * @param repetition - Index of the repetition, 0-based.
 * @returns The trimmed value, or undefined when it is empty or absent.
 */
function text(segment: Hl7Segment | undefined, field: number, component = 1, repetition = 0): string | undefined {
  const value = segment?.getField(field)?.getComponent(component, undefined, repetition);
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Assert that a required value is present.
 *
 * @param value - The value read from the message.
 * @param fieldName - How to name the field in the error, e.g. `PID-3`.
 * @param messageId - MSH-10, if already known.
 * @returns The value.
 * @throws MessageError (`MISSING_REQUIRED_FIELD`) naming the field.
 */
function required(value: string | undefined, fieldName: string, messageId?: string): string {
  if (!value) {
    throw new MessageError('MISSING_REQUIRED_FIELD', `${fieldName} is missing`, messageId);
  }
  return value;
}

/**
 * Choose which repetition of PID-3 to use.
 *
 * @param field - PID-3.
 * @returns The index of the repetition typed `MR` (CX.5), else 0.
 */
function pickPatientIdRepetition(field: Hl7Field | undefined): number {
  const repetitions = field?.components ?? [];
  const mrIndex = repetitions.findIndex((components) => components[4] === 'MR');
  return mrIndex >= 0 ? mrIndex : 0;
}

/**
 * Read a CX identifier field.
 *
 * @param segment - The segment to read from.
 * @param field - Field number, 1-based.
 * @param repetition - Index of the repetition, 0-based.
 * @returns The identifier, or undefined when CX.1 is empty.
 */
function identifier(segment: Hl7Segment | undefined, field: number, repetition = 0): HlId | undefined {
  const value = text(segment, field, 1, repetition);
  if (!value) {
    return undefined;
  }
  return {
    value,
    authority: text(segment, field, 4, repetition),
    type: text(segment, field, 5, repetition),
  };
}

/**
 * Remove undefined properties.
 *
 * @param obj - The object to clean.
 * @returns The object without undefined properties, or undefined if none remain.
 */
function compact<T extends object>(obj: T): T | undefined {
  const entries = Object.entries(obj).filter(([, value]) => value !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}

/**
 * Parse and validate one ER7 message. Pure: no server access.
 *
 * Checks, in order: the text starts with MSH; MSH-10 is present; the type is
 * ADT^A01 or ADT^A08; PID and PV1 are present; PID-3, PV1-19 and MSH-3, -4
 * and -7 are present, and IN1-36 when there is an IN1.
 *
 * @param input - The message as ER7 text, with any line-break style.
 * @returns The validated message.
 * @throws MessageError naming the first check that failed.
 */
export function parseAdt(input: string): AdtMessage {
  const normalised = (input ?? '').trim().replace(/\r\n|\n/g, '\r');

  if (!normalised.startsWith('MSH|')) {
    throw new MessageError('MALFORMED_HL7', 'Input is not an HL7 v2 message (it does not start with an MSH segment)');
  }

  const message = Hl7Message.parse(normalised);
  const msh = message.getSegment('MSH');

  const messageId = required(text(msh, 10), 'MSH-10 (message control ID)');

  const messageType = text(msh, 9, 1);
  const event = text(msh, 9, 2);
  const supported = messageType === 'ADT' && (SUPPORTED_EVENTS as readonly string[]).includes(event ?? '');
  if (!supported) {
    throw new MessageError(
      'UNSUPPORTED_MESSAGE_TYPE',
      `Unsupported message type ${messageType ?? '?'}^${event ?? '?'}; only ADT^A01 and ADT^A08 are accepted`,
      messageId
    );
  }

  const pid = message.getSegment('PID');
  const pv1 = message.getSegment('PV1');
  const in1 = message.getSegment('IN1');
  if (!pid) {
    throw new MessageError('MALFORMED_HL7', 'PID segment is missing', messageId);
  }
  if (!pv1) {
    throw new MessageError('MALFORMED_HL7', 'PV1 segment is missing', messageId);
  }

  const patientIdRepetition = pickPatientIdRepetition(pid.getField(3));
  const patientId = identifier(pid, 3, patientIdRepetition);
  if (!patientId) {
    throw new MessageError('MISSING_REQUIRED_FIELD', 'PID-3 (patient identifier) is missing', messageId);
  }
  const visitId = identifier(pv1, 19);
  if (!visitId) {
    throw new MessageError('MISSING_REQUIRED_FIELD', 'PV1-19 (visit number) is missing', messageId);
  }

  return {
    source: {
      messageId,
      sendingApp: required(text(msh, 3), 'MSH-3 (sending application)', messageId),
      sendingFacility: required(text(msh, 4), 'MSH-4 (sending facility)', messageId),
      timestamp: required(text(msh, 7), 'MSH-7 (message date/time)', messageId),
      event: event as 'A01' | 'A08',
    },

    patient: {
      id: patientId,
      family: text(pid, 5, 1),
      given: [text(pid, 5, 2), text(pid, 5, 3)].filter((name): name is string => name !== undefined),
      birthDate: text(pid, 7),
      sex: text(pid, 8),
      address: compact({
        line: text(pid, 11, 1),
        city: text(pid, 11, 3),
        state: text(pid, 11, 4),
        postalCode: text(pid, 11, 5),
        country: text(pid, 11, 6),
        use: text(pid, 11, 7),
      }),
      phone: compact({
        countryCode: text(pid, 13, 5),
        areaCode: text(pid, 13, 6),
        local: text(pid, 13, 7),
      }),
    },

    visit: {
      id: visitId,
      patientClass: text(pv1, 2),
      location: compact({
        pointOfCare: text(pv1, 3, 1),
        room: text(pv1, 3, 2),
        bed: text(pv1, 3, 3),
        facility: text(pv1, 3, 4),
      }),
      attending: compact({
        id: text(pv1, 7, 1),
        family: text(pv1, 7, 2),
        given: text(pv1, 7, 3),
      }),
      admitTime: text(pv1, 44),
    },

    insurance: in1
      ? {
          planId: text(in1, 2),
          payerId: text(in1, 3),
          payerName: text(in1, 4),
          policyNumber: required(text(in1, 36), 'IN1-36 (policy number)', messageId),
        }
      : undefined,
  };
}
