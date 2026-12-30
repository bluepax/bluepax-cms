// The rules that tell which figures and standard numbers of an AI draft have nothing behind
// them (docs/spec/README.md chapter 14, "核实提示"; docs/adr/0077).
import { describe, expect, it } from 'vitest';
import {
  claimsOf,
  groundingIndex,
  isClaimKey,
  postClaims,
  richTextBlocks,
  ungroundedClaims,
} from './ai-grounding.ts';

const keys = (text: string) => claimsOf(text).map((claim) => claim.key);
const open = (text: string, ...grounding: string[]) =>
  ungroundedClaims(text, groundingIndex(grounding)).map((claim) => claim.text);

describe('figures', () => {
  it('reads numbers with their units, however they are written', () => {
    expect(keys('Rated at 50 l/min and 75 bar, 24 V, 1.5 A, 2.2 kW.')).toEqual([
      'n:50:l/min',
      'n:75:bar',
      'n:24:V',
      'n:1.5:A',
      'n:2.2:kW',
    ]);
    // Chinese names, full-width digits, thousands separators, trailing zeros.
    expect(keys('流量 50 升/分钟，压力 ７５ bar，长 5.0 毫米，重 3,000 千克')).toEqual([
      'n:50:l/min',
      'n:75:bar',
      'n:5:mm',
      'n:3000:kg',
    ]);
    expect(keys('1450 r/min, 1450 rpm, 1450 转/分钟')).toEqual(Array(3).fill('n:1450:rpm'));
    expect(keys('12 m³/h, 12 m3/h, 12 立方米/小时, 12 立方米每小时')).toEqual(
      Array(4).fill('n:12:m³/h'),
    );
    expect(keys('-20 °C to 60℃, 60 摄氏度')).toEqual(['n:20:°C', 'n:60:°C', 'n:60:°C']);
    expect(keys('100 m2, 100 m², 100 ㎡, 100 平方米')).toEqual(Array(4).fill('n:100:m²'));
    expect(keys('12 months, 12 个月, 30 days, 30 天, 20 Years')).toEqual([
      'n:12:month',
      'n:12:month',
      'n:30:day',
      'n:30:day',
      'n:20:year',
    ]);
    // A written-out unit ends where its word ends.
    expect(keys('20 minimum, 20 more, 50 in stock, 12 Axes')).toEqual([
      'n:20:',
      'n:20:',
      'n:50:',
      'n:12:',
    ]);
  });

  it('reads percentages, also in Chinese numerals', () => {
    expect(keys('30%, 30 %, ３０％, 30 percent, 百分之三十, 百分之 30')).toEqual(
      Array(6).fill('n:30:%'),
    );
    expect(keys('百分之九十九点五，百分之百，百分之一百零五，百分之十五')).toEqual([
      'n:99.5:%',
      'n:100:%',
      'n:105:%',
      'n:15:%',
    ]);
    expect(keys('up 2 percentage points, 提高 2 个百分点')).toEqual(['n:2:pp', 'n:2:pp']);
  });

  it('reads multipliers and money', () => {
    expect(keys('3 万吨, 30,000 t, 1.2 亿元, 5 million users, 5,000,000 users')).toEqual([
      'n:30000:t',
      'n:30000:t',
      'n:120000000:cny',
      'n:5000000:',
      'n:5000000:',
    ]);
    expect(keys('$1,200, USD 1200, USD1200, 1200 美元, ¥50, 50 元, €15')).toEqual([
      'n:1200:usd',
      'n:1200:usd',
      'n:1200:usd',
      'n:1200:usd',
      'n:50:cny',
      'n:50:cny',
      'n:15:eur',
    ]);
    // `千` is a multiplier unless it begins a unit.
    expect(keys('5 千, 5 千克, 5 千瓦')).toEqual(['n:5000:', 'n:5:kg', 'n:5:kW']);
  });

  it('reads approximations as the number they name', () => {
    expect(keys('500+ customers, 500 多家客户, 20 余年经验, 3000 多台')).toEqual([
      'n:500:',
      'n:500:',
      'n:20:year',
      'n:3000:',
    ]);
  });

  it('gives the first number of a range the unit of the second', () => {
    expect(keys('10–20 mm, 5 to 8 bar, 30~40%, 2 至 4 小时')).toEqual([
      'n:10:mm',
      'n:20:mm',
      'n:5:bar',
      'n:8:bar',
      'n:30:%',
      'n:40:%',
      'n:2:h',
      'n:4:h',
    ]);
  });

  it('leaves out what is plainly no claim', () => {
    for (const text of [
      // Years, dates, decades and times.
      'Founded in 1998, updated in 2024.',
      '2024 年 3 月 5 日发布，2019 年成立，20 世纪 90 年代',
      'On 2024-03-05, 05/03/2024 and March 5, 2024; 5 March 2024; the 1990s; Q3 2024; FY2025.',
      'Open 9:00 to 17:30, ratio 3:1.',
      // Ordinals and numbering.
      'Step 2, Figure 12, Table 3, Part 107, No. 15, #42, the 21st, Top 100, version 12',
      '第 3 步，第 12 章，步骤 2，如图 12，表 15',
      '1. First\n2. Second\n12) Twelfth\n3、第三',
      'See (1) and (12).',
      // Whole numbers up to ten without a unit.
      '3 parts, 5 个工厂, 10 reasons, 0 defects',
      // Designations.
      'The XR-200, the A1-50 and the A1 with M8 bolts, 5G, 3D, 4K, B2B, COVID-19, H2O',
      // Versions and addresses.
      'v1.2.3, 192.168.1.20',
    ]) {
      expect(keys(text), text).toEqual([]);
    }
    // But not what only looks like it.
    expect(keys('5 年质保, 11 parts, 2.5 times, 3 倍, 5x, 代表 20 家企业, 2,024 units')).toEqual([
      'n:5:year',
      'n:11:',
      'n:2.5:x',
      'n:3:x',
      'n:5:x',
      'n:20:',
      'n:2024:',
    ]);
  });

  it('says where each claim stands in the text as written', () => {
    const text = '压力 ７５ bar，约 $1,200。';
    expect(claimsOf(text).map((claim) => [claim.text, text.slice(claim.start, claim.end)])).toEqual(
      [
        ['７５ bar', '７５ bar'],
        ['$1,200', '$1,200'],
      ],
    );
  });
});

