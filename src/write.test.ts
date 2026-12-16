import type { MedplumClient } from '@medplum/core';
import type { Coverage, Encounter, Patient } from '@medplum/fhirtypes';
import { MockClient } from '@medplum/mock';
import { mapAdt } from './map';
import { parseAdt } from './parse';
import { DEMO_SETTINGS, loadFixture, withField, withoutSegment } from './testing';
import { writeResources } from './write';

const a01 = loadFixture('adt_a01');
const a08 = loadFixture('adt_a08');

const PATIENT = 'identifier=https://example.org/fhir/sid/democlinic/mrn|FSH-DEMO-PAT-0001';
const VISIT_1 = 'identifier=https://example.org/fhir/sid/democlinic/visit|FSH-DEMO-VISIT-0001';
const POLICY = 'identifier=https://example.org/fhir/sid/democlinic/policy|FSH-DEMO-POLICY-0001';

/**
 * Run one message through parse, map and write.
 *
 * @param medplum - The test client.
 * @param text - The message text.
 * @returns The write result.
 */
async function run(medplum: MedplumClient, text: string) {
  return writeResources(medplum, mapAdt(parseAdt(text), DEMO_SETTINGS));
}

/**
 * Count the resources of each type under the demo partner's identifier
 * systems. Scoped by system because MockClient is seeded with sample resources
 * of its own.
 *
 * @param medplum - The test client.
 * @returns The number of Patients, Encounters and Coverages.
 */
async function counts(medplum: MedplumClient) {
  const sid = 'identifier=https://example.org/fhir/sid/democlinic';
  return {
    patients: (await medplum.searchResources('Patient', `${sid}/mrn|`)).length,
    encounters: (await medplum.searchResources('Encounter', `${sid}/visit|`)).length,
    coverages: (await medplum.searchResources('Coverage', `${sid}/policy|`)).length,
  };
}

let medplum: MockClient;
beforeEach(() => {
  medplum = new MockClient();
});
afterEach(() => {
  vi.restoreAllMocks();
});

test('A01 creates the three resources, linked to the patient', async () => {
  const result = await run(medplum, a01);

  expect(result.patient.outcome).toBe('created');
  expect(result.encounter.outcome).toBe('created');
  expect(result.coverage?.outcome).toBe('created');
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 1, coverages: 1 });

  const encounter = (await medplum.searchOne('Encounter', VISIT_1)) as Encounter;
  const coverage = (await medplum.searchOne('Coverage', POLICY)) as Coverage;
  expect(encounter.subject?.reference).toBe(`Patient/${result.patient.id}`);
  expect(coverage.beneficiary.reference).toBe(`Patient/${result.patient.id}`);
});

test('replaying the A01 writes nothing', async () => {
  const first = await run(medplum, a01);

  const upsert = vi.spyOn(medplum, 'upsertResource');
  const create = vi.spyOn(medplum, 'createResource');
  const update = vi.spyOn(medplum, 'updateResource');

  const second = await run(medplum, a01);

  expect(second).toEqual({
    patient: { id: first.patient.id, outcome: 'duplicate' },
    encounter: { id: first.encounter.id, outcome: 'duplicate' },
    coverage: { id: first.coverage?.id, outcome: 'duplicate' },
  });
  expect(upsert).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 1, coverages: 1 });
});

test('A08 updates the existing patient and encounter in place', async () => {
  const first = await run(medplum, a01);
  const second = await run(medplum, a08);

  expect(second.patient).toEqual({ id: first.patient.id, outcome: 'updated' });
  expect(second.encounter).toEqual({ id: first.encounter.id, outcome: 'updated' });
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 1, coverages: 1 });

  const patient = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  const encounter = (await medplum.searchOne('Encounter', VISIT_1)) as Encounter;
  expect(patient.address?.[0].line).toEqual(['200 Example Blvd']);
  expect(patient.telecom?.[0].value).toBe('+1 202 5550102');
  expect(encounter.location?.[0].location.display).toBe('DEMOHOSP NORTH room 102 bed 1');
});

test('an A08 that arrives before its A01 creates the resources', async () => {
  const result = await run(medplum, a08);

  expect(result.patient.outcome).toBe('created');
  expect(result.encounter.outcome).toBe('created');
  expect(result.coverage?.outcome).toBe('created');
});

test('a late A01 does not overwrite the newer A08', async () => {
  await run(medplum, a08);
  const late = await run(medplum, a01);

  expect(late.patient.outcome).toBe('stale');
  expect(late.encounter.outcome).toBe('stale');
  expect(late.coverage?.outcome).toBe('stale');

  const patient = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  expect(patient.address?.[0].line).toEqual(['200 Example Blvd']);
});

test('a late A01 still adds coverage that the newer A08 did not carry', async () => {
  const first = await run(medplum, withoutSegment(a08, 'IN1'));
  const late = await run(medplum, a01);

  expect(late.patient.outcome).toBe('stale');
  expect(late.encounter.outcome).toBe('stale');
  expect(late.coverage?.outcome).toBe('created');

  const coverage = (await medplum.searchOne('Coverage', POLICY)) as Coverage;
  expect(coverage.beneficiary.reference).toBe(`Patient/${first.patient.id}`);
});

