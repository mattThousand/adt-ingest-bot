import type { Coverage, Encounter, Extension, Patient, Resource } from '@medplum/fhirtypes';
import { MessageError } from './errors';
import type { PartnerSettings } from './partner';
import type { AdtMessage } from './types';

/** The output of the mapping, before any server ids or references exist. */
export interface MappedResources {
  patient: Patient;
  encounter: Encounter;
  coverage?: Coverage;
}

/**
 * Extension recording the HL7 message that last wrote a resource: MSH-10,
 * MSH-3, MSH-4 and MSH-7. It gives traceability, and `writeOne` reads it back
 * to detect replays and out-of-order messages.
 */
export const SOURCE_EXTENSION_URL = 'https://example.org/fhir/StructureDefinition/hl7v2-source-message';

/**
 * Build the source extension for a message.
 *
 * @param msg - The validated message.
 * @param settings - The sender's settings, for the UTC offset.
 * @returns The extension to place on each resource.
 */
function sourceExtension(msg: AdtMessage, settings: PartnerSettings): Extension {
  return {
    url: SOURCE_EXTENSION_URL,
    extension: [
      { url: 'messageId', valueString: msg.source.messageId },
      { url: 'sendingApplication', valueString: msg.source.sendingApp },
      { url: 'sendingFacility', valueString: msg.source.sendingFacility },
      { url: 'messageTimestamp', valueDateTime: toFhirDateTime(msg.source.timestamp, settings.utcOffset) },
    ],
  };
}

/**
 * Build the value for `meta.source`.
 *
 * @param msg - The validated message.
 * @returns `urn:hl7v2:<MSH-3>:<MSH-4>:<MSH-10>`.
 */
function sourceUri(msg: AdtMessage): string {
  return `urn:hl7v2:${msg.source.sendingApp}:${msg.source.sendingFacility}:${msg.source.messageId}`;
}

/**
 * Read the source extension off a stored resource.
 *
 * @param resource - A resource written by this Bot.
 * @returns MSH-10 and MSH-7 of the message that last wrote it, or undefined if
 *   the resource has no source extension.
 */
export function sourceOf(resource: Resource): { messageId: string; timestamp: string } | undefined {
  const extensions = (resource as { extension?: Extension[] }).extension;
  const stamp = extensions?.find((e) => e.url === SOURCE_EXTENSION_URL);
  const messageId = stamp?.extension?.find((e) => e.url === 'messageId')?.valueString;
  const timestamp = stamp?.extension?.find((e) => e.url === 'messageTimestamp')?.valueDateTime;
  return messageId && timestamp ? { messageId, timestamp } : undefined;
}

/**
 * Convert an HL7 date to a FHIR date.
 *
 * @param hl7 - An HL7 date such as `19850520`.
 * @returns The FHIR date, e.g. `1985-05-20`.
 */
export function toFhirDate(hl7: string): string {
  return `${hl7.slice(0, 4)}-${hl7.slice(4, 6)}-${hl7.slice(6, 8)}`;
}

/**
 * Convert an HL7 timestamp to a FHIR dateTime. Missing time parts default to zero.
 *
 * @param hl7 - An HL7 timestamp such as `20261110090000`, with no time zone.
 * @param utcOffset - The partner's UTC offset, e.g. `-06:00`.
 * @returns The FHIR dateTime, e.g. `2026-11-10T09:00:00-06:00`.
 */
export function toFhirDateTime(hl7: string, utcOffset: string): string {
  const hours = hl7.slice(8, 10) || '00';
  const minutes = hl7.slice(10, 12) || '00';
  const seconds = hl7.slice(12, 14) || '00';
  return `${toFhirDate(hl7)}T${hours}:${minutes}:${seconds}${utcOffset}`;
}

/**
 * Map PID-8 to `Patient.gender`, per the v2-to-FHIR AdministrativeSex concept
 * map (A and N map to `other`).
 *
 * @param sex - PID-8.
 * @returns The FHIR gender; `unknown` for an absent or unrecognised code.
 */
function toGender(sex: string | undefined): Patient['gender'] {
  switch (sex) {
    case 'M':
      return 'male';
    case 'F':
      return 'female';
    case 'O':
    case 'A':
    case 'N':
      return 'other';
    default:
      return 'unknown';
  }
}

/**
 * PV1-2 to `Encounter.class` (v3-ActCode), per the v2-to-FHIR PatientClass
 * concept map. `Encounter.class` is required in R4, so any other class is
 * rejected.
 */
const ENCOUNTER_CLASS: Record<string, { code: string; display: string }> = {
  I: { code: 'IMP', display: 'inpatient encounter' },
  O: { code: 'AMB', display: 'ambulatory' },
  E: { code: 'EMER', display: 'emergency' },
};

/**
 * Map PID to Patient. The identifier system comes from partner settings, not
 * CX.4, so that it is a URI and unique per partner.
 *
 * @param msg - The validated message.
 * @param settings - The sender's settings.
 * @returns The Patient, without an id.
 */
