// The five templates of inquiry pushes (docs/spec/README.md chapter 11, "推送"; docs/adr/0048, with
// the platform documentation it lists): which addresses each accepts, how a request is signed and
// written, and what an answer means. Bots often answer HTTP 200 to a request they refused, so the
// platform's own code in the body decides first, the HTTP status only when there is none.
import { createHmac } from 'node:crypto';
import type { InquiryWebhookTemplate } from '@bluepax/db';
import { webhookSignature } from '../../../webhooks/signing.ts';
import { webhookUrl } from '../../../webhooks/target.ts';
import {
  bytes,
  characters,
  cleanPushText,
  fitText,
  jsonBytes,
  rowLines,
  type Fit,
  type PushText,
} from './message.ts';

/** The event of every push, also in `X-BluePax-Event` of the generic template. */
export const INQUIRY_EVENT = 'inquiry.created';

// --- Addresses --------------------------------------------------------------------------------

const TOKEN = /^[A-Za-z0-9_-]{8,200}$/;

interface Official {
  hosts: readonly string[];
  /** The token in the URL, or null when the path or query is not the platform's. */
  token: (url: URL) => string | null;
}

/** Only these parameters, each once. */
const onlyParam = (url: URL, name: string): string | null => {
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== name) return null;
  const value = url.searchParams.get(name) ?? '';
  return TOKEN.test(value) ? value : null;
};

const OFFICIAL: Record<Exclude<InquiryWebhookTemplate, 'generic'>, Official> = {
  feishu: {
    hosts: ['open.feishu.cn', 'open.larksuite.com'],
    token: (url) => {
      if (url.search) return null;
      const match = /^\/open-apis\/bot\/v2\/hook\/([^/]+)$/.exec(url.pathname);
      return match && TOKEN.test(match[1]!) ? match[1]! : null;
    },
  },
  dingtalk: {
    hosts: ['oapi.dingtalk.com'],
    token: (url) => (url.pathname === '/robot/send' ? onlyParam(url, 'access_token') : null),
  },
  wecom: {
    hosts: ['qyapi.weixin.qq.com'],
    token: (url) => (url.pathname === '/cgi-bin/webhook/send' ? onlyParam(url, 'key') : null),
  },
  slack: {
    hosts: ['hooks.slack.com'],
    token: (url) => {
      if (url.search) return null;
      const match = /^\/services\/([A-Za-z0-9]+\/[A-Za-z0-9]+\/[A-Za-z0-9]+)$/.exec(url.pathname);
      return match ? match[1]! : null;
    },
  },
};

export type UrlCheck = { ok: true; url: URL } | { ok: false; problem: 'invalid' | 'not_official' };

/**
 * A URL as it may be saved for a template: any http(s) URL for the generic one (its addresses are
 * checked before every attempt), only the platform's own https address for a bot.
 */
export function checkWebhookUrl(template: InquiryWebhookTemplate, value: string): UrlCheck {
  const url = webhookUrl(value.trim());
  if (!url) return { ok: false, problem: 'invalid' };
  if (template === 'generic') return { ok: true, url };
  const official = OFFICIAL[template];
  if (
    url.protocol !== 'https:' ||
    url.port !== '' ||
    url.hash !== '' ||
    !official.hosts.includes(url.hostname) ||
    official.token(url) === null
  ) {
    return { ok: false, problem: 'not_official' };
  }
  return { ok: true, url };
}

/** What may be shown of a URL: its host and its last four characters. */
export function urlHint(template: InquiryWebhookTemplate, url: URL): string {
  const token = template === 'generic' ? url.href : (OFFICIAL[template].token(url) ?? url.href);
  return `${url.host} …${token.slice(-4)}`;
}

/** Parts of a URL that are secret, to be removed from anything kept or shown. */
export function urlSecrets(template: InquiryWebhookTemplate, url: URL): string[] {
  if (template !== 'generic') {
    const token = OFFICIAL[template].token(url);
    return token ? [token, ...token.split('/').filter((part) => part.length >= 8)] : [url.href];
  }
  const parts = [url.href, url.pathname + url.search];
  for (const segment of url.pathname.split('/')) if (segment.length >= 8) parts.push(segment);
  for (const value of url.searchParams.values()) if (value.length >= 8) parts.push(value);
  return parts.filter((part) => part.length >= 8);
}

