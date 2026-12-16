import { mapAdt, sourceOf, SOURCE_EXTENSION_URL, toFhirDateTime } from './map';
import { parseAdt } from './parse';
import { DEMO_SETTINGS, loadFixture, withField, withoutSegment } from './testing';

const a01 = loadFixture('adt_a01');
const a08 = loadFixture('adt_a08');

/**
 * Parse and map with the demo partner's settings. No server is involved.
 *
 * @param text - The message text.
 * @returns The mapped resources.
 */
const map = (text: string) => mapAdt(parseAdt(text), DEMO_SETTINGS);

describe('converters', () => {
  test('HL7 timestamp + partner offset becomes a FHIR dateTime', () => {
    expect(toFhirDateTime('20261110090000', '-06:00')).toBe('2026-11-10T09:00:00-06:00');
  });

  test('a date-only HL7 timestamp becomes midnight', () => {
    expect(toFhirDateTime('20261110', '-06:00')).toBe('2026-11-10T00:00:00-06:00');
  });
});

describe('patient', () => {
  test('maps the A01 patient', () => {
    const { patient } = map(a01);
    expect(patient.resourceType).toBe('Patient');
    expect(patient.identifier).toEqual([
      {
        system: 'https://example.org/fhir/sid/democlinic/mrn',
        value: 'FSH-DEMO-PAT-0001',
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'MR' }] },
      },
    ]);
    expect(patient.name).toEqual([{ family: 'Sampleton', given: ['Alex', 'J'] }]);
    expect(patient.birthDate).toBe('1985-05-20');
    expect(patient.gender).toBe('unknown');
    expect(patient.address).toEqual([
      { use: 'home', line: ['100 Example Ave'], city: 'Testville', state: 'IL', postalCode: '60601', country: 'USA' },
    ]);
    expect(patient.telecom).toEqual([{ system: 'phone', use: 'home', value: '+1 202 5550101' }]);
  });

  test.each([
    ['M', 'male'],
    ['F', 'female'],
    ['O', 'other'],
    ['A', 'other'],
    ['N', 'other'],
    ['U', 'unknown'],
    ['X', 'unknown'],
  ])('sex %s maps to gender %s', (sex, gender) => {
    expect(map(withField(a01, 'PID', 8, sex)).patient.gender).toBe(gender);
  });

  test('records which message it came from', () => {
    const { patient } = map(a01);
    expect(sourceOf(patient)).toEqual({ messageId: 'FSH-DEMO-MSG-0001', timestamp: '2026-11-10T09:00:00-06:00' });
    expect(patient.meta?.source).toBe('urn:hl7v2:DEMOEHR:DEMOCLINIC:FSH-DEMO-MSG-0001');

    const stamp = patient.extension?.find((e) => e.url === SOURCE_EXTENSION_URL);
    expect(stamp?.extension?.find((e) => e.url === 'sendingApplication')?.valueString).toBe('DEMOEHR');
    expect(stamp?.extension?.find((e) => e.url === 'sendingFacility')?.valueString).toBe('DEMOCLINIC');
  });

  test('omits what the message lacks: no empty arrays, no undefined', () => {
    const sparse = withField(withField(withField(a01, 'PID', 11, ''), 'PID', 13, ''), 'PID', 5, 'Sampleton^Alex');
    const { patient } = map(sparse);
    expect(patient).not.toHaveProperty('address');
    expect(patient).not.toHaveProperty('telecom');
    expect(patient.name).toEqual([{ family: 'Sampleton', given: ['Alex'] }]);
    expect(JSON.stringify(patient)).not.toContain('[]');
  });
});

describe('encounter', () => {
  test('maps the A01 encounter', () => {
    const { encounter } = map(a01);
    expect(encounter.status).toBe('in-progress');
    expect(encounter.class).toEqual({
      system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode',
      code: 'IMP',
      display: 'inpatient encounter',
    });
    expect(encounter.identifier).toEqual([
      {
        system: 'https://example.org/fhir/sid/democlinic/visit',
        value: 'FSH-DEMO-VISIT-0001',
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: 'VN' }] },
      },
    ]);
    expect(encounter.location).toEqual([{ location: { display: 'DEMOHOSP NORTH room 101 bed 1' }, status: 'active' }]);
    expect(encounter.participant).toEqual([
      {
        type: [
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'ATND', display: 'attender' }] },
        ],
        individual: {
          identifier: { system: 'https://example.org/fhir/sid/democlinic/practitioner', value: 'DEMO-CLINICIAN-01' },
          display: 'Morgan Example',
        },
      },
    ]);
    expect(encounter.period).toEqual({ start: '2026-11-10T09:00:00-06:00' });
    expect(encounter.subject).toBeUndefined();
    expect(sourceOf(encounter)?.messageId).toBe('FSH-DEMO-MSG-0001');
  });

  test('the A08 shows the new room', () => {
    expect(map(a08).encounter.location?.[0].location.display).toBe('DEMOHOSP NORTH room 102 bed 1');
  });

  test.each([
    ['I', 'IMP'],
    ['O', 'AMB'],
    ['E', 'EMER'],
  ])('patient class %s maps to %s', (patientClass, code) => {
    expect(map(withField(a01, 'PV1', 2, patientClass)).encounter.class?.code).toBe(code);
  });

  test('a missing patient class is rejected, because FHIR requires Encounter.class', () => {
    expect(() => map(withField(a01, 'PV1', 2, ''))).toThrow(/PV1-2/);
  });

  test('omits location, clinician and period when the message lacks them', () => {
    const sparse = withField(withField(withField(a01, 'PV1', 3, ''), 'PV1', 7, ''), 'PV1', 44, '');
    const { encounter } = map(sparse);
    expect(encounter).not.toHaveProperty('location');
    expect(encounter).not.toHaveProperty('participant');
    expect(encounter).not.toHaveProperty('period');
  });
});

describe('coverage', () => {
  test('maps IN1 to a Coverage', () => {
    const { coverage } = map(a01);
    expect(coverage?.status).toBe('active');
    expect(coverage?.identifier).toEqual([
      { system: 'https://example.org/fhir/sid/democlinic/policy', value: 'FSH-DEMO-POLICY-0001' },
    ]);
    expect(coverage?.subscriberId).toBeUndefined();
    expect(coverage?.payor).toEqual([{ identifier: { value: 'DEMO-PAYER-01' }, display: 'Example Health Plan' }]);
    expect(coverage?.class).toEqual([
      {
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/coverage-class', code: 'plan' }] },
        value: 'DEMO-PLAN-01',
      },
    ]);
    expect(coverage?.beneficiary).toBeUndefined();
    expect(sourceOf(coverage!)?.messageId).toBe('FSH-DEMO-MSG-0001');
  });

  test('no IN1 segment, no Coverage', () => {
    expect(map(withoutSegment(a01, 'IN1')).coverage).toBeUndefined();
  });
});
