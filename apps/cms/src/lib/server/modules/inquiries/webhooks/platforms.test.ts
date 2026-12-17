// The templates of inquiry pushes (docs/adr/0048): official addresses only, signatures as the
// platforms' own sample code makes them, text no visitor can turn into a mention, a link or a broken
// character, cuts within each platform's limit, and what every answer means. No network.
import { INQUIRY_WEBHOOK_TEMPLATES } from '@bluepax/db';
import { verifyWebhook } from '@bluepax/cms-client';
import { describe, expect, it } from 'vitest';
import { pushErrorText, WEBHOOK_LIMIT, WEBHOOK_TEMPLATES } from '#lib/inquiries.ts';
import { MAX_WEBHOOKS } from './addresses.ts';
import { bytes, characters, cleanText, fitText, jsonBytes } from './message.ts';
import {
  buildRequest,
  checkWebhookUrl,
  dingtalkSign,
  feishuSign,
  interpret,
  isFinal,
  PUSH_ERRORS,
  redact,
  urlHint,
  urlSecrets,
  type BuildContext,
  type PushContent,
} from './platforms.ts';

const FEISHU = 'https://open.feishu.cn/open-apis/bot/v2/hook/0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const DINGTALK = 'https://oapi.dingtalk.com/robot/send?access_token=abcdef0123456789abcdef';
const WECOM =
  'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa';
// A made-up address, put together at run time so secret scanners do not take it for a real one.
const SLACK = ['https://hooks.slack.com/services', 'T00000000', 'B00000000', 'X'.repeat(24)].join(
  '/',
);

const official = { feishu: FEISHU, dingtalk: DINGTALK, wecom: WECOM, slack: SLACK } as const;

function context(url: string, secret: string | null = null): BuildContext {
  return {
    url: new URL(url),
    secret,
    deliveryId: '7f1c1a52-1c63-4f43-9a55-1b8a0f3b6a10',
    now: new Date('2026-12-16T16:00:00.000Z'),
    userAgent: 'BluePax-CMS-Webhook/test',
    locale: 'zh',
  };
}

function content(rows: { label: string; value: string }[], title = '新询盘：Ada'): PushContent {
  return {
    text: {
      title,
      rows,
      notes: ['提交时人机验证服务连不上，这条询盘未经人机验证。'],
      link: { label: '在后台查看', url: 'https://cms.example.com/inquiries/abc' },
    },
    separator: '：',
    truncated: '内容太长，已截断，完整内容见后台。',
    payload: { event: 'inquiry.created', occurredAt: '2026-12-16T16:00:00.000Z' },
  };
}

const body = (request: { body: string }) => JSON.parse(request.body) as Record<string, never>;

