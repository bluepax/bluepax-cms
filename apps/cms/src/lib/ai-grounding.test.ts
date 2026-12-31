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

// The findings of the review before 1.3 was merged (docs/adr/0081).
const openKeys = (text: string, ...grounding: string[]) =>
  ungroundedClaims(text, groundingIndex(grounding)).map((claim) => claim.key);

describe('dimensions', () => {
  it('reads each number of a dimension string with the unit behind the last', () => {
    for (const text of [
      '10×20×30 mm',
      '10x20x30 mm',
      '10X20X30 mm',
      '10*20*30 mm',
      '10 × 20 × 30 mm',
      '10 x 20 x 30 mm',
      '10 * 20 * 30 mm',
      '尺寸 10×20×30 毫米',
    ]) {
      expect(keys(text), text).toEqual(['n:10:mm', 'n:20:mm', 'n:30:mm']);
    }
    expect(keys('1920x1080 px, 2000×1000 mm')).toEqual([
      'n:1920:px',
      'n:1080:px',
      'n:2000:mm',
      'n:1000:mm',
    ]);
    expect(keys('20 mm x 30 mm')).toEqual(['n:20:mm', 'n:30:mm']);
  });

  it('reads the sign as times only when no number follows it', () => {
    expect(keys('5x faster, 12× the output, 2.5 X, 3 倍')).toEqual([
      'n:5:x',
      'n:12:x',
      'n:2.5:x',
      'n:3:x',
    ]);
    // A designation stays one: the thread of a bolt.
    expect(keys('M8x25 bolts, the XR200x')).toEqual([]);
  });

  it('checks every number of a dimension string', () => {
    const cases: [string, string, string[]][] = [
      ['10×25×35 mm', '10×20×30 mm', ['n:25:mm', 'n:35:mm']],
      ['10×20×30 mm', '10 x 20 x 30 毫米', []],
      ['尺寸 10×99×99 mm', '提高 10 倍', ['n:10:mm', 'n:99:mm', 'n:99:mm']],
      ['提高 10 倍', '尺寸 10×20×30 mm', ['n:10:x']],
      ['1920×1200 px', '1920x1080 px', ['n:1200:px']],
    ];
    for (const [text, grounding, expected] of cases) {
      expect(openKeys(text, grounding), text).toEqual(expected);
    }
  });
});

