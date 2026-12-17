import { Hl7Message, type BotEvent } from '@medplum/core';
import { MockClient } from '@medplum/mock';
import { MessageError } from './errors';
import { handler } from './bot';
import { SETTINGS_EXTENSION_URL } from './partner';
import { loadFixture, seedDemoPartner, withField } from './testing';

const a01 = loadFixture('adt_a01');
const a08 = loadFixture('adt_a08');

/**
 * Build the event Medplum passes to a Bot.
 *
 * @param input - The message, as text or already parsed.
 * @returns The Bot event.
 */
function eventFor(input: string | Hl7Message): BotEvent<string | Hl7Message> {
  return { bot: { reference: 'Bot/123' }, input, contentType: 'x-application/hl7-v2+er7', secrets: {} };
}

/**
 * Count the Patient, Encounter and Coverage resources under the demo partner's
 * identifier systems. Scoped by system because MockClient is seeded with sample
 * resources of its own.
 *
 * @param medplum - The test client.
 * @returns The total across the three types.
 */
async function totalRecords(medplum: MockClient): Promise<number> {
  const sid = 'identifier=https://example.org/fhir/sid/democlinic';
  const all = await Promise.all([
    medplum.searchResources('Patient', `${sid}/mrn|`),
    medplum.searchResources('Encounter', `${sid}/visit|`),
    medplum.searchResources('Coverage', `${sid}/policy|`),
  ]);
  return all.flat().length;
}

/**
 * Read MSA-1 from an acknowledgement.
 *
 * @param ack - The ACK returned by the handler.
 * @returns `AA`, `AR` or `AE`.
 */
const verdict = (ack: Hl7Message) => ack.getSegment('MSA')?.getField(1)?.toString();

