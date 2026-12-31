<script lang="ts">
  // The brief of a writing record (chapter 14, "写作"; docs/adr/0076): topic, language, what
  // the draft should aim at, the catalog items and internal links it may draw on, and the
  // outline — typed in, or asked of the model and then edited. While a draft is on its way or
  // done, the same fields show what it was written from and cannot be changed.
  import type { SubmitFunction } from '$app/forms';
  import { enhance } from '$app/forms';
  import ItemPicker, { type PickedItem } from '#lib/components/item-picker.svelte';
  import PostPicker, { type PickedPost } from '#lib/components/post-picker.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { guardUnsaved } from '#lib/confirm.svelte.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { selectClass, textareaClass } from '#lib/ui.ts';
  import type { PageData } from './$types';

  let {
    brief,
    known,
    languages,
    limits,
    catalog,
    canGenerate,
    canPick,
    invalid,
  }: {
    brief: PageData['brief'];
    known: PageData['known'];
    languages: string[];
    limits: PageData['limits'];
    catalog: boolean;
    /** Whether this account may ask for the draft: it also takes `posts.edit`. */
    canGenerate: boolean;
    /** Whether the pickers of posts and catalog items answer this account. */
    canPick: boolean;
    invalid: (field: string) => boolean;
  } = $props();

  const editable = $derived(brief.status === 'draft' || brief.status === 'failed');

  // svelte-ignore state_referenced_locally
  let catalogItems = $state([...brief.catalogItems]);
  // svelte-ignore state_referenced_locally
  let linkPosts = $state([...brief.linkPosts]);
  // svelte-ignore state_referenced_locally
  let items = $state<Record<string, PickedItem>>({ ...known.items });
  // svelte-ignore state_referenced_locally
  let posts = $state<Record<string, PickedPost>>({ ...known.posts });
  // svelte-ignore state_referenced_locally
  let locale = $state(brief.locale);
  // svelte-ignore state_referenced_locally
  let outline = $state(brief.outline);
  let dirty = $state(false);
  /** The action on its way: the outline takes a while, and the page waits for it. */
  let pending = $state<string | null>(null);

  guardUnsaved(() => dirty && pending === null);

  const submit: SubmitFunction = ({ action }) => {
    pending = action.search.replace(/^\?\//, '');
    return async ({ result, update }) => {
      await update({ reset: false });
      pending = null;
      if (result.type === 'success' || result.type === 'redirect') dirty = false;
    };
  };
</script>

<svelte:window
  onbeforeunload={(event) => {
    if (dirty && pending === null) event.preventDefault();
  }}
/>

<form
  method="POST"
  action="?/save"
  {@attach enhance(submit)}
  oninput={() => (dirty = true)}
  class="grid grid-cols-1 gap-6"
  data-testid="ai-brief-form"
>
  <input type="hidden" name="catalogItems" value={catalogItems.join(',')} />
  <input type="hidden" name="linkPosts" value={linkPosts.join(',')} />

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.ai_brief_title()}</Card.Title>
      {#if editable}
        <Card.Description>{m.ai_brief_hint()}</Card.Description>
      {/if}
    </Card.Header>
    <Card.Content>
      <fieldset disabled={!editable || pending !== null} class="grid min-w-0 grid-cols-1 gap-5">
        <div class="grid gap-1.5">
          <Label for="brief-topic">{m.ai_writing_topic()}</Label>
          <Input
            id="brief-topic"
            name="topic"
            required
            maxlength={limits.topicLength}
            autocomplete="off"
            value={brief.topic}
            aria-invalid={invalid('topic') || undefined}
            aria-describedby={invalid('topic') ? 'brief-topic-error' : undefined}
          />
          {#if invalid('topic')}
            <p id="brief-topic-error" class="text-destructive text-xs">
              {m.ai_brief_field_topic({ max: String(limits.topicLength) })}
            </p>
          {/if}
        </div>

        <div class="grid gap-1.5">
          <Label for="brief-locale">{m.ai_writing_language()}</Label>
          <select
            id="brief-locale"
            name="locale"
            class="{selectClass} w-48"
            bind:value={locale}
            aria-invalid={invalid('locale') || undefined}
          >
            {#each languages.includes(brief.locale) ? languages : [brief.locale, ...languages] as code (code)}
              <option value={code}>{code}</option>
            {/each}
          </select>
          {#if invalid('locale')}
            <p class="text-destructive text-xs">{m.ai_brief_field_locale()}</p>
          {/if}
        </div>

        {#each [{ name: 'keywords', label: m.ai_brief_keywords(), hint: m.ai_brief_keywords_hint(), value: brief.keywords }, { name: 'intent', label: m.ai_brief_intent(), hint: m.ai_brief_intent_hint(), value: brief.intent }, { name: 'audience', label: m.ai_brief_audience(), hint: m.ai_brief_audience_hint(), value: brief.audience }] as note (note.name)}
          <div class="grid gap-1.5">
            <Label for="brief-{note.name}">{note.label}</Label>
            <textarea
              id="brief-{note.name}"
              name={note.name}
              rows="2"
              maxlength={limits.noteLength}
              class="{textareaClass} min-h-0"
              value={note.value}
              aria-invalid={invalid(note.name) || undefined}></textarea>
            <p
              class={['text-xs', invalid(note.name) ? 'text-destructive' : 'text-muted-foreground']}
            >
              {note.hint}
              {m.ai_brief_note_limit({ max: String(limits.noteLength) })}
            </p>
          </div>
        {/each}

        {#if catalog && (canPick || catalogItems.length > 0)}
          <div class="grid gap-1.5">
            <ItemPicker
              id="brief-items"
              label={m.ai_brief_items()}
              hint={m.ai_brief_items_hint({ max: String(limits.catalogItems) })}
              empty={m.ai_brief_items_empty()}
              value={catalogItems}
              bind:known={items}
              {locale}
              max={limits.catalogItems}
              invalid={invalid('catalogItems')}
              onchange={(ids) => {
                catalogItems = ids;
                dirty = true;
              }}
            />
            {#if invalid('catalogItems')}
              <p class="text-destructive text-xs">
                {m.ai_brief_field_items({ max: String(limits.catalogItems) })}
              </p>
            {/if}
          </div>
        {/if}

        <div class="grid gap-3">
          <div>
            <h3 class="text-sm font-medium">{m.ai_brief_links()}</h3>
            <p
              class={[
                'mt-1 text-xs',
                invalid('links') ? 'text-destructive' : 'text-muted-foreground',
              ]}
            >
              {invalid('links')
                ? m.ai_brief_field_links({ max: String(limits.links) })
                : m.ai_brief_links_hint({ max: String(limits.links) })}
            </p>
          </div>
          {#if canPick || linkPosts.length > 0}
            <PostPicker
              id="brief-posts"
              value={linkPosts}
              bind:known={posts}
              {locale}
              categoryId={null}
              max={limits.links}
              invalid={() => invalid('linkPosts')}
              onchange={(ids) => {
                linkPosts = ids;
                dirty = true;
              }}
            />
          {/if}
          <div class="grid gap-1.5">
            <Label for="brief-link-lines">{m.ai_brief_link_lines()}</Label>
            <textarea
              id="brief-link-lines"
              name="linkLines"
              rows="3"
              class="{textareaClass} font-mono"
              value={brief.linkLines}
              aria-invalid={invalid('linkLines') || undefined}></textarea>
            <p
              class={[
                'text-xs',
                invalid('linkLines') ? 'text-destructive' : 'text-muted-foreground',
              ]}
            >
              {invalid('linkLines') ? m.ai_brief_field_link_lines() : m.ai_brief_link_lines_hint()}
            </p>
          </div>
        </div>
      </fieldset>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title>{m.ai_brief_outline()}</Card.Title>
      {#if editable}
        <Card.Description>
          {m.ai_brief_outline_hint({ max: String(limits.outlineLength) })}
        </Card.Description>
      {/if}
    </Card.Header>
    <Card.Content class="grid grid-cols-1 gap-3">
      <textarea
        id="brief-outline"
        name="outline"
        rows="14"
        maxlength={limits.outlineLength}
        class={textareaClass}
        aria-label={m.ai_brief_outline()}
        bind:value={outline}
        readonly={!editable || pending !== null}
        aria-invalid={invalid('outline') || undefined}></textarea>
      {#if invalid('outline')}
        <p class="text-destructive text-xs">
          {m.ai_brief_field_outline({ max: String(limits.outlineLength) })}
        </p>
      {/if}
      {#if editable}
        <div class="flex flex-wrap items-center gap-3">
          <Button
            type="submit"
            variant="outline"
            formaction="?/outline"
            disabled={pending !== null}
            data-confirm={outline.trim() === '' ? undefined : m.ai_brief_outline_replace_confirm()}
          >
            {outline.trim() === ''
              ? m.ai_brief_outline_generate()
              : m.ai_brief_outline_regenerate()}
          </Button>
          {#if pending === 'outline'}
            <p class="text-muted-foreground text-sm" role="status" data-testid="ai-outline-waiting">
              {m.ai_brief_outline_waiting()}
            </p>
          {/if}
        </div>
      {/if}
    </Card.Content>
  </Card.Root>

  {#if editable}
    <div class="action-bar" data-testid="ai-brief-actions">
      <Button type="submit" variant="outline" disabled={pending !== null}>
        {m.ai_brief_save()}
      </Button>
      {#if canGenerate}
        <Button
          type="submit"
          formaction="?/generate"
          disabled={pending !== null || outline.trim() === ''}
        >
          {brief.status === 'failed' ? m.ai_brief_retry() : m.ai_brief_generate()}
        </Button>
        <p class="text-muted-foreground min-w-0 flex-1 text-xs">{m.ai_brief_generate_hint()}</p>
      {:else}
        <p class="text-muted-foreground min-w-0 flex-1 text-xs">
          {m.ai_brief_generate_needs_posts()}
        </p>
      {/if}
    </div>
  {/if}
</form>
