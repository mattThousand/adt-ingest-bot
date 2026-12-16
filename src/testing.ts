import type { MedplumClient } from '@medplum/core';
import { readFileSync } from 'node:fs';
import { partnerOrganization, type PartnerSettings } from './partner';

/** Settings for the partner that sent the fixtures. */
export const DEMO_SETTINGS: PartnerSettings = {
  patientIdSystem: 'https://example.org/fhir/sid/democlinic/mrn',
  visitIdSystem: 'https://example.org/fhir/sid/democlinic/visit',
  policySystem: 'https://example.org/fhir/sid/democlinic/policy',
  practitionerIdSystem: 'https://example.org/fhir/sid/democlinic/practitioner',
  utcOffset: '-06:00',
};

/**
 * Create the demo partner's Organization, as onboarding would.
 *
 * @param medplum - The client to create it in.
 * @returns The created Organization.
 */
export async function seedDemoPartner(medplum: MedplumClient) {
  return medplum.createResource(partnerOrganization('Demo Clinic', 'DEMOEHR', 'DEMOCLINIC', DEMO_SETTINGS));
}

/**
 * Load one of the synthetic messages in `fixtures/`.
 *
 * @param name - The fixture's file name, without extension.
 * @returns The message text, with line breaks as stored in the file.
 */
export function loadFixture(name: 'adt_a01' | 'adt_a08'): string {
  return readFileSync(new URL(`../fixtures/${name}.hl7`, import.meta.url), 'utf8');
}

/**
 * Return a copy of `message` with one field replaced, using HL7 numbering:
 * `withField(msg, 'PID', 3, '')` blanks PID-3.
 *
 * MSH-1 is the field separator itself, so MSH fields sit one index lower than
 * in other segments.
 *
 * @param message - The message text.
 * @param segment - Segment name, e.g. `PID`.
 * @param field - Field number, 1-based.
 * @param value - The replacement value.
 * @returns The modified message.
 */
export function withField(message: string, segment: string, field: number, value: string): string {
  return message
    .split('\n')
    .map((line) => {
      if (!line.startsWith(segment + '|')) {
        return line;
      }
      const fields = line.split('|');
      const index = segment === 'MSH' ? field - 1 : field;
      while (fields.length <= index) {
        fields.push('');
      }
      fields[index] = value;
      return fields.join('|');
    })
    .join('\n');
}

/**
 * Return a copy of `message` with every line of the given segment removed.
 *
 * @param message - The message text.
 * @param segment - Segment name, e.g. `IN1`.
 * @returns The modified message.
 */
export function withoutSegment(message: string, segment: string): string {
  return message
    .split('\n')
    .filter((line) => !line.startsWith(segment + '|'))
    .join('\n');
}
