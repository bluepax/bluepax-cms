// Turns the catalog item editor's form into the service input. Validation happens in the
// service; this only reads fields, so it stays free of SvelteKit.
import { parseJson } from '../../null-characters.ts';
import { seoInput } from '../pages/forms.ts';
import { lines, text } from '../site/forms.ts';
import { CatalogError } from './errors.ts';
import type { ItemInput } from './items.ts';

function json(form: FormData, name: string): unknown {
  const value = text(form, name);
  if (!value) return undefined;
  try {
    return parseJson(value);
  } catch {
    throw new CatalogError('invalid', { fields: [name] });
  }
}

/**
 * The item editor: the language's fields, the SEO panel, the description as JSON, and — only
 * when present in the form, which sends them once the editor changed them — the shared fields
 * as JSON.
 */
export function itemInput(form: FormData): ItemInput {
  return {
    name: text(form, 'name'),
    slug: text(form, 'slug'),
    description: json(form, 'description'),
    applications: lines(form, 'applications'),
    seo: seoInput(form),
    ...(form.has('shared') && { shared: json(form, 'shared') }),
  };
}
