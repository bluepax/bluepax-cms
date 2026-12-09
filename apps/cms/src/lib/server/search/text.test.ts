import type { Block, RichTextDoc } from '@bluepax/cms-blocks';
import { describe, expect, it } from 'vitest';
import { pageBodyText, postBodyText, richTextPlain } from './text.ts';

const doc = (...content: unknown[]) => ({ type: 'doc', content }) as RichTextDoc;
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const text = (value: string, marks?: unknown[]) => ({ type: 'text', text: value, marks });

describe('plain text', () => {
  it('joins inline text and puts blocks on their own lines', () => {
    const body = doc(
      { type: 'heading', attrs: { level: 2 }, content: [text('Title')] },
      paragraph(text('Bold', [{ type: 'bold' }]), text(' and '), text('link')),
      paragraph(text('line'), { type: 'hardBreak' }, text('  break  ')),
      {
        type: 'bulletList',
        content: [
          { type: 'listItem', content: [paragraph(text('one'))] },
          { type: 'listItem', content: [paragraph(text('two'))] },
        ],
      },
      { type: 'image', attrs: { mediaId: '00000000-0000-4000-8000-000000000000' } },
      paragraph(),
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [paragraph(text('a'))] },
              { type: 'tableCell', content: [paragraph(text('b'))] },
            ],
          },
        ],
      },
    );
    expect(richTextPlain(body)).toBe('Title\nBold and link\nline\nbreak\none\ntwo\na\nb');
    expect(postBodyText(body)).toBe(richTextPlain(body));
    expect(postBodyText({ type: 'doc' })).toBe('');
  });

  it('takes the text a reader sees from page blocks', () => {
    const blocks = [
      {
        id: '1',
        type: 'hero',
        data: { title: '搜索', subtitle: '站内', buttons: [{ label: 'Go', url: '/x' }] },
      },
      {
        id: '2',
        type: 'cards',
        data: { title: 'Cards', cards: [{ title: 'A', description: 'first', url: '' }] },
      },
      {
        id: '3',
        type: 'stats',
        data: { items: [{ value: '99', unit: '%', label: 'uptime' }] },
      },
      { id: '4', type: 'latest-posts', data: { limit: 3, categoryId: null } },
      {
        id: '5',
        type: 'rich-text',
        data: { title: '', body: doc(paragraph(text('Body'))) },
      },
      { id: '6', type: 'logos', data: { title: 'Partners', logos: [{ name: 'Acme' }] } },
    ] as unknown as Block[];
    expect(pageBodyText(blocks)).toBe(
      '搜索\n站内\nCards\nA\nfirst\n99 % uptime\nBody\nPartners\nAcme',
    );
    expect(pageBodyText([])).toBe('');
  });
});
