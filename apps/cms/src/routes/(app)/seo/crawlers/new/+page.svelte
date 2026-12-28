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

  let { form }: PageProps = $props();
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));
</script>

<svelte:head>
  <title>{m.seo_crawler_add()} · {m.seo_crawlers()} · {m.app_name()}</title>
</svelte:head>

<a href="/seo/crawlers" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.seo_crawlers()}
</a>
{#if result?.failed}
  <Alert.Root variant="destructive" class="mb-4 max-w-2xl" role="alert">
    <Alert.Description>{seoErrorText(result.error)}</Alert.Description>
  </Alert.Root>
{/if}

<form method="POST" action="?/save" {@attach enhance(keepValues)} class="max-w-2xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.seo_crawler_add()}</Card.Title>
      <Card.Description>{m.seo_crawler_add_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <CrawlerForm
        values={{
          token: '',
          operator: '',
          uaMatch: '',
          verifyMethod: 'none',
          verifySource: '',
          verifyDomains: [],
          blocked: false,
          tracked: true,
        }}
        invalid={bad}
      />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
