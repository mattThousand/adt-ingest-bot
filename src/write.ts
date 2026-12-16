import { createReference, type MedplumClient, type WithId } from '@medplum/core';
import type { Coverage, Encounter, Patient } from '@medplum/fhirtypes';
import { sourceOf, type MappedResources } from './map';
import { identifierQuery } from './search';

/**
 * What happened to one resource.
 *
 * - `created`: nothing was stored under its identifier.
 * - `updated`: an older version was stored, and this message replaced it.
 * - `duplicate`: the stored resource was last written by this same message.
 * - `stale`: the stored resource was last written by a newer message.
 */
export type WriteOutcome = 'created' | 'updated' | 'duplicate' | 'stale';

/** The server id and outcome of each resource. Safe to log: it holds no PHI. */
export interface WriteResult {
  patient: { id: string; outcome: WriteOutcome };
  encounter: { id: string; outcome: WriteOutcome };
  coverage?: { id: string; outcome: WriteOutcome };
}

type Keyed = Patient | Encounter | Coverage;

/**
 * The search that finds a resource by its first identifier (system and value).
 *
 * @param resource - The mapped resource.
 * @returns A search query string.
 */
function queryFor(resource: Keyed): string {
  const key = resource.identifier?.[0];
  return identifierQuery(key?.system, key?.value);
}

/**
 * Look up the stored copy of a resource.
 *
 * @param medplum - The Medplum client.
 * @param resource - The mapped resource.
 * @returns The stored resource, or undefined when none has that identifier.
 * @throws OperationOutcomeError if the search fails. Two matches do not fail it: it returns one.
 */
async function findStored<T extends Keyed>(medplum: MedplumClient, resource: T): Promise<WithId<T> | undefined> {
  return (await medplum.searchOne(resource.resourceType, queryFor(resource))) as WithId<T> | undefined;
}

/**
 * Write one resource, given the stored copy found for its identifier.
 *
 * 1. If the stored copy was last written by this same message (MSH-10), skip: `duplicate`.
 * 2. If it was last written by a newer message (MSH-7), skip: `stale`.
 * 3. Otherwise conditional update: replace the match, or create it.
 *
 * This makes replays, A08 updates and out-of-order delivery safe, and lets a
 * resend complete a run that failed between writes.
 *
 * The search and the update are separate requests, so two messages for the
 * same resource processed concurrently could write the older one last.
 *
 * @param medplum - The Medplum client.
 * @param resource - The mapped resource, carrying its identifier and source extension.
 * @param existing - The result of `findStored` for this resource.
 * @returns The id of the stored resource, whether or not this call wrote it,
 *   and the outcome.
 * @throws OperationOutcomeError if the update fails.
 */
async function writeOne<T extends Keyed>(
  medplum: MedplumClient,
  resource: T,
  existing: WithId<T> | undefined
): Promise<{ id: string; outcome: WriteOutcome }> {
  if (existing) {
    const stored = sourceOf(existing);
    const incoming = sourceOf(resource);

    if (stored && incoming) {
      if (stored.messageId === incoming.messageId) {
        return { id: existing.id, outcome: 'duplicate' };
      }

      if (Date.parse(stored.timestamp) > Date.parse(incoming.timestamp)) {
        return { id: existing.id, outcome: 'stale' };
      }
    }
  }

  const saved = await medplum.upsertResource(resource, queryFor(resource));
  return { id: saved.id, outcome: existing ? 'updated' : 'created' };
}

/**
 * Write the Patient, then the Encounter and the Coverage together.
 *
 * The three lookups run at the same time, before any write. The Patient is
 * written first because the other two reference it by id. The Encounter and
 * the Coverage do not depend on each other, so they are written at the same
 * time; both are left to finish before a failure in either is thrown.
 *
 * The writes are not wrapped in a transaction bundle: hosted Medplum is
 * documented as applying those without rollback. If a write throws, the
 * others stay, and resending the message completes the rest.
 *
 * @param medplum - The Medplum client.
 * @param mapped - The output of `mapAdt`.
 * @returns The id and outcome of each resource.
 * @throws OperationOutcomeError if any search or update fails.
 */
export async function writeResources(medplum: MedplumClient, mapped: MappedResources): Promise<WriteResult> {
  const [storedPatient, storedEncounter, storedCoverage] = await Promise.all([
    findStored(medplum, mapped.patient),
    findStored(medplum, mapped.encounter),
    mapped.coverage ? findStored(medplum, mapped.coverage) : undefined,
  ]);

  const patientWrite = await writeOne(medplum, mapped.patient, storedPatient);

  const patientReference = createReference({ resourceType: 'Patient', id: patientWrite.id });

  const [encounterSettled, coverageSettled] = await Promise.allSettled([
    writeOne(medplum, { ...mapped.encounter, subject: patientReference }, storedEncounter),
    mapped.coverage
      ? writeOne(medplum, { ...mapped.coverage, beneficiary: patientReference }, storedCoverage)
      : undefined,
  ]);

  if (encounterSettled.status === 'rejected') {
    throw encounterSettled.reason;
  }
  if (coverageSettled.status === 'rejected') {
    throw coverageSettled.reason;
  }

  const encounterWrite = encounterSettled.value;
  const coverageWrite = coverageSettled.value;

  return { patient: patientWrite, encounter: encounterWrite, ...(coverageWrite ? { coverage: coverageWrite } : {}) };
}
