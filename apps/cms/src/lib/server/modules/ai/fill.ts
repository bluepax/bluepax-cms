// AI translation of names and short descriptions that take effect when saved (docs/spec/README.md
// chapter 14, "名称的翻译"; docs/adr/0080). One call of the model translates a handful of short
// texts a form sends; the answer goes back to the form and nothing is read from or written to
// the content: a person checks the inputs and saves, as with what they typed themselves.
//
// It uses what the translation of posts, pages and catalog items uses (docs/adr/0078):
// `aiComplete` with the translation template in effect and the words not to translate, the
// output format the system appends, the numbered wire format, and the cleaning of an answer —
// which is never trusted: fields are taken by their number, every tag is removed, and a text
// is cut at what its input takes.
import type { AiPromptLanguage } from '@bluepax/presets';
import {
  AI_FILL_LIMITS,
  isFillKind,
  type AiFillKind,
  type FillField,
  type FillRequest,
} from '#lib/ai-fill.ts';
import { cleanPlain, hasWords, parseFields, renderFields, type Unit } from '#lib/ai-translation.ts';
import type { AiError } from '#lib/ai.ts';
import type { Executor } from '@bluepax/db';
import { instanceSettings } from '../../instance.ts';
import { CATALOG_CATEGORIES, CATALOG_EDIT, CATALOG_MANAGE } from '../catalog/manifest.ts';
import { INQUIRIES_MANAGE } from '../inquiries/manifest.ts';
import { MEDIA_PERMISSION } from '../media/manifest.ts';
import { POSTS_AUTHORS, POSTS_TAXONOMY } from '../posts/manifest.ts';
import { REGIONS_PERMISSION } from '../regions/manifest.ts';
import { aiComplete } from './calls.ts';
import { aiPrompt, readPromptSettings } from './prompts.ts';
import type { AiServices } from './providers.ts';
import { languageLabel, TRANSLATION_FORMAT } from './translation.ts';

interface Kind {
  /** The permission that saves the form; filling it needs this next to `ai.use`. */
  permission: string;
  /** What the prompt calls the texts. */
  label: Record<AiPromptLanguage, string>;
}

const KINDS: Record<AiFillKind, Kind> = {
  post_term: {
    permission: POSTS_TAXONOMY,
    label: {
      zh: '博客分类或标签的名称与简短说明',
      en: 'the name and short description of a blog category or tag',
    },
  },
  author: {
    permission: POSTS_AUTHORS,
    label: {
      zh: '文章作者的姓名、职位与简介',
      en: 'the name, job title and short biography of an author',
    },
  },
  catalog_category: {
    permission: CATALOG_CATEGORIES,
    label: {
      zh: '产品或服务品类的名称与简短说明',
      en: 'the name and short description of a category of products or services',
    },
  },
  catalog_dictionary: {
    permission: CATALOG_MANAGE,
    label: {
      zh: '产品目录里的名称（类型、品牌、规格及其选项）',
      en: 'names of a product catalog (types, brands, specifications and their options)',
    },
  },
  catalog_item: {
    permission: CATALOG_EDIT,
    label: {
      zh: '产品或服务的规格值与下载文件的标题',
      en: 'specification values of a product or service and titles of its downloads',
    },
  },
  regions: {
    permission: REGIONS_PERMISSION,
    label: {
      zh: '服务区域与分支机构的名称、城市、地址与说明',
      en: 'names, cities, addresses and notes of service regions and offices',
    },
  },
  site: {
    permission: 'site.manage',
    label: {
      zh: '网站导航、页脚与联系方式里的短文字',
      en: 'short texts of the navigation, footer and contact details of a website',
    },
  },
  inquiries: {
    permission: INQUIRIES_MANAGE,
    label: {
      zh: '询盘表单的字段名称、提示与选项',
      en: 'labels, hints and options of the fields of an inquiry form',
    },
  },
  seo: {
    permission: 'seo.edit',
    label: {
      zh: '网页的默认标题与描述（用于搜索结果）',
      en: 'default titles and descriptions of web pages (for search results)',
    },
  },
  media: {
    permission: MEDIA_PERMISSION,
    label: { zh: '图片的说明文字', en: 'the description of an image' },
  },
};

