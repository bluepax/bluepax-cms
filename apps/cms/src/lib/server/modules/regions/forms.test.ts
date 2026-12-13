import { describe, expect, it } from 'vitest';
import { officeInput, regionInput, relationTypesInput } from './forms.ts';

function form(fields: [string, string][]): FormData {
  const data = new FormData();
  for (const [name, value] of fields) data.append(name, value);
  return data;
}

describe('regions forms', () => {
  it('reads a region', () => {
    expect(
      regionInput(
        form([
          ['name.en', ' Europe '],
          ['name.zh-CN', ''],
          ['name.fr', 'ignored'],
          ['sortOrder', '3'],
        ]),
        ['en', 'zh-CN'],
      ),
    ).toEqual({ name: { en: 'Europe', 'zh-CN': '' }, sortOrder: 3 });
  });

  it('reads an office: tags one per line, an empty logo as none', () => {
    const input = officeInput(
      form([
        ['regionId', 'r1'],
        ['name.en', 'Berlin office'],
        ['tags.en', ' Sales \r\n\r\nService\n'],
        ['country', 'de'],
        ['logo', ''],
        ['linkType', 'contact'],
      ]),
      ['en', 'zh-CN'],
    );
    expect(input).toMatchObject({
      regionId: 'r1',
      name: { en: 'Berlin office', 'zh-CN': '' },
      tags: { en: ['Sales', 'Service'], 'zh-CN': [] },
      country: 'de',
      logo: null,
      linkType: 'contact',
      linkUrl: '',
      sortOrder: 0,
    });
  });

  it('reads the relation types row by row', () => {
    expect(
      relationTypesInput(
        form([
          ['key', 'branch'],
          ['label.en', 'Branch'],
          ['label.zh-CN', '分公司'],
          ['key', 'distributor'],
          ['label.en', 'Distributor'],
          ['label.zh-CN', ''],
        ]),
        ['en', 'zh-CN'],
      ),
    ).toEqual([
      { key: 'branch', label: { en: 'Branch', 'zh-CN': '分公司' } },
      { key: 'distributor', label: { en: 'Distributor' } },
    ]);
  });
});