describe('decimal commas and thousands separators', () => {
  it('reads a number the way its separators allow', () => {
    const cases: [string, string[]][] = [
      ['1,200 kg', ['n:1200:kg']],
      ['1,200,000 kg', ['n:1200000:kg']],
      ['1.200.000 kg', ['n:1200000:kg']],
      ['1 200 000 kg', ['n:1200000:kg']],
      ['1,200.5 kg', ['n:1200.5:kg']],
      ['1.200,5 kg', ['n:1200.5:kg']],
      ['1 200,5 kg', ['n:1200.5:kg']],
      ["1'200.5 kg", ['n:1200.5:kg']],
      ['12,5 kg', ['n:12.5:kg']],
      ['0,125 mm', ['n:0.125:mm']],
      ['0.125 mm', ['n:0.125:mm']],
      ['1234,567 kg', ['n:1234.567:kg']],
      ['1 200 kg', ['n:1200:kg']],
      ['50 100 kg', ['n:50100:kg']],
      ['1\u00a0200 kg', ['n:1200:kg']],
      ['1\u202f200 kg', ['n:1200:kg']],
      ['1\u2009200 kg', ['n:1200:kg']],
      ["1'200 kg", ['n:1200:kg']],
      ['1’200 kg', ['n:1200:kg']],
      // A list is no number.
      ['11,22,33 mm', ['n:11:', 'n:22:', 'n:33:mm']],
      ['12345 678 kg', ['n:12345:', 'n:678:kg']],
      ['0 200 kg', ['n:200:kg']],
      ['1.2.300 kg', []],
    ];
    for (const [text, expected] of cases) expect(keys(text), text).toEqual(expected);
  });

  it('shows the number as the author wrote it', () => {
    for (const text of ['1.200,5 kg', '1 200 kg', '1\u202f200,5 kg', "1'200 kg", '12,5 kg']) {
      const [claim] = claimsOf(text);
      expect(claim?.text, text).toBe(text);
      expect(text.slice(claim!.start, claim!.end)).toBe(text);
    }
  });

  it('has grounds when any reading of the number has', () => {
    const cases: [string, string, string[], string[]][] = [
      ['en', '1,200 kg at 1.5 m', ['1200 kg', '1.5 m'], []],
      ['zh', '重 1,200 千克，长 1.5 米', ['1200 kg, 1.5 m'], []],
      ['de', 'Länge 1,5 m', ['1.5 m'], []],
      ['de', 'Gewicht 1.200 kg', ['1,200 kg'], []],
      ['de', 'Gewicht 1.200,5 kg', ['1,200.5 kg'], []],
      ['de-CH', "Gewicht 1'200 kg", ['1,200 kg'], []],
      ['fr', 'Poids 1 200 kg', ['1,200 kg'], []],
      ['fr', 'Poids 1\u202f200 kg, longueur 1,5 m', ['1,200 kg', '1.5 m'], []],
      ['fr', 'Poids 1\u00a0200,5 kg', ['1,200.5 kg'], []],
      ['es', 'Peso 1.200 kg, 0,5 mm', ['1,200 kg and 0.5 mm'], []],
      ['ru', 'Масса 1\u00a0200 кг, длина 1,5 м', ['1,200 kg', '1.5 m'], []],
      ['ru', 'Масса 1 200 kg', ['1200 kg'], []],
      // The other way round: the grounding is written the continental way.
      ['en', '1,200 kg at 1.5 m', ['1.200 kg', '1,5 m'], []],
      ['en', '1,200 kg', ['1 200 kg'], []],
      // And what has no grounds in any reading.
      ['de', '12,5 kg', ['12 kg', '5 kg'], ['n:12.5:kg']],
      ['de', '1,5 m', ['5 m'], ['n:1.5:m']],
      ['de', '1.200 kg', ['200 kg', '1 kg'], ['n:1.2:kg']],
      ['fr', '1 200 kg', ['200 kg', '1 kg'], ['n:1200:kg']],
      ['fr', '1 300 kg', ['1,200 kg'], ['n:1300:kg']],
      ['es', '1.300,5 kg', ['1,200.5 kg'], ['n:1300.5:kg']],
      ['ru', '2,5 м', ['1.5 m'], ['n:2.5:']],
      ['en', '1,200 kg', ['1.2 t'], ['n:1200:kg']],
    ];
    for (const [locale, text, grounding, expected] of cases) {
      expect(openKeys(text, ...grounding), `${locale}: ${text}`).toEqual(expected);
    }
  });

  it('keeps the numbers of a list written with spaces as grounds', () => {
    expect(openKeys('100 mm, 300 mm, 250 mm', 'Sizes: 100 200 300 mm')).toEqual(['n:250:mm']);
  });
});

describe('standards with more than one prefix', () => {
  it('takes the last body of a list of bodies', () => {
    expect(
      keys('DIN EN 1234, BS EN 1234:2010, DIN EN ISO 12100, BS EN ISO 9001:2015, EN 1234'),
    ).toEqual(['s:EN 1234', 's:EN 1234:2010', 's:ISO 12100', 's:ISO 9001:2015', 's:EN 1234']);
  });

  it('reads the two groups of an ETSI number as one standard', () => {
    expect(
      keys(
        'ETSI EN 300 328, EN 300 328, EN 300328, EN 301 489-1, ETSI TS 102 165, EN 300 328:2019',
      ),
    ).toEqual([
      's:EN 300328',
      's:EN 300328',
      's:EN 300328',
      's:EN 301489-1',
      's:ETSI TS102165',
      's:EN 300328:2019',
    ]);
    // Other bodies have one group, and a figure may follow it.
    expect(keys('ISO 228 100 mm')).toEqual(['s:ISO 228', 'n:100:mm']);
    for (const key of keys('ETSI EN 300 328, ETSI TS 102 165')) expect(isClaimKey(key)).toBe(true);
  });

  it('finds them in the grounding however the prefixes are written', () => {
    const cases: [string, string, string[]][] = [
      ['DIN EN 1234', 'EN 1234', []],
      ['EN 1234', 'DIN EN 1234', []],
      ['BS EN 1234', 'DIN EN 1234', []],
      ['ETSI EN 300 328', 'EN 300 328', []],
      ['EN 300 328', 'ETSI EN 300 328', []],
      ['DIN EN 1235', 'EN 1234', ['s:EN 1235']],
      ['ETSI EN 300 329', 'ETSI EN 300 328', ['s:EN 300329']],
    ];
    for (const [text, grounding, expected] of cases) {
      expect(openKeys(text, grounding), text).toEqual(expected);
    }
  });
});

