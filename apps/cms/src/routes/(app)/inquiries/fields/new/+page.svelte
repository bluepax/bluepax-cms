<script lang="ts">
  import { enhance } from '$app/forms';
  import BackLink from '#lib/components/back-link.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import FieldForm from '../field-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.inquiries_field_new()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/inquiries/fields" label={m.inquiries_nav_fields()} class="mb-2" />
<h1 class="mb-6 page-title">{m.inquiries_field_new()}</h1>
<Notice {form} reasonText={inquiriesReason} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <FieldForm
        languages={data.languages}
        primary={data.primaryLanguage}
        businessTypes={data.businessTypes}
        invalid={failedFields(form, 'create')}
      />
      <div><Button type="submit">{m.settings_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
