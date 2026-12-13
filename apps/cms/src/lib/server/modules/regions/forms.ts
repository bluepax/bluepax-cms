// Turns the forms of the regions pages into service inputs. Validation happens in the
// services; these helpers only read fields.
import { all, integer, localizedText, text } from '../site/forms.ts';
import type { OfficeInput, RegionInput, RelationTypeInput } from './regions.ts';

export function regionInput(form: FormData, languages: readonly string[]): RegionInput {
  return { name: localizedText(form, 'name', languages), sortOrder: integer(form, 'sortOrder') };
}

/** Tags are typed one per line, in a field per content language. */
function tagLines(form: FormData, languages: readonly string[]): Record<string, string[]> {
  return Object.fromEntries(
    languages.map((code) => [
      code,
      text(form, `tags.${code}`)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ]),
  );
}

export function officeInput(form: FormData, languages: readonly string[]): OfficeInput {
  return {
    regionId: text(form, 'regionId'),
    name: localizedText(form, 'name', languages),
    company: localizedText(form, 'company', languages),
    country: text(form, 'country'),
    city: localizedText(form, 'city', languages),
    relationType: text(form, 'relationType'),
    tags: tagLines(form, languages),
    coverage: localizedText(form, 'coverage', languages),
    address: localizedText(form, 'address', languages),
    phone: text(form, 'phone'),
    email: text(form, 'email'),
    logo: text(form, 'logo') || null,
    // The service refuses anything but its three link types.
    linkType: text(form, 'linkType') as OfficeInput['linkType'],
    linkUrl: text(form, 'linkUrl'),
    sortOrder: integer(form, 'sortOrder'),
  };
}

/** One relation type per row of the form: a `key` field and a `label.<language>` field each. */
export function relationTypesInput(
  form: FormData,
  languages: readonly string[],
): RelationTypeInput[] {
  const labels = languages.map((code) => [code, all(form, `label.${code}`)] as const);
  return all(form, 'key').map((key, index) => ({
    key,
    label: Object.fromEntries(
      labels.flatMap(([code, values]) => (values[index] ? [[code, values[index]]] : [])),
    ),
  }));
}