function mapPatient(msg: AdtMessage, settings: PartnerSettings): Patient {
  const p = msg.patient;

  const patient: Patient = {
    resourceType: 'Patient',
    meta: { source: sourceUri(msg) },
    extension: [sourceExtension(msg, settings)],

    identifier: [
      {
        system: settings.patientIdSystem,
        value: p.id.value,
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: p.id.type ?? 'MR' }] },
      },
    ],

    gender: toGender(p.sex),
  };

  if (p.family || p.given.length > 0) {
    patient.name = [
      {
        ...(p.family ? { family: p.family } : {}),
        ...(p.given.length > 0 ? { given: p.given } : {}),
      },
    ];
  }

  if (p.birthDate) {
    patient.birthDate = toFhirDate(p.birthDate);
  }

  if (p.address) {
    patient.address = [
      {
        ...(p.address.use === 'H' ? { use: 'home' as const } : {}),
        ...(p.address.line ? { line: [p.address.line] } : {}),
        ...(p.address.city ? { city: p.address.city } : {}),
        ...(p.address.state ? { state: p.address.state } : {}),
        ...(p.address.postalCode ? { postalCode: p.address.postalCode } : {}),
        ...(p.address.country ? { country: p.address.country } : {}),
      },
    ];
  }

  if (p.phone?.local) {
    const number = [p.phone.countryCode ? `+${p.phone.countryCode}` : undefined, p.phone.areaCode, p.phone.local]
      .filter(Boolean)
      .join(' ');
    patient.telecom = [{ system: 'phone', use: 'home', value: number }];
  }

  return patient;
}

/**
 * Map PV1 to Encounter. Status is `in-progress` for both A01 and A08. Location
 * is a display string and the attending clinician a logical reference by
 * identifier; neither is resolved to a Location or Practitioner resource.
 *
 * @param msg - The validated message.
 * @param settings - The sender's settings.
 * @returns The Encounter, without an id or `subject` (set in the write stage).
 * @throws MessageError if PV1-2 is missing or not I, O or E.
 */
function mapEncounter(msg: AdtMessage, settings: PartnerSettings): Encounter {
  const v = msg.visit;

  const encounterClass = v.patientClass ? ENCOUNTER_CLASS[v.patientClass] : undefined;
  if (!encounterClass) {
    throw new MessageError('MISSING_REQUIRED_FIELD', 'PV1-2 (patient class) is missing or not one of I, O, E', msg.source.messageId);
  }

  const encounter: Encounter = {
    resourceType: 'Encounter',
    meta: { source: sourceUri(msg) },
    extension: [sourceExtension(msg, settings)],

    identifier: [
      {
        system: settings.visitIdSystem,
        value: v.id.value,
        type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v2-0203', code: v.id.type ?? 'VN' }] },
      },
    ],

    status: 'in-progress',

    class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', ...encounterClass },

  };

  if (v.location) {
    const { facility, pointOfCare, room, bed } = v.location;
    const label = [facility, pointOfCare, room ? `room ${room}` : undefined, bed ? `bed ${bed}` : undefined]
      .filter(Boolean)
      .join(' ');
    encounter.location = [{ location: { display: label }, status: 'active' }];
  }

  if (v.attending) {
    const name = [v.attending.given, v.attending.family].filter(Boolean).join(' ');
    encounter.participant = [
      {
        type: [
          { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'ATND', display: 'attender' }] },
        ],
        individual: {
          ...(v.attending.id ? { identifier: { system: settings.practitionerIdSystem, value: v.attending.id } } : {}),
          ...(name ? { display: name } : {}),
        },
      },
    ];
  }

  if (v.admitTime) {
    encounter.period = { start: toFhirDateTime(v.admitTime, settings.utcOffset) };
  }

  return encounter;
}

/**
 * Map IN1 to Coverage. The identifier is the policy number (IN1-36), not the
 * plan id (IN1-2), which many members share.
 *
 * @param msg - The validated message.
 * @param settings - The sender's settings.
 * @returns The Coverage, without an id or `beneficiary` (set in the write
 *   stage), or undefined when the message has no IN1.
 */
function mapCoverage(msg: AdtMessage, settings: PartnerSettings): Coverage | undefined {
  const ins = msg.insurance;
  if (!ins) {
    return undefined;
  }

  return {
    resourceType: 'Coverage',
    meta: { source: sourceUri(msg) },
    extension: [sourceExtension(msg, settings)],

    identifier: [{ system: settings.policySystem, value: ins.policyNumber }],

    status: 'active',

    payor: [
      {
        ...(ins.payerId ? { identifier: { value: ins.payerId } } : {}),
        ...(ins.payerName ? { display: ins.payerName } : {}),
      },
    ],

    ...(ins.planId
      ? {
          class: [
            {
              type: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/coverage-class', code: 'plan' }] },
              value: ins.planId,
            },
          ],
        }
      : {}),

  } as Coverage;
}

/**
 * Map a validated message to FHIR R4, following the HL7 v2-to-FHIR
 * implementation guide. Pure: no server access.
 *
 * @param msg - The validated message.
 * @param settings - The sender's settings.
 * @returns The Patient, the Encounter, and the Coverage when there is an IN1.
 * @throws MessageError if the patient class cannot be mapped.
 */
export function mapAdt(msg: AdtMessage, settings: PartnerSettings): MappedResources {
  return {
    patient: mapPatient(msg, settings),
    encounter: mapEncounter(msg, settings),
    coverage: mapCoverage(msg, settings),
  };
}
