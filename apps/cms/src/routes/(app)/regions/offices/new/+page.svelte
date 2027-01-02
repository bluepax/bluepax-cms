<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { regionsReason } from '#lib/regions.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import OfficeForm from '../../office-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'create'));
</script>

<svelte:head>
  <title>{m.regions_office_new()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/regions" label={m.regions_title()} class="mb-2" />
<h1 class="mb-6 page-title">{m.regions_office_new()}</h1>
<Notice {form} reasonText={regionsReason} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <OfficeForm
        languages={data.languages}
        primary={data.primaryLanguage}
        regions={data.regions}
        relationTypes={data.relationTypes}
        regionId={data.regionId}
        invalid={bad}
      />
      <div><Button type="submit">{m.settings_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
