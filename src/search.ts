/**
 * Build the search that finds a resource by one identifier.
 *
 * Both parts come from outside (a message field, or partner settings), so they
 * are escaped: in a FHIR token search `,` means "or", `|` separates system
 * from value, and `&` would start another parameter. Unescaped, a patient ID
 * containing a comma could match, and overwrite, a different patient.
 *
 * @param system - The identifier's system URI.
 * @param value - The identifier's value.
 * @returns A query string, `identifier=<system>|<value>`, safe to send.
 */
export function identifierQuery(system: string | undefined, value: string | undefined): string {
  const escape = (part: string | undefined) => String(part).replace(/[\\,$|]/g, (c) => `\\${c}`);
  return `identifier=${encodeURIComponent(`${escape(system)}|${escape(value)}`)}`;
}
