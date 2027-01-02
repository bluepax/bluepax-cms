<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../../settings/notice.svelte';
  import FieldForm from '../field-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const confirmDelete = (event: MouseEvent) => {
    confirmSubmit(event, m.inquiries_field_delete_confirm());
  };
</script>

<svelte:head>
  <title>
    {data.field.label[data.primaryLanguage] ?? data.field.key} · {m.inquiries_nav_fields()} ·
    {m.app_name()}
  </title>
</svelte:head>

<BackLink href="/inquiries/fields" label={m.inquiries_nav_fields()} class="mb-2" />
<h1 class="mb-6 page-title">{data.field.label[data.primaryLanguage] ?? data.field.key}</h1>
<Notice
  {form}
  arrived={data.created && 'create'}
  texts={{ create: m.inquiries_field_created() }}
  reasonText={inquiriesReason}
/>

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      {#key data.field.key}
        <FieldForm
          languages={data.languages}
          primary={data.primaryLanguage}
          businessTypes={data.businessTypes}
          values={data.field}
          invalid={failedFields(form, 'update')}
        />
      {/key}
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
<form method="POST" action="?/delete" {@attach enhance()} class="mt-6 grid max-w-3xl gap-2">
  <div>
    <Button type="submit" variant="destructive" onclick={confirmDelete}>
      {m.inquiries_field_delete()}
    </Button>
  </div>
  <p class="text-muted-foreground text-xs">{m.inquiries_field_delete_hint()}</p>
</form>
