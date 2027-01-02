<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { seoErrorText } from '../../seo-text.ts';
  import CrawlerForm from '../crawler-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const crawler = $derived(data.crawler);
  const result = $derived(form as { failed?: string; error?: string } | null);
  const bad = $derived(failedFields(form, 'save'));

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmDelete(event: MouseEvent) {
    confirmSubmit(event, m.seo_crawler_delete_confirm({ name: crawler.token }));
  }

  resultToast(
    () => form,
    () => (result?.failed ? { error: true, text: seoErrorText(result.error) } : null),
  );
</script>

<svelte:head>
  <title>{crawler.token} · {m.seo_crawlers()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/seo/crawlers" label={m.seo_crawlers()} class="mb-4" />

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
