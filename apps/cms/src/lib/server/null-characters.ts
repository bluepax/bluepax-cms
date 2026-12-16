// U+0000 in requests to the admin (docs/adr/0042). PostgreSQL text and jsonb cannot hold it, so a
// value with one fails in whatever query uses it, as a server error. Nothing the CMS stores has
// it, so the request is refused before any route reads it: an address with one names nothing
// (404), in a parameter or a form it is a mistake of the caller (400). `nullCharacters` in
// hooks.server.ts applies this to every route of the admin, login and setup included; the token
// APIs check their own requests (delivery/http.ts).

const NUL = '\0';

/** The status an address is refused with because of U+0000, or null. */
export function nullCharacterStatus(url: URL): 404 | 400 | null {
  // `%` always starts an escape in a pathname: a literal "%00" is written `%2500`.
  if (url.pathname.includes('%00')) return 404;
  for (const [name, value] of url.searchParams) {
    if (name.includes(NUL) || value.includes(NUL)) return 400;
  }
  return null;
}

/** `JSON.parse` that refuses U+0000, which JSON can only write as an escape (`\u0000`). */
export function parseJson(text: string): unknown {
  return JSON.parse(text, (key, value: unknown) => {
    if (key.includes(NUL) || (typeof value === 'string' && value.includes(NUL))) {
      throw new SyntaxError('U+0000 in JSON');
    }
    return value;
  });
}

/**
 * Makes a request's body readers refuse U+0000. `formData()` calls `refuse` (which throws) when a
 * field has it; `json()` rejects as for a body that is not JSON. The body is only read when the
 * route reads it, so uploads are not read twice. Names of uploaded files are left to the media
 * library, which removes control characters from them.
 */
export function guardBody(request: Request, refuse: () => never): void {
  const formData = request.formData.bind(request);
  const text = request.text.bind(request);
  Object.defineProperties(request, {
    formData: {
      value: async () => {
        const form = await formData();
        for (const [name, value] of form) {
          if (name.includes(NUL) || (typeof value === 'string' && value.includes(NUL))) refuse();
        }
        return form;
      },
    },
    json: { value: async () => parseJson(await text()) },
  });
}
