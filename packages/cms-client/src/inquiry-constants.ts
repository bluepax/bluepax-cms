// Names of the Inquiry API (docs/spec/README.md chapters 11 and 15; docs/adr/0044), without Zod, so
// the runtime entry and the contract share them.

/** Path prefix of the Inquiry API on the CMS. */
export const INQUIRY_API_PREFIX = '/api/inquiry/v1';
/** The visitor's address and browser, trusted by the CMS only with a valid form key. */
export const CLIENT_IP_HEADER = 'X-BluePax-Client-IP';
export const CLIENT_UA_HEADER = 'X-BluePax-Client-UA';
/** Largest body of a submission, in bytes. */
export const MAX_INQUIRY_BODY_BYTES = 256 * 1024;

/** First-touch campaign parameters, as `utm_<name>` in an address. */
export const UTM_PARAMETERS = ['source', 'medium', 'campaign', 'term', 'content'] as const;
/** Ad click IDs; the latest ones count. */
export const CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'ttclid', 'msclkid'] as const;
