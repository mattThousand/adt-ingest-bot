import { MockClient } from '@medplum/mock';
import { ConfigurationError, MessageError } from './errors';
import { partnerOrganization, settingsFor, SETTINGS_EXTENSION_URL } from './partner';
import { DEMO_SETTINGS, seedDemoPartner } from './testing';

let medplum: MockClient;
beforeEach(() => {
  medplum = new MockClient();
});

test('finds a stored partner by sending application and facility', async () => {
  await seedDemoPartner(medplum);

  expect(await settingsFor(medplum, 'DEMOEHR', 'DEMOCLINIC')).toEqual(DEMO_SETTINGS);
});

test('an unknown sender is rejected, and the error carries the message ID', async () => {
  await seedDemoPartner(medplum);

  const lookup = settingsFor(medplum, 'OTHEREHR', 'DEMOCLINIC', 'MSG-1');
  await expect(lookup).rejects.toThrow(MessageError);
  await expect(lookup).rejects.toMatchObject({ code: 'UNKNOWN_SENDER', messageId: 'MSG-1' });
});

test('the same product at a different site is a different partner', async () => {
  await seedDemoPartner(medplum);

  await expect(settingsFor(medplum, 'DEMOEHR', 'OTHERCLINIC')).rejects.toMatchObject({ code: 'UNKNOWN_SENDER' });
});

test('two partners are kept apart', async () => {
  await seedDemoPartner(medplum);
  const second = { ...DEMO_SETTINGS, patientIdSystem: 'https://example.org/fhir/sid/westside/mrn', utcOffset: '-08:00' };
  await medplum.createResource(partnerOrganization('Westside Clinic', 'OTHEREHR', 'WESTSIDE', second));

  expect((await settingsFor(medplum, 'DEMOEHR', 'DEMOCLINIC')).utcOffset).toBe('-06:00');
  expect((await settingsFor(medplum, 'OTHEREHR', 'WESTSIDE')).patientIdSystem).toBe(
    'https://example.org/fhir/sid/westside/mrn'
  );
});

test('a partner with a missing setting is a configuration error that names the setting', async () => {
  const organization = partnerOrganization('Demo Clinic', 'DEMOEHR', 'DEMOCLINIC', DEMO_SETTINGS);
  const settings = organization.extension!.find((e) => e.url === SETTINGS_EXTENSION_URL)!;
  settings.extension = settings.extension!.filter((e) => e.url !== 'policySystem' && e.url !== 'utcOffset');
  await medplum.createResource(organization);

  const lookup = settingsFor(medplum, 'DEMOEHR', 'DEMOCLINIC');
  await expect(lookup).rejects.toThrow(ConfigurationError);
  await expect(lookup).rejects.toThrow('missing: policySystem, utcOffset');
});

test('a malformed time zone offset is a configuration error', async () => {
  await medplum.createResource(
    partnerOrganization('Demo Clinic', 'DEMOEHR', 'DEMOCLINIC', { ...DEMO_SETTINGS, utcOffset: 'Central' })
  );

  await expect(settingsFor(medplum, 'DEMOEHR', 'DEMOCLINIC')).rejects.toThrow('invalid utcOffset');
});