let medplum: MockClient;
let logged: string[];
beforeEach(async () => {
  medplum = new MockClient();
  await seedDemoPartner(medplum);
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logged.push(line);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('accepted messages', () => {
  test('processes the A01 and acknowledges it by message ID', async () => {
    const ack = await handler(medplum, eventFor(a01));

    expect(verdict(ack)).toBe('AA');
    expect(ack.getSegment('MSA')?.getField(2)?.toString()).toBe('FSH-DEMO-MSG-0001');
    expect(await totalRecords(medplum)).toBe(3);
  });

  test('accepts input that Medplum has already parsed into an Hl7Message', async () => {
    const ack = await handler(medplum, eventFor(Hl7Message.parse(a01)));

    expect(verdict(ack)).toBe('AA');
    expect(await totalRecords(medplum)).toBe(3);
  });
});

describe('rejected messages write nothing', () => {
  test.each([
    ['missing PID-3', withField(a01, 'PID', 3, ''), 'MISSING_REQUIRED_FIELD', '101'],
    ['unsupported message type', withField(a01, 'MSH', 9, 'ADT^A03^ADT_A03'), 'UNSUPPORTED_MESSAGE_TYPE', '200'],
    ['unknown sender', withField(a01, 'MSH', 3, 'OTHEREHR'), 'UNKNOWN_SENDER', '207'],
    ['IN1 without a policy number', withField(a01, 'IN1', 36, ''), 'MISSING_REQUIRED_FIELD', '101'],
  ])('%s: replies AR with the reason, and saves nothing', async (_name, text, code, hl7Code) => {
    const ack = await handler(medplum, eventFor(text));

    expect(verdict(ack)).toBe('AR');
    const err = ack.getSegment('ERR');
    expect(err?.getField(3)?.toString()).toBe(hl7Code);
    expect(err?.getField(8)?.toString()).toContain(code);
    expect(await totalRecords(medplum)).toBe(0);
  });

  test('text that is not HL7 cannot be acknowledged, so the Bot fails with a clear error', async () => {
    await expect(handler(medplum, eventFor('hello'))).rejects.toThrow(MessageError);
    expect(await totalRecords(medplum)).toBe(0);
  });
});

describe('logging', () => {
  test('one line per message, with the outcome', async () => {
    await handler(medplum, eventFor(a01));
    await handler(medplum, eventFor(withField(a01, 'PID', 3, '')));

    expect(logged).toHaveLength(2);
    const [processed, rejected] = logged.map((line) => JSON.parse(line));
    expect(processed).toMatchObject({ event: 'adt.processed', messageId: 'FSH-DEMO-MSG-0001', outcome: 'ok' });
    expect(processed.patient.outcome).toBe('created');
    expect(rejected).toEqual({ event: 'adt.rejected', messageId: 'FSH-DEMO-MSG-0001', outcome: 'MISSING_REQUIRED_FIELD' });
  });

  test('logs carry message IDs and record ids, and no patient data', async () => {
    await handler(medplum, eventFor(a01));
    await handler(medplum, eventFor(a08));
    await handler(medplum, eventFor(withField(a01, 'PID', 3, '')));
    const output = logged.join('\n');

    expect(output).toContain('FSH-DEMO-MSG-0001');
    const patient = await medplum.searchOne('Patient', 'identifier=https://example.org/fhir/sid/democlinic/mrn|FSH-DEMO-PAT-0001');
    expect(output).toContain(patient?.id);

    const forbidden = [
      'Sampleton', 'Alex', '19850520', '1985-05-20', 'Example Ave', 'Example Blvd', 'Testville', '60601', '60602',
      '5550101', '5550102', 'FSH-DEMO-PAT-0001', 'FSH-DEMO-VISIT-0001', 'FSH-DEMO-POLICY-0001', 'DEMO-CLINICIAN-01',
    ];
    for (const value of forbidden) {
      expect(output).not.toContain(value);
    }
  });

  test('a failure on our side replies AE, with the error text in neither the reply nor the log', async () => {
    vi.spyOn(medplum, 'upsertResource').mockRejectedValue(new Error('server said: Sampleton record locked'));

    const ack = await handler(medplum, eventFor(a01));

    expect(verdict(ack)).toBe('AE');
    expect(ack.getSegment('ERR')?.getField(3)?.toString()).toBe('207');
    expect(ack.toString()).not.toContain('Sampleton');
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain('Sampleton');
    expect(JSON.parse(logged[0])).toEqual({ event: 'adt.failed', messageId: 'FSH-DEMO-MSG-0001', outcome: 'error' });
  });
});

describe('partner settings come from the database', () => {
  /**
   * Fetch the demo partner's stored Organization.
   *
   * @returns The Organization.
   */
  const demoPartner = async () => (await medplum.searchOne('Organization', 'name=Demo Clinic'))!;

  test('changing a partner setting takes effect on the next message, with no code change', async () => {
    const organization = await demoPartner();
    const settings = organization.extension!.find((e) => e.url === SETTINGS_EXTENSION_URL)!.extension!;
    settings.find((e) => e.url === 'utcOffset')!.valueString = '-05:00';
    await medplum.updateResource(organization);

    await handler(medplum, eventFor(a01));

    const encounter = await medplum.searchOne(
      'Encounter',
      'identifier=https://example.org/fhir/sid/democlinic/visit|FSH-DEMO-VISIT-0001'
    );
    expect(encounter?.period?.start).toBe('2026-11-10T09:00:00-05:00');
  });

  test('broken partner settings reply AE, save nothing, and log what is wrong', async () => {
    const organization = await demoPartner();
    const settings = organization.extension!.find((e) => e.url === SETTINGS_EXTENSION_URL)!;
    settings.extension = settings.extension!.filter((e) => e.url !== 'visitIdSystem');
    await medplum.updateResource(organization);

    const ack = await handler(medplum, eventFor(a01));

    expect(verdict(ack)).toBe('AE');
    expect(ack.toString()).not.toContain('visitIdSystem');
    expect(await totalRecords(medplum)).toBe(0);

    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0])).toEqual({
      event: 'adt.failed',
      messageId: 'FSH-DEMO-MSG-0001',
      outcome: 'configuration_error',
      detail: 'Partner settings for DEMOEHR:DEMOCLINIC are missing: visitIdSystem',
    });
  });
});