/** `text` without any of `secrets`, written as they are or URL-encoded. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  const all = secrets.flatMap((secret) => [secret, encodeURIComponent(secret)]);
  // Longest first, so a part of a longer secret does not leave the rest behind.
  for (const secret of [...new Set(all)].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 6) out = out.split(secret).join('[…]');
  }
  return out;
}

// --- Signing ----------------------------------------------------------------------------------

/** 飞书: Base64 of HMAC-SHA256 keyed with `timestamp + "\n" + secret` over nothing (seconds). */
export function feishuSign(secret: string, timestampSeconds: number): string {
  return createHmac('sha256', Buffer.from(`${timestampSeconds}\n${secret}`, 'utf8'))
    .update(Buffer.alloc(0))
    .digest('base64');
}

/**
 * 钉钉: Base64 of HMAC-SHA256 keyed with the secret over `timestamp + "\n" + secret`
 * (milliseconds); URL-encoded when it goes into the query.
 */
export function dingtalkSign(secret: string, timestampMs: number): string {
  return createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${timestampMs}\n${secret}`, 'utf8')
    .digest('base64');
}

// --- Requests ---------------------------------------------------------------------------------

export interface BuildContext {
  url: URL;
  /** The signing secret, if the address has one. */
  secret: string | null;
  deliveryId: string;
  now: Date;
  userAgent: string;
  locale: 'zh' | 'en';
}

export interface BuiltRequest {
  url: URL;
  headers: Record<string, string>;
  body: string;
}

/** Feishu's limit is 20 KB for the whole request body, signature and all. */
export const FEISHU_BODY_BYTES = 20_000;
/** DingTalk does not say; the same as Feishu. */
const DINGTALK_TEXT_BYTES = 15_000;
/** WeCom: text content at most 2048 bytes. */
const WECOM_TEXT_BYTES = 2048;
/** Slack: keep text within 4,000 characters. */
const SLACK_TEXT_CHARACTERS = 4000;

const ZERO_WIDTH_SPACE = '​';

/** Feishu reads `<at user_id="…">` in text: a zero-width space after `<` makes it plain. */
const defuseFeishu = (text: string) => text.replace(/<(?=\s*at\b)/gi, `<${ZERO_WIDTH_SPACE}`);
/** WeCom reads `<@userid>` in text and markdown. */
const defuseWecom = (text: string) => text.replace(/<(?=\s*@)/g, `<${ZERO_WIDTH_SPACE}`);
/** Slack: `&`, `<` and `>` are its control characters; mentions and links need `<`. */
const escapeSlack = (text: string) =>
  text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
const same = (text: string) => text;

export interface PushContent {
  text: PushText;
  /** `"：" or ": "`. */
  separator: string;
  /** Said where a message was cut. */
  truncated: string;
  /** The body of the generic template. */
  payload: Record<string, unknown>;
}

/** The text of a chat message: title, rows, then notes and the link, which always stay. */
function chatText(content: PushContent, fit: Fit, withLink: boolean): string {
  const { text, separator } = content;
  const body = `${text.title}\n\n${rowLines(text.rows, separator).join('\n')}`;
  const tailLines = [...text.notes];
  if (withLink && text.link) tailLines.push(`${text.link.label}${separator}${text.link.url}`);
  const tail = tailLines.length ? `\n\n${tailLines.join('\n')}` : '';
  return fitText(body, tail, `…\n\n${content.truncated}`, fit);
}

const json = (value: unknown) => JSON.stringify(value);

export function buildRequest(
  template: InquiryWebhookTemplate,
  context: BuildContext,
  content: PushContent,
): BuiltRequest {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': context.userAgent,
  };
  const url = new URL(context.url.href);
  // Cleaned first: the defusing of each template then sees the text as it is sent.
  content = { ...content, text: cleanPushText(content.text) };
  switch (template) {
    case 'generic': {
      const body = json(content.payload);
      const timestamp = Math.floor(context.now.getTime() / 1000);
      return {
        url,
        body,
        headers: {
          ...headers,
          'X-BluePax-Event': String(content.payload.event ?? INQUIRY_EVENT),
          'X-BluePax-Delivery-Id': context.deliveryId,
          'X-BluePax-Timestamp': String(timestamp),
          'X-BluePax-Signature': webhookSignature(context.secret ?? '', timestamp, body),
        },
      };
    }
    case 'feishu': {
      const defused = { ...content, text: defuseAll(content.text, defuseFeishu) };
      const timestamp = Math.floor(context.now.getTime() / 1000);
      const signed: Record<string, string> = context.secret
        ? { timestamp: String(timestamp), sign: feishuSign(context.secret, timestamp) }
        : {};
      const request = (budget: number) => ({
        url,
        headers,
        body: feishuBody(chatText(defused, feishuFit(budget), false), defused, signed, context),
      });
      // The text's measure counts each line's node; what is around it is measured as built, and
      // the whole body is checked, so it stays within the limit whatever the lines.
      let budget = FEISHU_BODY_BYTES - bytes(feishuBody('', defused, signed, context));
      let built = request(budget);
      while (bytes(built.body) > FEISHU_BODY_BYTES && budget > 0) {
        budget -= bytes(built.body) - FEISHU_BODY_BYTES;
        built = request(budget);
      }
      return built;
    }
    case 'dingtalk': {
      const content_ = chatText(
        content,
        { escape: same, measure: jsonBytes, budget: DINGTALK_TEXT_BYTES },
        true,
      );
      if (context.secret) {
        const timestamp = context.now.getTime();
        url.searchParams.set('timestamp', String(timestamp));
        url.searchParams.set('sign', dingtalkSign(context.secret, timestamp));
      }
      return {
        url,
        headers,
        body: json({
          msgtype: 'text',
          text: { content: content_ },
          at: { atMobiles: [], atUserIds: [], isAtAll: false },
          // DingTalk drops a message whose key it has seen: a retry after a lost answer.
          msgUuid: context.deliveryId,
        }),
      };
    }
    case 'wecom': {
      const text = chatText(
        { ...content, text: defuseAll(content.text, defuseWecom) },
        { escape: same, measure: bytes, budget: WECOM_TEXT_BYTES },
        true,
      );
      return { url, headers, body: json({ msgtype: 'text', text: { content: text } }) };
    }
    case 'slack': {
      const text = chatText(
        content,
        { escape: escapeSlack, measure: characters, budget: SLACK_TEXT_CHARACTERS },
        true,
      );
      return { url, headers, body: json({ text, mrkdwn: false }) };
    }
  }
}

/** A Feishu line becomes a paragraph of its own: `,[{"tag":"text","text":""}]`. */
const FEISHU_LINE_BYTES = bytes(JSON.stringify([[{ tag: 'text', text: '' }]])) - 2 + 1;

/** Feishu text measured as its paragraphs: each line break costs a node, not two bytes. */
const feishuFit = (budget: number): Fit => ({
  escape: same,
  measure: (text) => jsonBytes(text) + (text.split('\n').length - 1) * (FEISHU_LINE_BYTES - 2),
  budget,
});

/**
 * A post: the title, then every line as a text node, so nothing in it is read as a tag; the link
 * is a link node. Keyword checks read the title and the text nodes.
 */
function feishuBody(
  text: string,
  content: PushContent,
  signed: Record<string, string>,
  context: BuildContext,
): string {
  const [title = '', ...lines] = text.split('\n');
  if (lines[0] === '') lines.shift();
  const paragraphs: unknown[][] = lines.map((line) => [{ tag: 'text', text: line }]);
  const link = content.text.link;
  if (link) {
    paragraphs.push([
      { tag: 'text', text: `${link.label}${content.separator}` },
      { tag: 'a', text: link.url, href: link.url },
    ]);
  }
  return json({
    ...signed,
    msg_type: 'post',
    content: {
      post: { [context.locale === 'zh' ? 'zh_cn' : 'en_us']: { title, content: paragraphs } },
    },
  });
}

/** A text with every part a visitor wrote defused. */
function defuseAll(text: PushText, defuse: (value: string) => string): PushText {
  return {
    ...text,
    title: defuse(text.title),
    rows: text.rows.map((row) => ({ label: defuse(row.label), value: defuse(row.value) })),
  };
}

// --- Answers ----------------------------------------------------------------------------------

/** Why an attempt did not deliver. Final ones are not retried. */
export const PUSH_ERRORS = [
  'invalid_url',
  'address_not_allowed',
  'dns_failed',
  'connection_failed',
  'tls_failed',
  'timeout',
  'redirect',
  'http_status',
  'rate_limited',
  'platform_busy',
  'platform_error',
  'target_gone',
  'signature_rejected',
  'keyword_rejected',
  'ip_rejected',
  'security_rejected',
  'content_rejected',
  'webhook_deleted',
  'webhook_disabled',
  'inquiry_gone',
  'module_off',
  'abandoned',
] as const;
export type PushError = (typeof PUSH_ERRORS)[number];

const FINAL: ReadonlySet<PushError> = new Set([
  'invalid_url',
  'address_not_allowed',
  'target_gone',
  'signature_rejected',
  'keyword_rejected',
  'ip_rejected',
  'security_rejected',
  'content_rejected',
  'webhook_deleted',
  'webhook_disabled',
  'inquiry_gone',
  'module_off',
  'abandoned',
]);

export const isFinal = (error: PushError): boolean => FINAL.has(error);

export type Outcome =
  { delivered: true } | { delivered: false; error: PushError; detail: string | null };

const delivered: Outcome = { delivered: true };
const fail = (error: PushError, detail: string | null = null): Outcome => ({
  delivered: false,
  error,
  detail,
});

function parse(body: string | null): Record<string, unknown> | null {
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** What an HTTP status alone says, for answers without a platform code. */
function byStatus(status: number, bot: boolean): Outcome {
  if (status >= 200 && status < 300) return fail('platform_error');
  if (status === 429) return fail('rate_limited');
  if (status >= 500) return fail('platform_busy');
  if (status === 410 || (bot && status === 404)) return fail('target_gone');
  if (status >= 300 && status < 400) return fail('redirect');
  return fail('http_status');
}

const numberOf = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) ? n : null;
};

const FEISHU: Record<number, PushError> = {
  11232: 'rate_limited',
  19021: 'signature_rejected',
  19022: 'ip_rejected',
  19024: 'keyword_rejected',
  9499: 'content_rejected',
};

const DINGTALK: Record<number, PushError> = {
  [-1]: 'platform_busy',
  410100: 'rate_limited',
  130101: 'rate_limited',
  400013: 'target_gone',
  400101: 'target_gone',
  400102: 'target_gone',
  400106: 'target_gone',
  40035: 'content_rejected',
  43004: 'content_rejected',
  400105: 'content_rejected',
  430101: 'content_rejected',
  430102: 'content_rejected',
  430103: 'content_rejected',
  430104: 'content_rejected',
};

const WECOM: Record<number, PushError> = {
  [-1]: 'platform_busy',
  45009: 'rate_limited',
  45033: 'rate_limited',
  93000: 'target_gone',
  93001: 'target_gone',
  93004: 'target_gone',
  93008: 'target_gone',
  40008: 'content_rejected',
  40035: 'content_rejected',
  40058: 'content_rejected',
  44004: 'content_rejected',
  45002: 'content_rejected',
  82004: 'content_rejected',
  93017: 'content_rejected',
};

const SLACK: Record<string, PushError> = {
  invalid_payload: 'content_rejected',
  no_text: 'content_rejected',
  too_many_attachments: 'content_rejected',
  invalid_token: 'target_gone',
  no_active_hooks: 'target_gone',
  no_service: 'target_gone',
  no_service_id: 'target_gone',
  no_team: 'target_gone',
  team_disabled: 'target_gone',
  channel_not_found: 'target_gone',
  channel_is_archived: 'target_gone',
  action_prohibited: 'target_gone',
  posting_to_general_channel_denied: 'target_gone',
  user_not_found: 'target_gone',
};

/** Which of DingTalk's security checks refused (all are code 310000). */
function dingtalkSecurity(message: string): PushError {
  const text = message.toLowerCase();
  if (text.includes('keyword')) return 'keyword_rejected';
  if (text.includes('sign') || text.includes('timestamp')) return 'signature_rejected';
  if (text.includes('ip ') || text.includes('whitelist')) return 'ip_rejected';
  return 'security_rejected';
}

/** What an answer means for a template; `body` is the start of the response. */
export function interpret(
  template: InquiryWebhookTemplate,
  status: number,
  body: string | null,
): Outcome {
  const data = parse(body);
  switch (template) {
    case 'generic':
      if (status >= 200 && status < 300) return delivered;
      if (status === 410) return fail('target_gone');
      if (status >= 300 && status < 400) return fail('redirect');
      return fail('http_status');
    case 'feishu': {
      const code = numberOf(data?.code ?? data?.StatusCode);
      if (code === null) return byStatus(status, true);
      if (code === 0) return delivered;
      const detail = `${code} ${String(data?.msg ?? data?.StatusMessage ?? '')}`.trim();
      return fail(
        FEISHU[code] ?? (status === 404 || status === 410 ? 'target_gone' : 'platform_error'),
        detail,
      );
    }
    case 'dingtalk':
    case 'wecom': {
      const code = numberOf(data?.errcode);
      if (code === null) return byStatus(status, true);
      if (code === 0) return delivered;
      const message = String(data?.errmsg ?? '');
      const detail = `${code} ${message}`.trim();
      if (template === 'dingtalk' && code === 310000)
        return fail(dingtalkSecurity(message), detail);
      const table = template === 'dingtalk' ? DINGTALK : WECOM;
      return fail(table[code] ?? 'platform_error', detail);
    }
    case 'slack': {
      const text = (body ?? '').trim();
      if (status >= 200 && status < 300 && text === 'ok') return delivered;
      const known = SLACK[text];
      if (status === 429) return fail('rate_limited', text || null);
      if (status >= 500) return fail('platform_busy', text || null);
      if (known) return fail(known, text);
      if (status === 400) return fail('content_rejected', text || null);
      if (status === 403 || status === 404 || status === 410)
        return fail('target_gone', text || null);
      return byStatus(status, true);
    }
  }
}
