# ADT ingest Bot

A Medplum Bot that takes one HL7 v2 message (ER7) and writes FHIR R4 Patient, Encounter and
Coverage. It handles `ADT^A01` and `ADT^A08` and rejects everything else. The plan for six
partners is in [DESIGN.md](DESIGN.md).

## Setup

```bash
npm install
npm test            # 70 tests against MockClient
npm run typecheck
```

Node 22.18 or later (`@medplum/core` and `@medplum/mock` 5.2 declare `^22.18.0 || >=24.2.0`).
The messages in `fixtures/` are synthetic; no real patient data is used anywhere in this
repository.

`src/test-setup.ts` indexes the R4 StructureDefinitions and SearchParameters before the tests
run. Without that, MockClient's `identifier` search matches nothing and every conditional
update creates a new resource.

## How it works

`handler` in `src/bot.ts` runs parse, partner lookup, map, write. Parse and map are pure; the
partner lookup is one read. Every rejection therefore happens before the first write.

| Step | File | Notes |
| --- | --- | --- |
| Parse | `src/parse.ts` | `Hl7Message.parse` after normalizing line breaks to `\r`. Checks MSH-9, then required fields. |
| Partner lookup | `src/partner.ts` | Finds the sender's `Organization` by an identifier built from MSH-3 and MSH-4. Identifier systems and UTC offset are read from an extension and validated. |
| Map | `src/map.ts` | Follows the HL7 v2-to-FHIR implementation guide, except as listed under Assumptions. |
| Write | `src/write.ts` | The three lookups, then the Patient, then the Encounter and Coverage together. Each by conditional update on its own identifier. |

### Mapping

| HL7 v2 | FHIR R4 |
| --- | --- |
| PID-3 (the `MR` repetition if typed) | `Patient.identifier`, system from partner settings |
| PID-5, PID-7, PID-8 | `Patient.name`, `birthDate`, `gender` (A and N map to `other`) |
| PID-11, PID-13 | `Patient.address`, `Patient.telecom` |
| PV1-19 | `Encounter.identifier`, type `VN` |
| PV1-2 | `Encounter.class`: I, O, E to `IMP`, `AMB`, `EMER` (v3-ActCode) |
| PV1-3 | `Encounter.location[0].location.display` |
| PV1-7 | `Encounter.participant`, type `ATND`, logical reference by identifier |
| PV1-44 | `Encounter.period.start` |
| IN1-36 | `Coverage.identifier` |
| IN1-2, IN1-3, IN1-4 | `Coverage.class` (`plan`), `Coverage.payor` (identifier and display) |

`Encounter.status` is `in-progress`; `Coverage.status` is `active`. `Encounter.subject` and
`Coverage.beneficiary` reference the Patient by id.

**Traceability.** `meta.source` is `urn:hl7v2:<MSH-3>:<MSH-4>:<MSH-10>`. An extension on each
resource holds MSH-10, MSH-3, MSH-4 and MSH-7; the write rule reads it back.

### The write rule

Per resource, keyed on `identifier=<system>|<value>` (both parts escaped, `src/search.ts`):

1. `searchOne` for the stored resource.
2. Same MSH-10 as the stored resource: skip (`duplicate`). No new version is written.
3. Stored MSH-7 is later than the incoming one: skip (`stale`).
4. Otherwise `upsertResource` (conditional update).

What follows from it:

- **Replay** writes nothing.
- **A08** updates the Patient and Encounter the A01 created, since it resolves to the same
  identifiers. The update replaces the resource.
- **A08 before A01.** The A08 creates the Patient and Encounter. The late A01 is `stale` for
  those and is acknowledged; it still creates the Coverage if the A08 had no IN1.
- **Partial writes.** A message that fails validation writes nothing. A failure between two
  writes can leave a Patient without its Encounter: I did not use a transaction bundle,
  because hosted Medplum is
  [documented](https://www.medplum.com/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions)
  as applying them without rollback. Resending the message completes the write, and there is
  a test for that.
- **More than one match.** If an identifier ever matched two resources, the conditional
  update is refused (`multiple-matches`) and the run fails. It is not resolved by picking one.
  The lookup itself returns one of the two, so a message that is a `duplicate` or `stale`
  against that one is skipped without reaching the update.

### Replies

| Case | Reply |
| --- | --- |
| Processed, including `duplicate` and `stale` | ACK, MSA-1 `AA` |
| Unsupported type or event, missing PID-3, PV1-19 or IN1-36, patient class not I/O/E, unknown sender | ACK, MSA-1 `AR`, with an `ERR` segment (table 0357 code in ERR-3) |
| Input that does not start with `MSH` | Throws `MessageError`; there is no header to reply to |
| Server error, or incomplete partner settings | Throws, so the run fails and the sender can resend |

### Logging

One JSON line per message: event (`adt.processed`, `adt.rejected`, `adt.failed`), MSH-10, an
outcome from a fixed list, and the ids of the resources touched. No field from PID, PV1 or IN1,
and no server error text, since an OperationOutcome can quote a resource.

## Assumptions

- PV1-19 and IN1-36 are required. They are the keys that make the Encounter and Coverage
  writes repeatable.
- A partner is MSH-3 plus MSH-4 and must have an `Organization` holding its settings. This is
  a configuration check, not authentication; see DESIGN.md.
- HL7 timestamps have no zone. They are read at a fixed UTC offset per partner, which ignores
  daylight saving.
- MSH-7 orders messages. Equal timestamps are treated as in order.
- A01 and A08 carry the full patient and visit, so replace is correct for the mapped fields.
- Deviations from the v2-to-FHIR guide:
  - `Coverage.identifier` comes from IN1-36 (policy number), not IN1-2 (plan id), which many
    members share. The guide's
    [IN1 to Coverage map](https://build.fhir.org/ig/HL7/v2-to-fhir/ConceptMap-segment-in1-to-coverage.html)
    maps IN1-2 to the identifier and leaves IN1-36 unmapped.
  - Location and attending clinician are a display and a logical reference, not Location and
    Practitioner resources.
  - Identifier systems come from partner settings, not CX.4, which in the samples is a bare
    name and not a URI.
- MockClient does not validate resources against profiles.

## What I would do next

1. The queue in DESIGN.md. Until then the lookup and the write are two requests, so two
   messages for one record processed concurrently could write the older one last. One
   message per patient at a time removes that; `If-Match` on the update is the in-Bot
   alternative.
2. Store the raw message on arrival and link resources to it with Provenance.
3. Check MSH-3 and MSH-4 against the authenticated client.
4. Merge on update, so fields written by other systems survive.
5. Location, Practitioner and payer Organization resources.
6. A03, A04, A11 and A40. Return 201 (unsupported event code) for an unhandled ADT event,
   which returns 200 today.
7. IANA time zones in place of fixed offsets.
8. Run against a real Medplum project, for validation and for concurrent first writes.
