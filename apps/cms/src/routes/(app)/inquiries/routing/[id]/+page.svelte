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
  const confirmDelete = (event: MouseEvent) => {
    if (!confirm(m.inquiries_routing_delete_confirm())) event.preventDefault();
  };
</script>

<svelte:head>
  <title>{m.inquiries_routing_rule()} · {m.app_name()}</title>
</svelte:head>

<a href="/inquiries/routing" class="text-muted-foreground mb-4 inline-block text-sm">
  ← {m.inquiries_nav_routing()}
</a>
<Notice {form} reasonText={inquiriesReason} />

<form method="POST" action="?/rule" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header><Card.Title>{m.inquiries_routing_rule()}</Card.Title></Card.Header>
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