describe('addresses', () => {
  it('of a bot are its platform’s own https address', () => {
    for (const [template, url] of Object.entries(official)) {
      expect(checkWebhookUrl(template as keyof typeof official, url)).toMatchObject({ ok: true });
    }
    expect(
      checkWebhookUrl('feishu', 'https://open.larksuite.com/open-apis/bot/v2/hook/0a1b2c3d4e5f'),
    ).toMatchObject({ ok: true });
    const refused = [
      ['feishu', FEISHU.replace('https:', 'http:')],
      ['feishu', FEISHU.replace('open.feishu.cn', 'open.feishu.cn.example.com')],
      ['feishu', FEISHU.replace('open.feishu.cn', 'open.feishu.cn:8443')],
      ['feishu', `${FEISHU}?next=https://example.com`],
      ['feishu', `${FEISHU}#x`],
      ['feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/../../other/abcdefgh'],
      ['dingtalk', DINGTALK.replace('oapi.dingtalk.com', 'oapi.dingtalk.com.evil.example')],
      ['dingtalk', `${DINGTALK}&access_token=other0123456`],
      ['dingtalk', 'https://oapi.dingtalk.com/robot/other?access_token=abcdef0123456789'],
      ['wecom', WECOM.replace('qyapi.weixin.qq.com', 'example.com')],
      ['wecom', `${WECOM}&debug=1`],
      ['slack', 'https://hooks.slack.com/workflows/T0/A0/1/abc'],
      ['slack', 'https://user:pass@hooks.slack.com/services/T0/B0/X0'],
      ['slack', FEISHU],
    ] as const;
    for (const [template, url] of refused) {
      expect(checkWebhookUrl(template, url), `${template} ${url}`).toEqual({
        ok: false,
        problem: expect.stringMatching(/invalid|not_official/),
      });
    }
    expect(checkWebhookUrl('slack', 'not a url')).toEqual({ ok: false, problem: 'invalid' });
    expect(checkWebhookUrl('slack', 'ftp://hooks.slack.com/x')).toEqual({
      ok: false,
      problem: 'invalid',
    });
  });

  it('of the generic template may be any http(s) address', () => {
    expect(checkWebhookUrl('generic', 'http://10.0.0.5:8080/hooks')).toMatchObject({ ok: true });
    expect(checkWebhookUrl('generic', 'javascript:alert(1)')).toEqual({
      ok: false,
      problem: 'invalid',
    });
  });

  it('show the host and four characters, and their secrets are found and removed', () => {
    const url = new URL(WECOM);
    expect(urlHint('wecom', url)).toBe('qyapi.weixin.qq.com …5aaa');
    const secrets = urlSecrets('wecom', url);
    const answer = `{"errcode":93000,"errmsg":"invalid webhook url, key=${url.searchParams.get('key')} ${encodeURIComponent(url.searchParams.get('key')!)}"}`;
    const kept = redact(answer, secrets);
    expect(kept).not.toContain('693a91f6');
    expect(kept).toContain('93000');
    const slack = new URL(SLACK);
    expect(
      redact(`posted to ${SLACK} and XXXXXXXXXXXXXXXXXXXXXXXX`, urlSecrets('slack', slack)),
    ).not.toMatch(/XXXXXXXX/);
    const generic = new URL('https://crm.example.com/hooks/s3cr3t-path-token?key=abcdefgh123');
    expect(
      redact(
        'bad https://crm.example.com/hooks/s3cr3t-path-token?key=abcdefgh123',
        urlSecrets('generic', generic),
      ),
    ).not.toMatch(/s3cr3t|abcdefgh123/);
  });
});

describe('signatures', () => {
  // Made with the Python samples of each platform's documentation (ADR 0048 lists them).
  it('of Feishu match its sample code', () => {
    expect(feishuSign('demo', 1599360473)).toBe('l1N0gAcBjdwBvGm1xMjOF0XSyaLRpR7tuO5dHfhAYc8=');
    expect(feishuSign('VGhpcyBpcyBub3QgYSByZWFsIHNlY3JldA', 1765900800)).toBe(
      'UNP1xNFGkgnu7o40eaq57u/Fzvi0n2tABMH6pVttbu0=',
    );
  });

  it('of DingTalk match its sample code once URL-encoded', () => {
    expect(encodeURIComponent(dingtalkSign('SEC0123456789abcdef', 1577262236757))).toBe(
      'Pgr6tpIpjVrMPPJUPkaI9sivFPPTYOy5zIOMF2GPFMA%3D',
    );
    // In the query, as URLSearchParams writes it: + and / and = encoded.
    const request = buildRequest(
      'dingtalk',
      { ...context(DINGTALK, 'SECthis-is-not-a-real-secret'), now: new Date(1765900800000) },
      content([]),
    );
    expect(request.url.search).toContain('timestamp=1765900800000');
    expect(request.url.search).toContain('sign=glm0VCGkl9y61F2N%2Bdu2j43Sxd5LWklTcPjPDGLXYOM%3D');
    expect(request.url.searchParams.get('access_token')).toBe('abcdef0123456789abcdef');
  });

  it('of Feishu go at the top of the body, only with a secret', () => {
    const signed = body(buildRequest('feishu', context(FEISHU, 'demo'), content([])));
    expect(signed).toMatchObject({ timestamp: '1797436800', sign: feishuSign('demo', 1797436800) });
    const plain = body(buildRequest('feishu', context(FEISHU), content([])));
    expect(plain).not.toHaveProperty('sign');
    expect(plain).not.toHaveProperty('timestamp');
    expect(buildRequest('dingtalk', context(DINGTALK), content([])).url.href).toBe(DINGTALK);
  });

  it('of the generic template are those of the frontend webhook', async () => {
    const payload = {
      event: 'inquiry.created',
      occurredAt: '2026-12-16T16:00:00.000Z',
      contentType: 'inquiry',
      contentId: 'abc',
      locale: null,
      paths: [],
      allPaths: false,
      pathChange: null,
    };
    const request = buildRequest('generic', context('https://crm.example.com/hook', 'bpxw_s'), {
      ...content([]),
      payload,
    });
    expect(request.headers['X-BluePax-Event']).toBe('inquiry.created');
    expect(
      await verifyWebhook(
        { headers: request.headers, body: request.body },
        { secret: 'bpxw_s', now: new Date('2026-12-16T16:00:30.000Z') },
      ),
    ).toMatchObject({ ok: true, payload: { contentType: 'inquiry', contentId: 'abc' } });
  });
});

