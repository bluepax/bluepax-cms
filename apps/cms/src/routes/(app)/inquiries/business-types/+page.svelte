<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import ChoiceRows from '../choice-rows.svelte';
  import InquiriesNav from '../inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'businessTypes'));
</script>

<svelte:head>
  <title>{m.inquiries_nav_business_types()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 page-title">{m.inquiries_nav_business_types()}</h1>
<InquiriesNav
  current="/inquiries/business-types"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>
<Notice
  {form}
  reasonText={(reason, details) =>
    reason === 'changed_since'
      ? m.inquiries_types_changed_since()
      : inquiriesReason(reason, details)}
/>

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <input type="hidden" name="seen" value={data.seen} />
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.inquiries_nav_business_types()}</Card.Title>
      <Card.Description>{m.inquiries_types_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      <!-- New rows with every stored list, so they always belong to `seen`. -->
      {#key data.seen}
        <ChoiceRows
          name="type"
          items={data.businessTypes.map((type) => ({ ...type, label: type.name }))}
          languages={data.languages}
          primary={data.primaryLanguage}
          max={50}
          keyPlaceholder="parts"
          addLabel={m.inquiries_types_add()}
          emptyText={m.inquiries_types_none()}
          invalid={(field) => bad(`businessTypes.${field.replace('.label', '.name')}`)}
        />
      {/key}
      <p class="text-muted-foreground text-xs">{m.inquiries_key_hint()}</p>
      <AiFill kind="inquiries" />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
