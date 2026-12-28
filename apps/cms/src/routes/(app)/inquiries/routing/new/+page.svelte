<script lang="ts">
  import { enhance } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../../settings/notice.svelte';
  import RuleForm from '../rule-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.inquiries_routing_new()} · {m.app_name()}</title>
</svelte:head>

<a href="/inquiries/routing" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.inquiries_nav_routing()}
</a>
<Notice {form} reasonText={inquiriesReason} />

<form method="POST" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.inquiries_routing_new()}</Card.Title></Card.Header>
    <Card.Content class="grid gap-4">
      <RuleForm
        options={data.options}
        businessTypes={data.businessTypes}
        fields={data.fields}
        primary={data.primaryLanguage}
        invalid={failedFields(form, 'rule')}
      />
      <div><Button type="submit">{m.settings_create()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