test('a new visit for a known patient: patient updated, second encounter created', async () => {
  await run(medplum, a01);

  let secondVisit = withField(a08, 'PV1', 19, 'FSH-DEMO-VISIT-0002^^^FSHDEMO^VN');
  secondVisit = withField(secondVisit, 'MSH', 10, 'FSH-DEMO-MSG-0003');
  const result = await run(medplum, secondVisit);

  expect(result.patient.outcome).toBe('updated');
  expect(result.encounter.outcome).toBe('created');
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 2, coverages: 1 });

  const firstVisit = (await medplum.searchOne('Encounter', VISIT_1)) as Encounter;
  expect(firstVisit.location?.[0].location.display).toBe('DEMOHOSP NORTH room 101 bed 1');
});

test('replaying a message after a failure halfway completes the write', async () => {
  const realUpsert = medplum.upsertResource.bind(medplum);
  let failedOnce = false;
  vi.spyOn(medplum, 'upsertResource').mockImplementation(async (resource, query, options) => {
    if (resource.resourceType === 'Encounter' && !failedOnce) {
      failedOnce = true;
      throw new Error('simulated outage');
    }
    return realUpsert(resource, query, options);
  });

  await expect(run(medplum, a01)).rejects.toThrow('simulated outage');
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 0, coverages: 1 });

  const retry = await run(medplum, a01);
  expect(retry.patient.outcome).toBe('duplicate');
  expect(retry.encounter.outcome).toBe('created');
  expect(retry.coverage?.outcome).toBe('duplicate');
  expect(await counts(medplum)).toEqual({ patients: 1, encounters: 1, coverages: 1 });
});

test('an old message replayed after a newer one writes nothing', async () => {
  await run(medplum, a01);
  await run(medplum, a08);
  const upsert = vi.spyOn(medplum, 'upsertResource');

  const replay = await run(medplum, a01);

  expect(replay.patient.outcome).toBe('stale');
  expect(replay.encounter.outcome).toBe('stale');
  expect(replay.coverage?.outcome).toBe('stale');
  expect(upsert).not.toHaveBeenCalled();

  const patient = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  expect(patient.address?.[0].line).toEqual(['200 Example Blvd']);
});

test('on equal timestamps the later arrival is written', async () => {
  await run(medplum, a01);
  const sameSecond = withField(a08, 'MSH', 7, parseAdt(a01).source.timestamp);

  const result = await run(medplum, sameSecond);

  expect(result.patient.outcome).toBe('updated');
  const patient = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  expect(patient.address?.[0].line).toEqual(['200 Example Blvd']);
});

test('an A08 replaces the patient: a field it does not carry is removed', async () => {
  await run(medplum, a01);
  const before = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  expect(before.telecom).toBeDefined();

  await run(medplum, withField(a08, 'PID', 13, ''));

  const after = (await medplum.searchOne('Patient', PATIENT)) as Patient;
  expect(after.telecom).toBeUndefined();
});

test('two stored patients sharing an identifier: the write fails and picks neither', async () => {
  const [system, value] = PATIENT.replace('identifier=', '').split('|');
  await medplum.createResource<Patient>({ resourceType: 'Patient', identifier: [{ system, value }] });
  await medplum.createResource<Patient>({ resourceType: 'Patient', identifier: [{ system, value }] });

  await expect(run(medplum, a01)).rejects.toThrow(/Multiple resources found/);

  expect(await counts(medplum)).toEqual({ patients: 2, encounters: 0, coverages: 0 });
});

test('all three lookups finish before any save, and the patient is saved first', async () => {
  const calls: string[] = [];
  const realSearch = medplum.searchOne.bind(medplum);
  const realUpsert = medplum.upsertResource.bind(medplum);
  vi.spyOn(medplum, 'searchOne').mockImplementation((type, query, options) => {
    const search = realSearch(type, query, options);
    void search.then(() => calls.push(`find ${type}`));
    return search;
  });
  vi.spyOn(medplum, 'upsertResource').mockImplementation(async (resource, query, options) => {
    calls.push(`save ${resource.resourceType}`);
    return realUpsert(resource, query, options);
  });

  await run(medplum, a01);

  expect(calls.slice(0, 3).sort()).toEqual(['find Coverage', 'find Encounter', 'find Patient']);
  expect(calls[3]).toBe('save Patient');
  expect(calls.slice(4).sort()).toEqual(['save Coverage', 'save Encounter']);
});

test('a comma in a patient ID does not reach another patient', async () => {
  await run(medplum, a01);
  const before = await medplum.searchOne('Patient', PATIENT);

  const later = withField(withField(a01, 'MSH', 10, 'FSH-DEMO-MSG-0099'), 'MSH', 7, '20270101000000');
  const result = await run(medplum, withField(later, 'PID', 3, 'OTHER,FSH-DEMO-PAT-0001'));

  expect(result.patient.outcome).toBe('created');
  expect(result.patient.id).not.toBe(before?.id);
  expect(await medplum.readResource('Patient', before?.id as string)).toEqual(before);
});
