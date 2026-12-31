<script lang="ts">
  // The prompt templates (chapter 14, "提示词模板"; docs/adr/0075): the prompt language and the
  // style note, then one card per template with its text as it is sent, its placeholders, a
  // preview that calls nothing and, for a changed template, the way back to the built-in one.
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { keepValues, selectClass, textareaClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  interface Issues {
    missing: string[];
    unknown: string[];
    empty: boolean;
    tooLong: boolean;
  }
  type Result = { key?: string; preview?: string; issues?: Issues | null } | null | undefined;
  const result = $derived(form as Result);

  const messages = m as unknown as Record<string, (() => string) | undefined>;
  const errorText = (code: string) => messages[`error_${code}`]?.() ?? m.settings_invalid();
  const templateName = (key: string) => messages[`ai_prompt_${key}`]?.() ?? key;
  const templateAbout = (key: string) => messages[`ai_prompt_${key}_about`]?.() ?? '';
  const braces = (name: string) => `{{${name}}}`;

  const texts = $derived({
    'ai-prompt-options': m.ai_prompt_options_saved(),
    'ai-prompt': m.ai_prompt_saved(),
    'ai-prompt-default': m.ai_prompt_saved_default(),
    'ai-prompt-reset': m.ai_prompt_reset_done(),
  });
  // A preview is an answer the page shows itself.
  const silent = $derived(result?.preview !== undefined);
  // The answer whose preview was closed. Raw: a deep state would wrap the object, and the
  // comparison with `form` below would never hold.
  let closed = $state.raw<unknown>(null);
  const preview = (key: string) =>
    result?.key === key && result.preview !== undefined && closed !== form ? result.preview : null;
  const issues = (key: string) => (result?.key === key ? (result.issues ?? null) : null);
</script>

<svelte:head>
  <title>{m.ai_tab_prompts()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} {texts} {errorText} {silent} />

<div class="grid max-w-4xl grid-cols-1 gap-6">
  <Card.Root data-testid="ai-prompt-options">
    <Card.Header>
      <Card.Title>{m.ai_prompt_options_title()}</Card.Title>
    </Card.Header>
    <Card.Content class="text-sm">
      <form method="POST" action="?/options" {@attach enhance(keepValues)} class="grid gap-4">
        <div class="grid gap-1.5">
          <Label for="promptLanguage">{m.ai_prompt_language()}</Label>
          <select id="promptLanguage" name="language" class="{selectClass} max-w-xs">
            <option value="zh" selected={data.prompts.language === 'zh'}>
              {m.ai_prompt_language_zh()}
            </option>
            <option value="en" selected={data.prompts.language === 'en'}>
              {m.ai_prompt_language_en()}
            </option>
          </select>
          <p class="text-muted-foreground text-xs">{m.ai_prompt_language_hint()}</p>
        </div>
        <div class="grid gap-1.5">
          <Label for="promptStyle">{m.ai_prompt_style()}</Label>
          <textarea
            id="promptStyle"
            name="style"
            rows="4"
            maxlength={data.limits.styleLength}
            class={textareaClass}
            value={data.prompts.style}></textarea>
          <p class="text-muted-foreground text-xs">
            {m.ai_prompt_style_hint({
              placeholder: braces('style'),
              max: data.limits.styleLength.toLocaleString('en-US'),
            })}
          </p>
        </div>
        <div><Button type="submit">{m.ai_prompt_options_save()}</Button></div>
      </form>
    </Card.Content>
  </Card.Root>

  <p class="text-muted-foreground text-sm">{m.ai_prompts_note()}</p>

  {#each data.prompts.templates as template (template.key)}
    {const name = $derived(templateName(template.key))}
    {const wrong = $derived(issues(template.key))}
    {const shown = $derived(preview(template.key))}
    <Card.Root data-testid="ai-prompt-{template.key}">
      <Card.Header>
        <Card.Title class="flex flex-wrap items-center gap-2">
          {name}
          <Badge variant={template.modified ? 'info' : 'neutral'} data-testid="ai-prompt-status">
            {template.modified ? m.ai_prompt_status_modified() : m.ai_prompt_status_default()}
          </Badge>
        </Card.Title>
        <Card.Description>{templateAbout(template.key)}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4 text-sm">
        {#if template.outdated}
          <p role="status" data-testid="ai-prompt-outdated">{m.ai_prompt_outdated()}</p>
        {/if}
        <form method="POST" action="?/save" {@attach enhance(keepValues)} class="grid gap-3">
          <input type="hidden" name="key" value={template.key} />
          <div class="grid gap-1.5">
            <Label for="prompt-{template.key}">{m.ai_prompt_text({ name })}</Label>
            <textarea
              id="prompt-{template.key}"
              name="text"
              required
              rows="16"
              spellcheck="false"
              maxlength={data.limits.templateLength}
              class="{textareaClass} font-mono text-xs leading-relaxed"
              aria-invalid={wrong ? true : undefined}
              value={template.text}></textarea>
            {#if wrong}
              <ul class="text-destructive grid gap-0.5" role="alert" data-testid="ai-prompt-issues">
                {#if wrong.empty}<li>{m.ai_prompt_issue_empty()}</li>{/if}
                {#if wrong.tooLong}
                  <li>
                    {m.ai_prompt_issue_too_long({
                      max: data.limits.templateLength.toLocaleString('en-US'),
                    })}
                  </li>
                {/if}
                {#if wrong.missing.length > 0}
                  <li>
                    {m.ai_prompt_issue_missing({ names: wrong.missing.map(braces).join(' ') })}
                  </li>
                {/if}
                {#if wrong.unknown.length > 0}
                  <li>
                    {m.ai_prompt_issue_unknown({ names: wrong.unknown.map(braces).join(' ') })}
                  </li>
                {/if}
              </ul>
            {/if}
            <p class="text-muted-foreground text-xs break-words">
              {m.ai_prompt_placeholders_required()}
              <span class="font-mono">{template.required.map(braces).join(' ')}</span>
            </p>
            <p class="text-muted-foreground text-xs break-words">
              {m.ai_prompt_placeholders_optional()}
              <span class="font-mono">{template.optional.map(braces).join(' ')}</span>
            </p>
          </div>
          <div class="flex flex-wrap gap-2">
            <Button type="submit">{m.ai_prompt_save({ name })}</Button>
            <Button type="submit" variant="outline" formaction="?/preview">
              {m.ai_prompt_preview({ name })}
            </Button>
            {#if template.modified}
              <Button
                type="submit"
                variant="outline"
                formaction="?/reset"
                formnovalidate
                data-confirm={m.ai_prompt_reset_confirm({ name })}
              >
                {m.ai_prompt_reset({ name })}
              </Button>
            {/if}
          </div>
        </form>

        {#if shown !== null}
          <section class="border-t pt-4" data-testid="ai-prompt-preview">
            <h3 class="font-medium">{m.ai_prompt_preview_title({ name })}</h3>
            <p class="text-muted-foreground mt-1 text-xs">{m.ai_prompt_preview_hint()}</p>
            <pre
              class="bg-muted mt-3 max-h-96 overflow-auto rounded-md p-3 text-xs leading-relaxed break-words whitespace-pre-wrap">{shown}</pre>
            <div class="mt-3">
              <Button type="button" variant="outline" size="sm" onclick={() => (closed = form)}>
                {m.ai_prompt_preview_close()}
              </Button>
            </div>
          </section>
        {/if}

        {#if template.modified}
          <details data-testid="ai-prompt-builtin">
            <summary class="link cursor-pointer text-sm">{m.ai_prompt_builtin({ name })}</summary>
            <pre
              class="bg-muted mt-3 max-h-96 overflow-auto rounded-md p-3 text-xs leading-relaxed break-words whitespace-pre-wrap">{template.builtIn}</pre>
          </details>
        {/if}
      </Card.Content>
    </Card.Root>
  {/each}
</div>
