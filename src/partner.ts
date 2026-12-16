import type { MedplumClient } from '@medplum/core';
import type { Organization } from '@medplum/fhirtypes';
import { ConfigurationError, MessageError } from './errors';
import { identifierQuery } from './search';

/**
 * The settings that differ per partner. They are stored on the partner's
 * Organization resource, so onboarding or correcting a partner is a data
 * change, not a release.
 */
export interface PartnerSettings {
  /** System URI for `Patient.identifier` (PID-3). */
  patientIdSystem: string;
  /** System URI for `Encounter.identifier` (PV1-19). */
  visitIdSystem: string;
  /** System URI for `Coverage.identifier` (IN1-36). */
  policySystem: string;
  /** System URI for the attending clinician's identifier (PV1-7). */
  practitionerIdSystem: string;
  /** Fixed UTC offset applied to HL7 timestamps, e.g. `-06:00`. Ignores daylight saving. */
  utcOffset: string;
}

/** Identifier system for a partner's Organization. The value is `<MSH-3>:<MSH-4>`. */
export const PARTNER_ID_SYSTEM = 'https://example.org/fhir/sid/hl7v2-sender';

/** Extension on the Organization that holds the settings, one sub-extension each. */
export const SETTINGS_EXTENSION_URL = 'https://example.org/fhir/StructureDefinition/hl7v2-partner-settings';

const SYSTEM_SETTINGS = ['patientIdSystem', 'visitIdSystem', 'policySystem', 'practitionerIdSystem'] as const;

/**
 * Build the identifier value for a sender.
 *
 * @param sendingApp - MSH-3.
 * @param sendingFacility - MSH-4.
 * @returns `<MSH-3>:<MSH-4>`.
 */
function senderKey(sendingApp: string, sendingFacility: string): string {
  return `${sendingApp}:${sendingFacility}`;
}

/**
 * Build the Organization resource for a partner. Used by onboarding and by the
 * tests; the Bot itself only reads it. Defines the shape `settingsFor` expects.
 *
 * @param name - The partner's display name.
 * @param sendingApp - MSH-3.
 * @param sendingFacility - MSH-4.
 * @param settings - The partner's settings.
 * @returns The Organization, without an id.
 */
export function partnerOrganization(
  name: string,
  sendingApp: string,
  sendingFacility: string,
  settings: PartnerSettings
): Organization {
  return {
    resourceType: 'Organization',
    name,
    identifier: [{ system: PARTNER_ID_SYSTEM, value: senderKey(sendingApp, sendingFacility) }],
    extension: [
      {
        url: SETTINGS_EXTENSION_URL,
        extension: [
          ...SYSTEM_SETTINGS.map((setting) => ({ url: setting, valueUri: settings[setting] })),
          { url: 'utcOffset', valueString: settings.utcOffset },
        ],
      },
    ],
  };
}

/**
 * Read and validate the settings on a partner's Organization. They can be
 * edited outside a release, so nothing is assumed.
 *
 * @param organization - The partner's Organization.
 * @param key - `<MSH-3>:<MSH-4>`, for error text.
 * @returns The validated settings.
 * @throws ConfigurationError naming the missing or malformed settings.
 */
function readSettings(organization: Organization, key: string): PartnerSettings {
  const settings = organization.extension?.find((e) => e.url === SETTINGS_EXTENSION_URL)?.extension ?? [];

  const read = (name: string): string | undefined => {
    const entry = settings.find((e) => e.url === name);
    return entry?.valueUri ?? entry?.valueString;
  };

  const missing = [...SYSTEM_SETTINGS, 'utcOffset'].filter((name) => !read(name));
  if (missing.length > 0) {
    throw new ConfigurationError(`Partner settings for ${key} are missing: ${missing.join(', ')}`);
  }

  const utcOffset = read('utcOffset') as string;
  if (!/^[+-]\d{2}:\d{2}$/.test(utcOffset)) {
    throw new ConfigurationError(`Partner settings for ${key} have an invalid utcOffset (expected a form like -06:00)`);
  }

  return {
    patientIdSystem: read('patientIdSystem') as string,
    visitIdSystem: read('visitIdSystem') as string,
    policySystem: read('policySystem') as string,
    practitionerIdSystem: read('practitionerIdSystem') as string,
    utcOffset,
  };
}

/**
 * Look up a sender's settings by MSH-3 and MSH-4. One search; no writes.
 *
 * This is a configuration check, not authentication: it does not prove who
 * sent the message.
 *
 * @param medplum - The Medplum client.
 * @param sendingApp - MSH-3.
 * @param sendingFacility - MSH-4.
 * @param messageId - MSH-10, attached to the error if the sender is unknown.
 * @returns The sender's settings.
 * @throws MessageError (`UNKNOWN_SENDER`) when no Organization matches.
 * @throws ConfigurationError when the stored settings are incomplete.
 */
export async function settingsFor(
  medplum: MedplumClient,
  sendingApp: string,
  sendingFacility: string,
  messageId?: string
): Promise<PartnerSettings> {
  const key = senderKey(sendingApp, sendingFacility);
  const organization = await medplum.searchOne('Organization', identifierQuery(PARTNER_ID_SYSTEM, key));

  if (!organization) {
    throw new MessageError('UNKNOWN_SENDER', `No partner settings for sender ${sendingApp} / ${sendingFacility}`, messageId);
  }

  return readSettings(organization, key);
}
