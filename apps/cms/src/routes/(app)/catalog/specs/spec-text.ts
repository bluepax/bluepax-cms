// Texts of the spec pages (docs/adr/0037).
import { m } from '#lib/paraglide/messages.js';

export function specTypeName(type: 'number' | 'text' | 'enum'): string {
  if (type === 'number') return m.catalog_specs_type_number();
  return type === 'text' ? m.catalog_specs_type_text() : m.catalog_specs_type_enum();
}
