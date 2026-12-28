<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { regionsReason } from '#lib/regions.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import RegionForm from '../region-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'create'));
</script>

<svelte:head>
  <title>{m.regions_region_new()} · {m.app_name()}</title>
</svelte:head>

<a href="/regions" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.regions_title()}
</a>
<Notice {form} reasonText={regionsReason} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.regions_region_new()}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <RegionForm languages={data.languages} primary={data.primaryLanguage} invalid={bad} />
      <div><Button type="submit">{m.settings_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
