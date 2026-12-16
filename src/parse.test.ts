import { MessageError } from './errors';
import { parseAdt } from './parse';
import { loadFixture, withField, withoutSegment } from './testing';

const a01 = loadFixture('adt_a01');
const a08 = loadFixture('adt_a08');

/**
 * Run `parseAdt` expecting a rejection.
 *
 * @param text - The message text.
 * @returns The MessageError thrown.
 */
function rejectionOf(text: string): MessageError {
  try {
    parseAdt(text);
  } catch (error) {
    if (error instanceof MessageError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected parseAdt to reject, but it succeeded');
}

describe('parseAdt: valid messages', () => {
  test('parses every field of the A01 fixture', () => {
    expect(parseAdt(a01)).toEqual({
      source: {
        messageId: 'FSH-DEMO-MSG-0001',
        sendingApp: 'DEMOEHR',
        sendingFacility: 'DEMOCLINIC',
        timestamp: '20261110090000',
        event: 'A01',
      },
      patient: {
        id: { value: 'FSH-DEMO-PAT-0001', authority: 'FSHDEMO', type: 'MR' },
        family: 'Sampleton',
        given: ['Alex', 'J'],
        birthDate: '19850520',
        sex: 'U',
        address: { line: '100 Example Ave', city: 'Testville', state: 'IL', postalCode: '60601', country: 'USA', use: 'H' },
        phone: { countryCode: '1', areaCode: '202', local: '5550101' },
      },
      visit: {
        id: { value: 'FSH-DEMO-VISIT-0001', authority: 'FSHDEMO', type: 'VN' },
        patientClass: 'I',
        location: { pointOfCare: 'NORTH', room: '101', bed: '1', facility: 'DEMOHOSP' },
        attending: { id: 'DEMO-CLINICIAN-01', family: 'Example', given: 'Morgan' },
        admitTime: '20261110090000',
      },
      insurance: {
        planId: 'DEMO-PLAN-01',
        payerId: 'DEMO-PAYER-01',
        payerName: 'Example Health Plan',
        policyNumber: 'FSH-DEMO-POLICY-0001',
      },
    });
  });

  test('parses the A08 fixture, with its changed values', () => {
    const msg = parseAdt(a08);
    expect(msg.source.event).toBe('A08');
    expect(msg.source.messageId).toBe('FSH-DEMO-MSG-0002');
    expect(msg.visit.location?.room).toBe('102');
    expect(msg.patient.address?.line).toBe('200 Example Blvd');
  });

  test('accepts carriage-return and CRLF line endings, as real HL7 uses', () => {
    const expected = parseAdt(a01);
    expect(parseAdt(a01.replace(/\n/g, '\r'))).toEqual(expected);
    expect(parseAdt(a01.replace(/\n/g, '\r\n'))).toEqual(expected);
  });

  test('a message without IN1 simply has no insurance', () => {
    expect(parseAdt(withoutSegment(a01, 'IN1')).insurance).toBeUndefined();
  });

  test('optional fields that are blank come out undefined, not as empty strings', () => {
    const msg = parseAdt(withField(withField(a01, 'PID', 11, ''), 'PID', 13, ''));
    expect(msg.patient.address).toBeUndefined();
    expect(msg.patient.phone).toBeUndefined();
  });

  test('when PID-3 repeats, the medical record number (MR) is chosen', () => {
    const repeated = withField(a01, 'PID', 3, 'NATIONAL-1^^^GOV^NI~FSH-DEMO-PAT-0001^^^FSHDEMO^MR');
    expect(parseAdt(repeated).patient.id).toEqual({ value: 'FSH-DEMO-PAT-0001', authority: 'FSHDEMO', type: 'MR' });
  });
});

describe('parseAdt: rejections', () => {
  test.each([
    ['empty input', ''],
    ['whitespace only', '   \n  '],
    ['text that is not HL7', 'hello'],
    ['no PID segment', withoutSegment(a01, 'PID')],
    ['no PV1 segment', withoutSegment(a01, 'PV1')],
  ])('%s is MALFORMED_HL7', (_name, text) => {
    expect(rejectionOf(text).code).toBe('MALFORMED_HL7');
  });

  test('an unsupported message type is rejected, and the error carries the message ID', () => {
    const error = rejectionOf(withField(a01, 'MSH', 9, 'ADT^A03^ADT_A03'));
    expect(error.code).toBe('UNSUPPORTED_MESSAGE_TYPE');
    expect(error.messageId).toBe('FSH-DEMO-MSG-0001');
  });

  test.each([
    ['PID-3', withField(a01, 'PID', 3, '')],
    ['PV1-19', withField(a01, 'PV1', 19, '')],
    ['IN1-36', withField(a01, 'IN1', 36, '')],
    ['MSH-10', withField(a01, 'MSH', 10, '')],
  ])('missing %s is MISSING_REQUIRED_FIELD and the message names the field', (field, text) => {
    const error = rejectionOf(text);
    expect(error.code).toBe('MISSING_REQUIRED_FIELD');
    expect(error.message).toContain(field);
  });

  test('error messages never quote values from the message', () => {
    const error = rejectionOf(withField(a01, 'PV1', 19, ''));
    expect(error.message).not.toContain('Sampleton');
    expect(error.message).not.toContain('FSH-DEMO-PAT-0001');
  });
});
