/** An HL7 CX identifier such as `FSH-DEMO-PAT-0001^^^FSHDEMO^MR`. */
export interface HlId {
  /** CX.1 */
  value: string;
  /** CX.4, the assigning authority. */
  authority?: string;
  /** CX.5, the identifier type code, e.g. MR or VN. */
  type?: string;
}

/** A validated ADT^A01 or ADT^A08, reduced to the fields the mapping uses. Values are raw HL7. */
export interface AdtMessage {
  /** From MSH. Used for traceability and ordering. */
  source: {
    /** MSH-10 */
    messageId: string;
    /** MSH-3 */
    sendingApp: string;
    /** MSH-4 */
    sendingFacility: string;
    /** MSH-7, as sent: no time zone. */
    timestamp: string;
    /** MSH-9.2 */
    event: 'A01' | 'A08';
  };

  /** From PID. */
  patient: {
    /** PID-3. Required: it is the Patient's key. */
    id: HlId;
    family?: string;
    given: string[];
    birthDate?: string;
    sex?: string;
    address?: {
      line?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      country?: string;
      use?: string;
    };
    phone?: {
      countryCode?: string;
      areaCode?: string;
      local?: string;
    };
  };

  /** From PV1. */
  visit: {
    /** PV1-19. Required: it is the Encounter's key. */
    id: HlId;
    patientClass?: string;
    location?: {
      pointOfCare?: string;
      room?: string;
      bed?: string;
      facility?: string;
    };
    attending?: {
      id?: string;
      family?: string;
      given?: string;
    };
    admitTime?: string;
  };

  /** From IN1. Undefined when the message has no IN1. */
  insurance?: {
    planId?: string;
    payerId?: string;
    payerName?: string;
    /** IN1-36. Required when IN1 is present: it is the Coverage's key. */
    policyNumber: string;
  };
}