describe('small numbers without a unit', () => {
  it('are grounds, though no claims', () => {
    const cases: [string, string, string[]][] = [
      ['8 bar', '压力 8', []],
      ['12 bar', '压力 12', []],
      ['9 bar', '压力 8', ['n:9:bar']],
      ['8 bar', '压力 8 MPa', ['n:8:bar']],
      ['压力 8', '', []],
      ['8', '压力 9', []],
    ];
    for (const [text, grounding, expected] of cases) {
      expect(openKeys(text, grounding), text).toEqual(expected);
    }
    expect(keys('压力 8')).toEqual([]);
  });
});

describe('a translation against its source', () => {
  const translated = (text: string, ...source: string[]) =>
    ungroundedClaims(text, groundingIndex(source, 'translation')).map((claim) => claim.text);

  it('checks years', () => {
    const cases: [string, string, string[]][] = [
      ['Founded in 1989.', '成立于 1998 年。', ['1989']],
      ['Founded in 1998.', '成立于 1998 年。', []],
      ['成立于 1989 年。', 'Founded in 1998.', ['1989']],
      ['成立于 1998 年 3 月。', 'Founded in March 1998.', []],
      ['Gegründet 1998, erweitert 2011', '1998 年成立，2010 年扩建', ['2011']],
      ['Am 15.05.2023', 'On May 15, 2024', ['2023']],
      ['2023-05-15', '2024 年 5 月 15 日', ['2023']],
      ['May 15, 2023', '2024-05-15', ['2023']],
      // A decade is no year.
      ['in the 1990s', '20 世纪 90 年代', []],
    ];
    for (const [text, source, expected] of cases) {
      expect(translated(text, source), text).toEqual(expected);
    }
    expect(claimsOf('Founded in 1989.', 'translation').map((claim) => claim.key)).toEqual([
      'n:1989:',
    ]);
  });

  it('has grounds for every number of the source', () => {
    const cases: [string, string][] = [
      ['Schritt 12', 'Step 12'],
      ['Étape 12', '第 12 步'],
      ['Paso 12: 8 bar', '步骤 12：压力 8'],
      ['le 15 mai 2024', 'May 15, 2024'],
      ['15 de mayo de 2024', '2024 年 5 月 15 日'],
      ['15. Mai 2024', '2024-05-15'],
      ['Abbildung 12 und Tabelle 15', 'Figure 12 and Table 15'],
      ['Geöffnet 9 bis 17 Uhr', 'Open 9:00 to 17:00'],
      ['Baureihe 200', 'the XR-200 series'],
      ['Platz 21', 'the 21st'],
      ['12 Achsen', '12 轴'],
    ];
    for (const [text, source] of cases) expect(translated(text, source), text).toEqual([]);
  });

  it('still needs the same value with the same unit', () => {
    expect(translated('50 bar, 51 l/min, ISO 9002', '50 l/min，符合 ISO 9001')).toEqual([
      '50 bar',
      '51 l/min',
      'ISO 9002',
    ]);
    expect(translated('Schritt 13', 'Step 12')).toEqual(['13']);
  });

  it('leaves the check of a draft as it was', () => {
    expect(open('Founded in 1989.', 'Founded in 1998.')).toEqual([]);
    expect(open('Schritt 12', 'Step 12')).toEqual(['12']);
    expect(groundingIndex(['Step 12, 50 bar'])).toEqual({
      numbers: { '50': ['bar'] },
      standards: {},
    });
    expect(groundingIndex(['Step 12, 50 bar'], 'translation')).toEqual({
      mode: 'translation',
      numbers: { '50': ['bar'], '12': [''] },
      standards: {},
    });
  });
});

describe('long input', () => {
  it('is read in linear time', () => {
    const size = 100_000;
    const texts = [
      '1'.repeat(size),
      '1,'.repeat(size / 2),
      '1.'.repeat(size / 2),
      '1 000'.repeat(size / 5),
      "1'000,".repeat(size / 6),
      '1x'.repeat(size / 2),
      '1 x '.repeat(size / 4),
      'DIN EN '.repeat(size / 7),
      'EN 300 '.repeat(size / 7),
      'ISO 1-'.repeat(size / 6),
      `${'a'.repeat(size)}-1`,
      `${' '.repeat(size)}1`,
      '1 '.repeat(size / 2),
      '百分之'.repeat(size / 3),
    ];
    for (const text of texts) {
      const from = performance.now();
      const index = groundingIndex([text], 'translation');
      ungroundedClaims(text, index);
      ungroundedClaims(text, groundingIndex([]));
      expect(performance.now() - from, text.slice(0, 12)).toBeLessThan(1500);
    }
    // Fourteen texts of up to 1.5 s each: the usual 5 s is too short on a busy machine.
  }, 30_000);
});