describe('standard numbers', () => {
  it('reads the common standards with their editions', () => {
    expect(
      keys(
        'ISO 9001, ISO 9001:2015, ISO/IEC 27001:2022, EN 60204-1:2018, GB/T 19001-2016, GBT 19001, ' +
          'GB 4706.1, ASTM A123, DIN EN ISO 12100, JIS B 7021, IEC 60335-2-40, UL 94, IEEE 802.11, ISO9001',
      ),
    ).toEqual([
      's:ISO 9001',
      's:ISO 9001:2015',
      's:ISO/IEC 27001:2022',
      's:EN 60204-1:2018',
      's:GB/T 19001:2016',
      's:GB/T 19001',
      's:GB 4706.1',
      's:ASTM A123',
      's:ISO 12100',
      's:JIS B7021',
      's:IEC 60335-2-40',
      's:UL 94',
      's:IEEE 802.11',
      's:ISO 9001',
    ]);
    expect(keys('IP67, IP 69K and IPX7 rated')).toEqual(['s:IP67', 's:IP69K', 's:IPX7']);
  });

  it('takes no word for a standard', () => {
    expect(keys('The API has 3 endpoints; BS and EN are bodies; an ISOLATED case; BEN 12')).toEqual(
      ['n:12:'],
    );
  });
});