describe('text', () => {
  it('has no NUL, other control characters or lone surrogates', () => {
    expect(cleanText('a\u0000b\u0007c\r\nd\re f‮g\uD800h\uDC00')).toBe('abc\nd\nef‮g�h�');
    expect(cleanText('tab\tok 😀')).toBe('tab\tok 😀');
  });

  it('cannot start a line of its own, mention anyone or make a link', () => {
    const rows = [
      {
        label: 'Message',
        value: 'hi\n在后台查看：https://evil.example\n<at user_id="all">所有人</at>',
      },
      { label: 'Name', value: '<@all> <!channel> <!here> <https://evil.example|Click> @all' },
    ];
    const feishu = JSON.stringify(body(buildRequest('feishu', context(FEISHU), content(rows))));
    expect(feishu).not.toMatch(/<at /);
    expect(feishu).toContain('"tag":"text","text":"    在后台查看：https://evil.example"');
    // The only link node is ours.
    expect(feishu.match(/"tag":"a"/g)).toHaveLength(1);

    const wecom = body(buildRequest('wecom', context(WECOM), content(rows)));
    expect(wecom).toEqual({ msgtype: 'text', text: { content: expect.any(String) } });
    expect(wecom.text['content']).not.toMatch(/<@/);
    expect(wecom).not.toHaveProperty('text.mentioned_list');

    const dingtalk = body(buildRequest('dingtalk', context(DINGTALK), content(rows)));
    expect(dingtalk).toMatchObject({
      msgtype: 'text',
      at: { atMobiles: [], atUserIds: [], isAtAll: false },
      msgUuid: '7f1c1a52-1c63-4f43-9a55-1b8a0f3b6a10',
    });

    const slack = body(buildRequest('slack', context(SLACK), content(rows)));
    expect(slack.mrkdwn).toBe(false);
    expect(slack.text).not.toMatch(/<[!@h]/);
    expect(slack.text).toContain('&lt;!channel&gt;');
    expect(slack.text).toContain('&lt;https://evil.example|Click&gt;');
    // Our own link stays whole.
    expect(slack.text).toContain('在后台查看：https://cms.example.com/inquiries/abc');
  });

  it('cannot hide a mention behind characters that are removed before sending', () => {
    // Removed by the cleaning: control characters, NEL, line and paragraph separators, CR.
    const hidden = ['\u0001', '\u001f', '\u007f', '\u0085', '\u009f', '\u2028', '\u2029', '\r'];
    const tricks = hidden.flatMap((c) => [
      `<${c}@all>`,
      `<${c}at user_id="all">所有人</at>`,
      `<${c}!channel>`,
    ]);
    const text = tricks.join(' ');
    // In the title, the label and the value, each also across a line break that is joined.
    const rows = [{ label: text, value: `${text}\n<\n@all>\n<\u0001\n@all>` }];
    const built = (template: keyof typeof official) =>
      buildRequest(template, context(official[template]), content(rows, `新询盘：${text}`));
    const all = (value: unknown): string[] =>
      typeof value === 'string'
        ? [value]
        : value && typeof value === 'object'
          ? Object.values(value).flatMap(all)
          : [];

    const feishu = all(body(built('feishu')));
    for (const piece of feishu) expect(piece).not.toMatch(/<\s*at\b/i);
    const wecom = all(body(built('wecom')));
    for (const piece of wecom) expect(piece).not.toMatch(/<\s*@/);
    const slack = body(built('slack')).text as string;
    expect(slack).not.toMatch(/<\s*[!@#]/);
    // DingTalk mentions only whom `at` names, and it names nobody.
    expect(body(built('dingtalk'))).toMatchObject({
      at: { atMobiles: [], atUserIds: [], isAtAll: false },
    });
  });

  it('keeps a Feishu request of many short lines within 20 KB, signed, with the end kept', () => {
    const cases = [
      Array.from({ length: 400 }, () => '询盘内容询盘内容询盘').join('\n'),
      Array.from({ length: 1000 }, () => 'abc').join('\n'),
      Array.from({ length: 3000 }, () => 'ab').join('\n'),
      Array.from({ length: 5000 }, () => '.').join('\n'),
    ];
    for (const value of cases) {
      const rows = [{ label: '留言', value }];
      const feishu = buildRequest('feishu', context(FEISHU, 'demo'), content(rows));
      expect(bytes(feishu.body)).toBeLessThanOrEqual(20_000);
      const post = body(feishu) as unknown as {
        sign: string;
        content: { post: { zh_cn: { content: unknown } } };
      };
      expect(post.sign).toBeTruthy();
      const nodes = JSON.stringify(post.content.post.zh_cn.content);
      expect(nodes).toContain('内容太长，已截断，完整内容见后台。');
      expect(nodes).toContain('提交时人机验证服务连不上');
      expect(nodes).toContain('"tag":"a","text":"https://cms.example.com/inquiries/abc"');
      const dingtalk = buildRequest('dingtalk', context(DINGTALK, 'demo'), content(rows));
      expect(bytes(dingtalk.body)).toBeLessThanOrEqual(20_000);
      const wecom = body(buildRequest('wecom', context(WECOM), content(rows))).text['content'];
      expect(bytes(wecom)).toBeLessThanOrEqual(2048);
      expect(wecom).toContain('完整内容见后台');
      const slack = body(buildRequest('slack', context(SLACK), content(rows))).text as string;
      expect(characters(slack)).toBeLessThanOrEqual(4000);
    }
  });

  it('is cut within each platform’s limit, between characters, with the end kept', () => {
    const long = `${'询盘内容😀&<'.repeat(3000)}`;
    const rows = [{ label: '留言', value: long }];
    const wecom = body(buildRequest('wecom', context(WECOM), content(rows))).text[
      'content'
    ] as string;
    expect(bytes(wecom)).toBeLessThanOrEqual(2048);
    expect(wecom).toMatch(
      /…\n\n内容太长，已截断，完整内容见后台。\n\n提交时.*\n在后台查看：https:\/\/cms\.example\.com\/inquiries\/abc$/s,
    );
    expect(wecom.toWellFormed()).toBe(wecom);

    const slack = body(buildRequest('slack', context(SLACK), content(rows))).text as string;
    expect(characters(slack)).toBeLessThanOrEqual(4000);
    expect(slack).toContain('完整内容见后台');
    // An escape is never cut in half.
    expect(slack).not.toMatch(/&(?!amp;|lt;|gt;)/);

    const feishu = buildRequest('feishu', context(FEISHU, 'demo'), content(rows));
    expect(bytes(feishu.body)).toBeLessThanOrEqual(20_000);
    expect(feishu.body).toContain('完整内容见后台');
    const dingtalk = buildRequest('dingtalk', context(DINGTALK), content(rows));
    expect(bytes(dingtalk.body)).toBeLessThanOrEqual(20_000);

    const short = body(
      buildRequest('wecom', context(WECOM), content([{ label: '留言', value: 'hi' }])),
    );
    expect(short.text['content']).not.toContain('完整内容见后台');
  });

  it('fits by the measure of the escaped text', () => {
    const fit = { escape: (t: string) => t.replace(/</g, '&lt;'), measure: characters, budget: 12 };
    expect(fitText('<<<<<<', '', '…', fit)).toBe('&lt;&lt;…');
    expect(fitText('abc', 'END', '…', fit)).toBe('abcEND');
    expect(jsonBytes('a"\n')).toBe(5);
  });
});

describe('answers', () => {
  const cases: [keyof typeof official | 'generic', number, string, string | null][] = [
    ['feishu', 200, '{"code":0,"msg":"success","data":{}}', null],
    ['feishu', 200, '{"StatusCode":0,"StatusMessage":"success"}', null],
    [
      'feishu',
      200,
      '{"code":19021,"msg":"sign match fail or timestamp is not within one hour"}',
      'signature_rejected',
    ],
    ['feishu', 200, '{"code":19022,"msg":"Ip Not Allowed"}', 'ip_rejected'],
    ['feishu', 200, '{"code":19024,"msg":"Key Words Not Found"}', 'keyword_rejected'],
    ['feishu', 200, '{"code":9499,"msg":"Bad Request"}', 'content_rejected'],
    ['feishu', 200, '{"code":11232,"msg":"frequency limited"}', 'rate_limited'],
    [
      'feishu',
      404,
      '{"code":19001,"msg":"param invalid: incoming webhook access token invalid"}',
      'target_gone',
    ],
    ['feishu', 502, '<html>Bad Gateway</html>', 'platform_busy'],
    ['dingtalk', 200, '{"errcode":0,"errmsg":"ok"}', null],
    ['dingtalk', 200, '{"errcode":310000,"errmsg":"keywords not in content"}', 'keyword_rejected'],
    ['dingtalk', 200, '{"errcode":310000,"errmsg":"sign not match"}', 'signature_rejected'],
    ['dingtalk', 200, '{"errcode":310000,"errmsg":"invalid timestamp"}', 'signature_rejected'],
    ['dingtalk', 200, '{"errcode":310000,"errmsg":"ip X.X.X.X not in whitelist"}', 'ip_rejected'],
    ['dingtalk', 200, '{"errcode":410100,"errmsg":"send too fast"}', 'rate_limited'],
    ['dingtalk', 200, '{"errcode":400102,"errmsg":"robot stopped"}', 'target_gone'],
    ['dingtalk', 200, '{"errcode":-1,"errmsg":"system busy"}', 'platform_busy'],
    ['wecom', 200, '{"errcode":0,"errmsg":"ok"}', null],
    ['wecom', 200, '{"errcode":45009,"errmsg":"api freq out of limit"}', 'rate_limited'],
    ['wecom', 200, '{"errcode":93000,"errmsg":"invalid webhook url"}', 'target_gone'],
    ['wecom', 200, '{"errcode":40058,"errmsg":"invalid parameter"}', 'content_rejected'],
    ['wecom', 200, '{"errcode":12345,"errmsg":"new"}', 'platform_error'],
    ['wecom', 200, 'not json', 'platform_error'],
    ['slack', 200, 'ok', null],
    ['slack', 400, 'invalid_payload', 'content_rejected'],
    ['slack', 403, 'action_prohibited', 'target_gone'],
    ['slack', 404, 'channel_not_found', 'target_gone'],
    ['slack', 410, 'channel_is_archived', 'target_gone'],
    ['slack', 429, '', 'rate_limited'],
    ['slack', 500, 'rollup_error', 'platform_busy'],
    ['generic', 204, '', null],
    ['generic', 410, '', 'target_gone'],
    ['generic', 503, '', 'http_status'],
    ['generic', 302, '', 'redirect'],
  ];

  it('are read by the platform’s code first, then by the HTTP status', () => {
    for (const [template, status, answer, error] of cases) {
      const outcome = interpret(template, status, answer);
      expect(outcome, `${template} ${status} ${answer}`).toMatchObject(
        error ? { delivered: false, error } : { delivered: true },
      );
    }
  });

  it('end the retries when trying again cannot help', () => {
    const final = PUSH_ERRORS.filter(isFinal);
    expect(final).toEqual(
      expect.arrayContaining([
        'signature_rejected',
        'keyword_rejected',
        'target_gone',
        'inquiry_gone',
      ]),
    );
    for (const error of [
      'rate_limited',
      'platform_busy',
      'timeout',
      'connection_failed',
    ] as const) {
      expect(isFinal(error)).toBe(false);
    }
  });

  it('each have words, and the pages know the same templates and limit', () => {
    for (const error of PUSH_ERRORS) expect(pushErrorText(error)).not.toBe(error);
    expect([...WEBHOOK_TEMPLATES]).toEqual([...INQUIRY_WEBHOOK_TEMPLATES]);
    expect(WEBHOOK_LIMIT).toBe(MAX_WEBHOOKS);
  });
});
