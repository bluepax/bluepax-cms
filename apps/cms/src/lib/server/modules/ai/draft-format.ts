// How a draft comes back from the model and how its answer is read (docs/spec/README.md
// chapter 14, "生成草稿"; docs/adr/0076). The prompt templates say what to write; the form of
// the answer is the system's and is added after the template: one tagged section per field,
// the body last and in Markdown. Both interfaces answer in plain text — no structured-output
// feature is used, because the OpenAI-compatible providers differ in what they support — so
// the answer is parsed here, and strictly: it is text from outside, not something to trust.
// A title and a body are required; every field is cut to what a post takes; the body becomes
// rich text through `markdownToRichText`, which keeps only what rich text has. No text that
// leaves here holds half a character (a lone surrogate), whether the answer carried one or a
// limit fell inside a character: PostgreSQL does not store such text (docs/adr/0081).
import type { RichTextDoc } from '@bluepax/cms-blocks';
import { SLUG_MAX_LENGTH } from '@bluepax/core';
import type { AiPromptLanguage } from '@bluepax/presets';
import { AI_BRIEF_LIMITS } from '#lib/ai.ts';
import { cutText } from '#lib/ai-translation.ts';
import {
  EXCERPT_MAX_LENGTH,
  MAX_TAKEAWAYS,
  TAKEAWAY_MAX_LENGTH,
  TITLE_MAX_LENGTH,
} from '../posts/posts.ts';
import { markdownToRichText } from './markdown.ts';

/** Appended to the draft template in effect, in the language the prompt is written in. */
export const DRAFT_FORMAT: Record<AiPromptLanguage, string> = {
  en: `Output format. Answer with exactly these sections, each inside its tags, in this order, and nothing before or after them:

<title>the title, one line, plain text</title>
<slug>the slug</slug>
<meta_description>the meta description, plain text</meta_description>
<summary>the summary, plain text</summary>
<key_takeaways>
one takeaway per line, plain text
</key_takeaways>
<image_alts>
one image suggestion per line; leave this empty when no image would help
</image_alts>
<body>
the article in Markdown
</body>

In the body use ## for the section headings and ### or #### below them, plain paragraphs, lists, tables, quotes, **bold**, *italic* and links written as [words](address). Do not repeat the title in the body. Do not put images, HTML or code blocks in it: they are removed.`,
  zh: `输出格式。只输出下面这几段，每段写在各自的标签里，按这个顺序，前后不要有别的内容：

<title>标题，一行，纯文字</title>
<slug>slug</slug>
<meta_description>meta 描述，纯文字</meta_description>
<summary>摘要，纯文字</summary>
<key_takeaways>
每行一条要点，纯文字
</key_takeaways>
<image_alts>
每行一条配图建议；不需要配图就留空
</image_alts>
<body>
正文，用 Markdown
</body>

正文里用 ## 写各节标题，再往下用 ### 或 ####；可以用普通段落、列表、表格、引用、**加粗**、*斜体*，链接写成 [文字](地址)。正文里不要重复标题，不要放图片、HTML 或代码块：这些会被去掉。`,
};

/** What an outline answer should look like; appended to the outline template. */
export const OUTLINE_FORMAT: Record<AiPromptLanguage, string> = {
  en: `Output format. Answer with the outline only, as plain text: one line per section heading, and under each heading its points as lines that start with "- ". No introduction before the outline and no remarks after it.`,
  zh: `输出格式。只输出大纲，纯文字：每节标题占一行，标题下面逐行写这一节的要点，每行以“- ”开头。大纲前面不要有开场白，后面不要有说明。`,
};

export interface ParsedDraft {
  title: string;
  slug: string;
  description: string;
  summary: string;
  keyTakeaways: string[];
  imageAlts: string[];
  body: RichTextDoc;
}

export type DraftProblem = 'bad_format' | 'invalid_content';

const section = (answer: string, tag: string): string | null => {
  const open = new RegExp(`<${tag}>`, 'i').exec(answer);
  if (!open) return null;
  const from = open.index + open[0].length;
  const rest = answer.slice(from);
  // The body is the last section and may hold anything, so its end is the last closing tag.
  const closes = [...rest.matchAll(new RegExp(`</${tag}>`, 'gi'))];
  const close = tag === 'body' ? closes.at(-1) : closes[0];
  if (close) return rest.slice(0, close.index);
  // A missing closing tag: up to the next section, or for the body to the end.
  if (tag === 'body') return rest;
  const next = /<(?:title|slug|meta_description|summary|key_takeaways|image_alts|body)>/i.exec(
    rest,
  );
  return next ? rest.slice(0, next.index) : null;
};

/** One line of plain text: no tags, no Markdown marks around it, at most `max` characters. */
function line(value: string | null, max: number): string {
  if (value === null) return '';
  const text = value
    .toWellFormed()
    .replace(/<[^<>]*>/g, ' ')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/^(\*\*|__)(.*)\1$/, '$2')
    .replace(/^["“”'‘’「『]+|["“”'‘’」』]+$/g, '')
    .trim();
  return cutText(text, max);
}

function lines(value: string | null, max: number, count: number): string[] {
  if (value === null) return [];
  return value
    .split('\n')
    .map((entry) => line(entry.replace(/^\s*(?:[-*+•]|\d{1,3}[.)、])\s+/, ''), max))
    .filter((entry) => entry !== '')
    .slice(0, count);
}

/**
 * A legal slug out of whatever the model gave: lower-case a–z and 0–9 with single hyphens.
 * Accents go, everything else becomes a hyphen. Empty when nothing usable is left — the
 * caller then names the draft after the brief.
 */
export function slugOf(value: string, max = SLUG_MAX_LENGTH - 10): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
}

export interface DraftParseOptions {
  /** The address a link in the body keeps, or null to keep only its words. */
  link: (href: string) => string | null;
  /** The slug of a draft whose answer has none that can be used. */
  fallbackSlug: string;
}

/** Reads a draft answer; see the file's first lines. */
export function parseDraft(
  answer: string,
  options: DraftParseOptions,
): { ok: true; draft: ParsedDraft } | { ok: false; error: DraftProblem } {
  const title = line(section(answer, 'title'), TITLE_MAX_LENGTH);
  const bodySource = section(answer, 'body');
  if (title === '' || bodySource === null) return { ok: false, error: 'bad_format' };
  const body = markdownToRichText(bodySource, { link: options.link });
  if (body.content.length === 0) return { ok: false, error: 'bad_format' };
  return {
    ok: true,
    draft: {
      title,
      slug: slugOf(section(answer, 'slug') ?? '') || options.fallbackSlug,
      description: line(section(answer, 'meta_description'), 500),
      summary: line(section(answer, 'summary'), EXCERPT_MAX_LENGTH),
      keyTakeaways: lines(section(answer, 'key_takeaways'), TAKEAWAY_MAX_LENGTH, MAX_TAKEAWAYS),
      imageAlts: lines(
        section(answer, 'image_alts'),
        AI_BRIEF_LIMITS.altLength,
        AI_BRIEF_LIMITS.altSuggestions,
      ),
      body,
    },
  };
}

/** An outline answer as the brief keeps it: plain text, without a code fence around it. */
export function parseOutline(answer: string): string {
  const text = answer
    .toWellFormed()
    .replace(/\r\n?/g, '\n')
    .replaceAll('\u0000', '')
    .trim()
    .replace(/^```[a-z]*\n([\s\S]*?)\n```$/i, '$1')
    .trim();
  return cutText(text, AI_BRIEF_LIMITS.outlineLength);
}
