<script lang="ts">
  import { enhance } from '$app/forms';
  import CatalogUses from '#lib/components/catalog-uses.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import Notice from '../../../settings/notice.svelte';
  import CatalogNav from '../../catalog-nav.svelte';
  import { definitionError, nameIn } from '../definitions.ts';
  import TypeForm from '../type-form.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'update'));
  const title = $derived(nameIn(data.type.name, data.primaryLanguage));
  const confirmDelete = (event: Event) => {
    confirmSubmit(event, m.catalog_types_delete_confirm());
  };

  /** A new key moves addresses, also while the type is off; the admin confirms their number (docs/adr/0039, 0041). */
  interface Moves {
    failed?: string;
    error?: string;
    details?: { count?: number; moves?: { from: string; to: string }[] };
  }
  // Raw: compared by identity with `form`, which a deep $state proxy would never equal.
  let dismissed = $state.raw<unknown>(null);
  const confirmation = $derived.by(() => {
    const result = form as Moves | null;
    if (result?.failed !== 'update' || result.error !== 'confirm_required' || dismissed === form) {
      return null;
    }
    return { count: result.details?.count ?? 0, moves: result.details?.moves ?? [] };
  });
</script>

<svelte:head>
  <title>{title} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 page-title">{title}</h1>
<CatalogNav
  current="/catalog/types"
  items={data.catalogNav.items}
  categories={data.catalogNav.categories}
  manage={data.catalogNav.manage}
/>
<Notice
  {form}
  silent={confirmation !== null}
  arrived={data.created && 'create'}
  texts={{ create: m.catalog_types_created() }}
  errorText={(code) => definitionError(code, form)}
/>

<CatalogUses uses={data.uses} />

<form method="POST" action="?/update" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Content class="grid gap-4">
      <TypeForm
        languages={data.languages}
        primary={data.primaryLanguage}
        values={data.type}
        businessTypes={data.businessTypes}
        invalid={confirmation ? () => false : bad}
      />
      {#if confirmation}
        <Alert.Root role="alert">
          <Alert.Title>
            {m.catalog_types_key_confirm_title({ count: confirmation.count })}
          </Alert.Title>
          <Alert.Description class="grid gap-2">
            <p>{m.catalog_types_key_confirm_text()}</p>
            <ul class="grid gap-0.5 font-mono text-xs" dir="ltr">
              {#each confirmation.moves as move (move.from)}
                <li class="break-all">{move.from} → {move.to}</li>
              {/each}
            </ul>
            {#if confirmation.count > confirmation.moves.length}
              <p>
                {m.settings_routes_confirm_more({
                  count: confirmation.count - confirmation.moves.length,
                })}
              </p>
            {/if}
          </Alert.Description>
        </Alert.Root>
        <div class="flex flex-wrap gap-2">
          <Button type="submit" name="confirm" value={String(confirmation.count)}>
            {m.settings_routes_confirm()}
          </Button>
          <Button type="button" variant="outline" onclick={() => (dismissed = form)}>
            {m.settings_routes_cancel()}
          </Button>
        </div>
      {:else}
        <div class="flex gap-2">
          <Button type="submit">{m.save()}</Button>
          <Button
            type="submit"
            variant="destructive"
            formaction="?/delete"
            formnovalidate
            onclick={confirmDelete}
          >
            {m.catalog_types_delete()}
          </Button>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
</form>
