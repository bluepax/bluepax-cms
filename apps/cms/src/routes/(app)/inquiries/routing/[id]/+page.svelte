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
  import RuleForm from '../rule-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const confirmDelete = (event: MouseEvent) => {
    confirmSubmit(event, m.inquiries_routing_delete_confirm());
  };
</script>

<svelte:head>
  <title>{m.inquiries_routing_rule()} · {m.app_name()}</title>
</svelte:head>

<BackLink href="/inquiries/routing" label={m.inquiries_nav_routing()} class="mb-2" />
<h1 class="mb-6 page-title">{m.inquiries_routing_rule()}</h1>
<Notice {form} reasonText={inquiriesReason} />

<form method="POST" action="?/rule" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <RuleForm
        values={data.rule}
        options={data.options}
        businessTypes={data.businessTypes}
        fields={data.fields}
        primary={data.primaryLanguage}
        invalid={failedFields(form, 'rule')}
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
          {m.inquiries_routing_delete()}
        </Button>
      </div>
    </Card.Content>
  </Card.Root>
</form>
