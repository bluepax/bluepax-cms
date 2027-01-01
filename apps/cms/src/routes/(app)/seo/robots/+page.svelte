<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues, textareaClass } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'robots'));
  // svelte-ignore state_referenced_locally
  let index = $state(data.robots.index);
</script>

<svelte:head>
  <title>{m.seo_robots_txt()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} />

<div class="grid max-w-5xl grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
  <form method="POST" action="?/robots" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.seo_robots_txt()}</Card.Title>
        <Card.Description>{m.seo_robots_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-6">
        <label class="flex items-start gap-2 text-sm">
          <input type="checkbox" name="index" class="mt-0.5" bind:checked={index} />
          <span>
            <span class="font-medium">{m.seo_robots_site_index()}</span>
            <span class="text-muted-foreground block text-xs">
              {m.seo_robots_site_index_hint()}
            </span>
          </span>
        </label>
        {#if !index}
          <p class="text-destructive text-sm" role="alert">{m.seo_robots_noindex_warning()}</p>
        {/if}
        <!-- Never disabled: a browser leaves disabled ticks out of the form, which saves as none. -->
        <fieldset class="grid gap-2">
          <legend class="mb-1 text-sm font-medium">{m.seo_robots_ai()}</legend>
          <p class="text-muted-foreground text-xs">
            {m.seo_robots_ai_hint()}
            <a href="/seo/crawlers" class="link">{m.seo_crawlers()}</a>
          </p>
          <div class="grid gap-1 sm:grid-cols-2">
            {#each data.crawlers as crawler (crawler)}
              <label class="flex items-center gap-2 font-mono text-xs">
                <input
                  type="checkbox"
                  name="blockedAiCrawlers"
                  value={crawler}
                  checked={data.robots.blockedAiCrawlers.includes(crawler)}
                />
                {crawler}
              </label>
            {/each}
          </div>
        </fieldset>
        <div class="grid gap-2">
          <Label for="extra">{m.seo_robots_extra()}</Label>
          <textarea
            id="extra"
            name="extra"
            class="{textareaClass} min-h-28 font-mono text-xs"
            maxlength={data.max}
            placeholder="User-agent: *&#10;Disallow: /search"
            aria-invalid={bad('extra')}
            value={data.robots.extra}></textarea>
          <p class="text-muted-foreground text-xs">{m.seo_robots_extra_hint()}</p>
        </div>
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
  <Card.Root class="content-start">
    <Card.Header>
      <Card.Title class="font-mono">robots.txt</Card.Title>
      <Card.Description>{m.seo_robots_preview()}</Card.Description>
    </Card.Header>
    <Card.Content>
      <pre
        class="bg-muted overflow-auto rounded p-3 font-mono text-xs whitespace-pre-wrap">{data.preview}</pre>
    </Card.Content>
  </Card.Root>
</div>