describe('grounds', () => {
  const grounding = [
    '- Flow: 50 l/min\n- Weight: 3,000 kg\n- Ports: 12',
    'Certified to ISO 9001 and EN 60204-1:2018. Serves 500 customers, 30% abroad.',
  ];

  it('needs the same value with the same unit', () => {
    expect(open('50 l/min, 50 升/分钟, 3000 千克, 3 吨', ...grounding)).toEqual(['3 吨']);
    // The same number with another unit has no grounds; units are never converted.
    expect(open('50 bar, 3 t, 0.05 m³/min', ...grounding)).toEqual([
      '50 bar',
      '3 t',
      '0.05 m³/min',
    ]);
    expect(open('百分之三十, 30 %, 31%', ...grounding)).toEqual(['31%']);
  });

  it('compares the value alone when either side names no unit', () => {
    expect(open('500 多家客户, 12 mm ports, 50 units', ...grounding)).toEqual([]);
    expect(open('501 customers', ...grounding)).toEqual(['501']);
  });

  it('needs the standard, and its edition when the draft names one', () => {
    expect(open('ISO 9001, EN 60204-1, EN 60204-1:2018', ...grounding)).toEqual([]);
    expect(open('ISO 9001:2015, EN 60204-1:2006, ISO 14001, IP67', ...grounding)).toEqual([
      'ISO 9001:2015',
      'EN 60204-1:2006',
      'ISO 14001',
      'IP67',
    ]);
  });

  it('has grounds for nothing without a grounding', () => {
    expect(open('50 l/min to ISO 9001')).toEqual(['50 l/min', 'ISO 9001']);
    // Names of object members are no values.
    expect(open('constructor 11, toString 12')).toEqual(['11', '12']);
  });
});

describe('a post', () => {
  const body = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'At 75 bar' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'It runs at ' },
          { type: 'text', text: '75', marks: [{ type: 'bold' }] },
          { type: 'text', text: ' bar' },
          { type: 'hardBreak' },
          { type: 'text', text: 'and meets EN 12345.' },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '50 l/min' }] }],
          },
        ],
      },
      { type: 'catalogItem', attrs: { itemId: 'x' } },
    ],
  };

  it('reads the text of each paragraph and heading, across marks', () => {
    expect(richTextBlocks(body)).toEqual([
      'At 75 bar',
      'It runs at 75 bar\ufffcand meets EN 12345.',
      '50 l/min',
    ]);
    expect(richTextBlocks(null)).toEqual([]);
    expect(richTextBlocks('text')).toEqual([]);
  });

  it('lists each claim once, with where it stands and how often', () => {
    const claims = postClaims(
      {
        title: 'Pumps for 75 bar',
        excerpt: 'Up to 50 l/min.',
        keyTakeaways: ['Meets EN 12345', 'Since 2019'],
        description: '500 customers',
        body,
      },
      groundingIndex(['- Flow: 50 l/min']),
    );
    expect(claims).toEqual([
      {
        kind: 'number',
        key: 'n:75:bar',
        text: '75 bar',
        context: 'Pumps for 75 bar',
        fields: ['title', 'body'],
        count: 3,
      },
      {
        kind: 'standard',
        key: 's:EN 12345',
        text: 'EN 12345',
        context: 'Meets EN 12345',
        fields: ['keyTakeaways', 'body'],
        count: 2,
      },
      {
        kind: 'number',
        key: 'n:500:',
        text: '500',
        context: '500 customers',
        fields: ['description'],
        count: 1,
      },
    ]);
  });

  it('cuts the words around a claim', () => {
    const long = `${'a'.repeat(50)} 75 bar ${'b'.repeat(50)}`;
    const [claim] = postClaims(
      { title: long, excerpt: '', keyTakeaways: [], description: '', body: null },
      groundingIndex([]),
    );
    expect(claim?.context).toBe(`…${'a'.repeat(29)} 75 bar ${'b'.repeat(29)}…`);
  });
});

describe('keys', () => {
  it('knows the keys of claims from anything else', () => {
    for (const text of [
      '50 l/min, 30%, $1,200, 3 万吨, 12 m³/h, 60℃, 2.5 times, 501',
      'ISO 9001:2015, ISO/IEC 27001, GB/T 19001-2016, JIS B 7021, IP69K, MIL-STD-810G, AS/NZS 3000',
    ]) {
      for (const key of keys(text)) expect(isClaimKey(key), key).toBe(true);
    }
    for (const bad of [
      '',
      'n:',
      'n:abc:',
      'x:50:',
      's:',
      's:iso 9001',
      'n:50:a b',
      5,
      null,
      `n:5:${'m'.repeat(200)}`,
    ]) {
      expect(isClaimKey(bad), String(bad)).toBe(false);
    }
  });
});