/** The permission that saves a kind of form, which filling it needs next to `ai.use`. */
export const fillPermission = (kind: AiFillKind) => KINDS[kind].permission;

export type FillProblem = AiError | 'invalid' | 'language_gone' | 'truncated' | 'bad_format';

export type FillResult = { ok: true; texts: string[] } | { ok: false; error: FillProblem };

/** A request as a form may send it, or null: nothing of it is trusted. */
export function parseFillRequest(body: unknown): FillRequest | null {
  if (!body || typeof body !== 'object') return null;
  const { kind, from, to, fields } = body as Record<string, unknown>;
  if (!isFillKind(kind) || typeof from !== 'string' || typeof to !== 'string') return null;
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > AI_FILL_LIMITS.fields) {
    return null;
  }
  const parsed: FillField[] = [];
  let chars = 0;
  for (const entry of fields as unknown[]) {
    if (!entry || typeof entry !== 'object') return null;
    const { text, max, lines } = entry as Record<string, unknown>;
    if (typeof text !== 'string') return null;
    const source = text.trim();
    if (source === '' || source.length > AI_FILL_LIMITS.fieldLength) return null;
    chars += source.length;
    // What the input says it takes, never more than a field may have.
    const limit =
      typeof max === 'number' && Number.isInteger(max) && max > 0
        ? Math.min(max, AI_FILL_LIMITS.fieldLength)
        : AI_FILL_LIMITS.fieldLength;
    parsed.push({ text: source, max: limit, lines: lines === true });
  }
  if (chars > AI_FILL_LIMITS.chars) return null;
  return { kind, from, to, fields: parsed };
}

/**
 * The fields of a request in the target language, in the order they came. Texts without words
 * come back as they are. Never throws for what a call can fail with; on a failure nothing of
 * the answer is returned.
 */
export async function fillTranslations(
  db: Executor,
  services: AiServices,
  actorId: string,
  request: FillRequest,
): Promise<FillResult> {
  const { languages } = await instanceSettings(db);
  const codes = languages.content.map((l) => l.code);
  if (request.from === request.to) return { ok: false, error: 'invalid' };
  if (!codes.includes(request.from) || !codes.includes(request.to)) {
    return { ok: false, error: 'language_gone' };
  }

  const texts = request.fields.map((field) => field.text);
  const units: (Unit & { index: number })[] = [];
  request.fields.forEach((field, index) => {
    if (hasWords(field.text)) {
      units.push({ id: String(units.length + 1), kind: 'plain', text: field.text, index });
    }
  });
  if (units.length === 0) return { ok: true, texts };

  const kind = KINDS[request.kind];
  const { language } = await readPromptSettings(db);
  const prompt = await aiPrompt(db, 'translation', {
    locale: request.to,
    values: {
      source_language: languageLabel(request.from, language),
      target_language: languageLabel(request.to, language),
      content_type: kind.label[language],
      fields: renderFields(units),
    },
  });
  const result = await aiComplete(db, services, {
    purpose: 'translation',
    actorId,
    messages: [
      { role: 'user', content: `${prompt.text}\n\n${TRANSLATION_FORMAT[prompt.language]}` },
    ],
    timeoutMs: AI_FILL_LIMITS.callTimeoutMs,
  });
  if (!result.ok) return { ok: false, error: result.error };
  if (result.truncated) return { ok: false, error: 'truncated' };

  const answers = parseFields(result.text);
  for (const unit of units) {
    const field = request.fields[unit.index]!;
    const answer = answers.get(unit.id);
    const text = answer === undefined ? '' : cleanPlain(answer, field.max, field.lines);
    // One field missing or empty: none of the language is filled in.
    if (text === '') return { ok: false, error: 'bad_format' };
    texts[unit.index] = text;
  }
  return { ok: true, texts };
}
