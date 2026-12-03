/**
 * @description The collection setting that turns off Payload's authorship fields on billing's own
 * collections, whose rows are system records rather than edited documents. Payload 4 reads it;
 * Payload 3 has no authorship and ignores it. It is spread rather than written inline so the same
 * collection configs type-check against both majors.
 */

/** @description Spread into a collection config to leave out authorship fields on Payload 4. */
export const withoutAuthorship: object = { authorship: false }
