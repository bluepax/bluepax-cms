<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { seoErrorText } from '../../seo-text.ts';
  import CrawlerForm from '../crawler-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const crawler = $derived(data.crawler);
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmDelete(event: MouseEvent) {
    if (!confirm(m.seo_crawler_delete_confirm({ name: crawler.token }))) event.preventDefault();
  }
</script>

<svelte:head>
  <title>{crawler.token} · {m.seo_crawlers()} · {m.app_name()}</title>
</svelte:head>

<a href="/seo/crawlers" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.seo_crawlers()}
</a>
{#if result?.failed}
  <Alert.Root variant="destructive" class="mb-4 max-w-2xl" role="alert">
    <Alert.Description>{seoErrorText(result.error)}</Alert.Description>
  </Alert.Root>
{/if}

<div class="grid max-w-2xl gap-6">
  <form method="POST" action="?/save" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title class="font-mono">{crawler.token}</Card.Title>
        <Card.Description>{m.seo_crawler_edit_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        {#key crawler.id}
          <CrawlerForm
            values={{
              token: crawler.token,
              operator: crawler.operator,
              uaMatch: crawler.uaMatch ?? '',
              verifyMethod: crawler.verifyMethod,
              verifySource: crawler.verifySource ?? '',
              verifyDomains: crawler.verifyDomains,
              blocked: crawler.blocked,
              tracked: crawler.tracked,
            }}
            invalid={bad}
          />
        {/key}
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <form method="POST" action="?/delete" {@attach enhance()}>
    <Button type="submit" variant="destructive" onclick={confirmDelete}>
      {m.seo_crawler_delete()}
    </Button>
  </form>
</div>
