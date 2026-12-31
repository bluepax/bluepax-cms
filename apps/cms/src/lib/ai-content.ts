// What the editors of posts, pages and catalog items show of AI text, on the browser's side
// (docs/spec/README.md chapter 14, "翻译"; docs/adr/0078): the shapes their pages load and the
// words for what the shared form actions answer.
import type { AiTranslationError } from '#lib/ai.ts';
import type { GroundingIndex } from '#lib/ai-grounding.ts';
import { m } from '#lib/paraglide/messages.js';
import type { ToastMessage } from '#lib/toasts.svelte.ts';

export type AiTranslationKind = 'post' | 'page' | 'catalog_item';

export interface AiRecord {
  id: string;
  type: AiTranslationKind;
  entityId: string;
  title: string;
  from: string;
  to: string;
  status: 'queued' | 'running' | 'failed' | 'done';
  error: AiTranslationError | null;
  requestedBy: string | null;
  callsTotal: number;
  callsDone: number;
  created: boolean;
  updatedAt: Date;
}

export interface AiCheck {
  kind: 'draft' | 'translation';
  index: GroundingIndex;
  verified: string[];
}

export interface AiContent {
  on: boolean;
  translate: boolean;
  modelMissing: boolean;
  manage: boolean;
  records: AiRecord[];
  alts: { mediaId: string; alt: string; name: string }[];
  adopt: boolean;
  check: AiCheck | null;
}

const messages = m as unknown as Record<string, ((p?: object) => string) | undefined>;

/** Why a translation failed, in words. */
export function translationErrorText(code: string | null): string {
  if (!code) return m.ai_translation_error_interrupted();
  return (
    messages[`ai_translation_error_${code}`]?.() ??
    messages[`ai_call_error_${code}`]?.() ??
    messages[`ai_draft_error_${code}`]?.() ??
    m.ai_translation_error_interrupted()
  );
}

/** The address of the editor of a content item's language. */
export function contentHref(type: AiTranslationKind, id: string, locale: string): string {
  const base = type === 'post' ? '/posts' : type === 'page' ? '/pages' : '/catalog';
  return `${base}/${id}?locale=${encodeURIComponent(locale)}`;
}

export const translationBusy = (record: Pick<AiRecord, 'status'>) =>
  record.status === 'queued' || record.status === 'running';

/**
 * The message for what one of the shared AI actions answered, or null when the answer is not
 * one of theirs. Pages call it first in their `resultToast`.
 */
export function aiResultMessage(form: unknown): ToastMessage | null {
  const result = form as { ai?: string; aiError?: string; aiLocales?: string[] } | null;
  if (result?.aiError) {
    const locales = (result.aiLocales ?? []).join(', ');
    const text =
      messages[`ai_translate_problem_${result.aiError}`]?.({ locales }) ?? m.settings_invalid();
    return { error: true, text };
  }
  if (!result?.ai) return null;
  const text = messages[`ai_result_${result.ai.replaceAll('-', '_')}`]?.();
  return text ? { error: false, text } : null;
}
