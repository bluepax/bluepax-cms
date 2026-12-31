<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { enhance } from '$app/forms';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { mediaErrorText } from '#lib/media.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import LocalizedField from '../../settings/localized-field.svelte';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'defaults'));
  const badList = $derived(failedFields(form, 'lists'));
  const reason = $derived((form as { reason?: string } | null)?.reason);
</script>

<svelte:head>
  <title>{m.seo_defaults()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} />

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/defaults" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.seo_defaults()}</Card.Title>
        <Card.Description>{m.seo_defaults_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-6">
        <LocalizedField
          id="description"
          name="description"
          label={m.seo_defaults_description()}
          hint={m.seo_defaults_description_hint({ max: data.max })}
          languages={data.languages}
          values={data.defaults.description}
          multiline
          maxlength={data.max}
          invalid={bad}
        />
        <AiFill kind="seo" />
        <MediaPicker
          id="image"
          name="image"
          label={m.seo_defaults_image()}
          hint={m.seo_defaults_image_hint()}
          kind="image"
          value={data.image}
          invalid={bad('image')}
          error={bad('image') && reason ? mediaErrorText(reason) : null}
        />
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <form method="POST" action="?/lists" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.seo_lists()}</Card.Title>
        <Card.Description>{m.seo_lists_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-8">
        {#each data.lists as list (list.type)}
          <section class="grid gap-4" aria-labelledby="{list.type}-heading">
            <div class="grid gap-1">
              <h3 id="{list.type}-heading" class="font-medium">
                {list.type === 'postList' ? m.list_page_postList() : m.list_page_postCategoryList()}
              </h3>
              <p class="text-muted-foreground text-xs">
                {#if list.template}
                  <span class="font-mono" dir="ltr">{list.template}</span>
                {:else}
                  {m.seo_lists_off()}
                {/if}
              </p>
            </div>
            <LocalizedField
              id="{list.type}-title"
              name="{list.type}.title"
              label={m.seo_lists_title()}
              hint={m.seo_lists_title_hint()}
              languages={data.languages}
              values={list.title}
              placeholders={list.titles}
              maxlength={data.maxTitle}
              invalid={badList}
            />
            <LocalizedField
              id="{list.type}-description"
              name="{list.type}.description"
              label={m.seo_lists_description()}
              hint={m.seo_lists_description_hint({ max: data.max })}
              languages={data.languages}
              values={list.description}
              multiline
              maxlength={data.max}
              invalid={badList}
            />
          </section>
        {/each}
        <AiFill kind="seo" />
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
