<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { localizedName, regionsReason } from '#lib/regions.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../settings/notice.svelte';
  import RegionForm from '../region-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'update'));
  const title = $derived(localizedName(data.region.name, data.primaryLanguage));
  const confirmDelete = (event: Event) => {
    confirmSubmit(event, m.regions_region_delete_confirm());
  };
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/regions" label={m.regions_title()} class="mb-2" />
<h1 class="mb-6 page-title">{title}</h1>
<Notice
  {form}
  arrived={data.created && 'create'}
  texts={{ create: m.regions_region_created() }}
  reasonText={regionsReason}
/>

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <RegionForm
        languages={data.languages}
        primary={data.primaryLanguage}
        values={data.region}
        invalid={bad}
      />
      <div class="flex gap-2">
        <Button type="submit">{m.save()}</Button>
        <Button
          type="submit"
          variant="destructive"
          formaction="?/delete"
          formnovalidate
          onclick={confirmDelete}
        >
          {m.regions_region_delete()}
        </Button>
      </div>
    </Card.Content>
  </Card.Root>
</form>
