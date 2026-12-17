# Design note: partner ADT ingest on Medplum

One partner sends us ADT messages today; five more are due over two quarters.

## 1. Architecture: a Bot behind a queue, from the first partner

```
partner --HTTPS, or Medplum Agent for MLLP--> receiver --> FIFO queue keyed by patient --> worker --> Bot
                                              stores raw message, replies "received"       DLQ + alert
```

A Bot called directly is not retried on failure and the message is not kept, so recovery
depends on each partner's interface engine. Some never resend. Others resend forever, and one
failing message stalls an ordered feed.

I considered staying inside Medplum: a Subscription that runs the mapping Bot whenever a raw
message is stored, with retries. As far as I can tell from
[the docs](https://www.medplum.com/docs/subscriptions/subscription-extensions) it gives no per-patient
ordering and no dead-letter store, so I chose a queue:

- **Retries and dead-lettering** live in the queue; the Bot's writes are repeatable, so
  redelivery is safe. The worker counts an `AE` reply, or a run that throws, as a failure.
  After N failures a message goes to a DLQ and the feed continues.
- **Alerting:** we alert when a message is dead-lettered, and when more than 5% of one
  partner's messages in an hour are rejected. Rejections complete normally, so they never
  reach the DLQ; the 5% is a starting point, tuned per partner.
- **Ordering:** one message per patient at a time, so writes never overlap.

The Bot does not change. The costs: a second system that holds PHI, and rejections can no
longer go back in the ACK, so they go to a per-partner report agreed at onboarding.

## 2. Mapping strategy: one mapping, settings as data, small overrides as code

- **Differences in values** (identifier systems, time zone, code tables) are settings on the
  partner's `Organization` resource, validated on every read. Onboarding is a data change
  with a version history, not a release.
- **Differences in structure** (a field used differently, a Z-segment) are per-product
  overrides in code. An override replaces one field's rule, never a whole resource's mapping.
- **Every partner's synthetic sample messages run as tests in CI**, so a change for one
  partner cannot break another unnoticed.

```ts
// Settings (built, src/partner.ts): values read from the partner's Organization.
const settings: PartnerSettings = {
  patientIdSystem: 'https://example.org/fhir/sid/democlinic/mrn',
  utcOffset: '-06:00',
  // ...and three more identifier systems
  ehrProduct: 'OTHEREHR', // proposed, optional: names the product whose overrides apply
};

// Overrides (proposed, not built): one shared rule per field; an EHR product replaces single rules.
const shared: FieldRules = { gender: toGender /* and one rule for every other mapped field */ };
const overrides: Record<string, Partial<FieldRules>> = {
  OTHEREHR: { gender: (pid8) => (pid8 === 'FEMALE' ? 'female' : toGender(pid8)) },
};

// Per message: settings go in as values. If the partner names a product, that product's
// rules are spread over the shared ones; if it names none, the shared rules apply unchanged.
const rules = { ...shared, ...(settings.ehrProduct ? overrides[settings.ehrProduct] : {}) };
const mapped = mapAdt(adt, settings, rules);
```

Five clinics on one EHR product would mostly need settings. If the partners run different
products, the messages differ in structure as well, so I would ask which products early, and:

1. Get each product's interface spec and sample messages before building, and compare them
   field by field with the shared mapping.
2. Turn each difference in values into a setting, and each difference in structure into an
   override for that product, shared by every partner on it. A partner opts in by naming its
   product in an optional setting; one that names none gets the shared mapping.
3. Add the product's message samples to CI so that a later change to the shared mapping, or
   to another product's override, cannot break it unnoticed.

A partner that cannot send HL7 v2 at all is a separate intake path feeding the same write stage.

## 3. Security

- **Authentication:** one `ClientApplication` per partner, with OAuth 2.0 client credentials,
  so each can be rotated or revoked alone.
- **Scope:** the Bot runs under its own `AccessPolicy`: search, create and update on Patient,
  Encounter and Coverage, and read on Organization. Partners can submit messages and nothing
  else, so a leaked secret gives no direct access to records.
- **Separation:** the receiver checks that the sender named in the message matches the client
  that authenticated. Resources are tagged with the partner's Organization. To confirm with
  Medplum: whether a policy can limit a client to executing one Bot.

If a partner needed a SMART on FHIR app launch, the access setup around the data would change:

- The partner's `ClientApplication` gains launch and redirect URIs, and its users sign in
  through the authorization code flow, not client credentials.
- Each token is limited by SMART scopes such as `patient/*.rs`, under a read-only
  `AccessPolicy`.
- Tagging each resource with its partner becomes required: it is what stops one partner's
  app from reading another partner's patients.

## 4. Delivery plan

Code takes days; partner time and data take weeks. So onboarding-related requests go out to partners first.

Five milestones, in order. Each has a check that says it is done.

| # | Milestone | When | Me | Second engineer | Done when |
| --- | --- | --- | --- | --- | --- |
| 1 | Onboarding requests sent to partners 1 and 2 | Day 1 | Send partners 1 and 2 the request list (EHR product, interface spec, sample messages, identifier schemes, connection details, a contact) | | Both partners have confirmed a contact and a date for samples |
| 2 | Ingest pipeline built and proven with a simulated sender | Weeks 1-3 | Receiver, queue, dead-letter queue and alerts | Sender simulator (no retries, endless retries, duplicates, out of order). Onboarding scripts and tests | The simulator's four behaviours pass end to end against a real Medplum project |
| 3 | Partner 1 sending live ADT messages | About week 8 | Lead | Review, and learn the path | (a) The partner's real past messages pass parse and map, saving nothing, with no unexplained failure. (b) Their test system sends to ours end to end. (c) The production feed is on, and a week passes with no unexplained failure |
| 4 | Partner 2 sending live ADT messages, onboarded by the second engineer | About week 10 | Review | Lead, end to end, using the onboarding scripts from milestone 2 | The same three checks as milestone 3, with no step that needed me |
| 5 | Partners 3 to 6 sending live ADT messages | Weeks 6-23 | Lead partners 3 and 5 | Lead partners 4 and 6 | Each passes the same three checks. Starts are three weeks apart; weeks 24-26 are slack |

Milestone 2 comes before any go-live. Milestones 3 and 4 overlap on purpose, and milestone 5
starts before they finish, because the waiting is on partners and not on us.

The onboarding scripts are commands that create a partner's `Organization` from a reviewed
settings file, validate it with the Bot's own check, and replay the partner's sample messages
through parse and map. They make onboarding repeatable by either engineer.

**Top risks, and how each surfaces early**

1. **Partner responsiveness.** Request list at kickoff, open items tracked weekly, onboardings
   overlapped so a slow partner delays only itself.
2. **Real messages differ from the samples.** Before go-live we run a set of the partner's
   real past messages through parse and map only, where PHI is permitted, and count failures.
3. **Partner retry behavior is unknown.** Asked at kickoff, then tested with a failing message.

## 5. Decision record: no processed message list; a retry writes only the records that weren't written on the first pass

- **Question.** When a message arrives more than once, how do we avoid duplicate records and
  still complete a first attempt that failed partway?
- **Context.** Some senders resend when they see no ACK, or an `AE`, and the queue in section 1
  redelivers after a failure. A run can fail between writes, and per
  [the docs](https://www.medplum.com/docs/fhir-datastore/fhir-batch-requests#batches-vs-transactions)
  hosted Medplum applies transaction bundles without rollback (so even inside a transaction,
  a failure could leave the Patient saved without its Encounter. That message is then
  neither processed nor unprocessed: when it arrives again, it has to add the Encounter
  without creating a second Patient).
- **Options.** (a) Record processed message IDs and ignore repeats. (b) Write each resource by
  conditional update on a stable identifier, and skip a message it has already seen. (c) Both.
- **Decision.** (b) alone.
- **Why.** After a half-finished run, a retry completes the work; a message list cannot answer
  "was it processed?" with yes or no. Nothing extra to store.
- **Consequences.**
  - PV1-19 and the policy number become required (they are the identifiers the Encounter and
    Coverage are matched on, so a message without one is rejected; HL7 leaves both optional).
  - Identity is only as good as the partner's identifiers.
  - Messages have to be ordered, so that an older one never overwrites a newer one. The Bot
    orders them by MSH-7 (the date and time the sender created the message), which trusts
    the sender's clock.
  - We give up what a list does well: catching every replay by ID (two messages with the same
    MSH-7 can still overwrite each other), and answering "did you get message X?". Once the
    queue exists, a status on each stored message would add both.

## 6. Disagreement: store raw and map later, or map on ingest

My teammate is right to keep the raw message: it lets us replay after a mapping bug without
asking partners to resend. The receiver does that.

The open question is when to map, so I would first ask what "later" means. If it is a second
step seconds afterwards, we barely disagree. If it is "when someone needs the data", I would
hold my position: unmapped data cannot be queried, problems surface after the partner could
have fixed them, and the backlog still needs the same duplicate and ordering logic.

My proposal: store on arrival, map immediately, and link each resource to its source message
with Provenance. I would change my mind if a partner's format changed often.
