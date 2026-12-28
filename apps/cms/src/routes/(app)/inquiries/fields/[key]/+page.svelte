<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import FieldForm from '../field-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const confirmDelete = (event: MouseEvent) => {
    if (!confirm(m.inquiries_field_delete_confirm())) event.preventDefault();
  };
</script>

<svelte:head>
  <title>
    {data.field.label[data.primaryLanguage] ?? data.field.key} · {m.inquiries_nav_fields()} ·
    {m.app_name()}
  </title>
</svelte:head>

<a href="/inquiries/fields" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.inquiries_nav_fields()}
</a>
{#if data.created && !form}
  <Alert.Root class="mb-6 max-w-3xl" role="status">
    <Alert.Description>{m.inquiries_field_created()}</Alert.Description>
  </Alert.Root>
{/if}
<Notice {form} reasonText={inquiriesReason} />

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{data.field.label[data.primaryLanguage] ?? data.field.key}</Card.Title>
    </Card.Header>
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
