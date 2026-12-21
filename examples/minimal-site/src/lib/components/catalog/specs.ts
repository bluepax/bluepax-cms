import type { CatalogSpecValue } from '@bluepax/cms-client';

/** A spec value as text: the number with its unit, the text, or the option labels. */
export function specText(spec: CatalogSpecValue): string {
  const value =
    spec.number !== null
      ? String(spec.number)
      : (spec.text ?? spec.options.map((option) => option.label).join(', '));
  return spec.unit ? `${value} ${spec.unit}` : value;
}

/** The address of another page of a list, keeping the rest of the query (the filters). */
export function pageLink(pathname: string, search: string, page: number): string {
  const params = new URLSearchParams(search);
  if (page === 1) params.delete('page');
  else params.set('page', String(page));
  const query = params.toString();
  return `${pathname}${query ? `?${query}` : ''}`;
}
