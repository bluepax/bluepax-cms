<script lang="ts">
  // AI translation (chapter 14, "翻译"; docs/adr/0078): every translation record and where it
  // stands. Translations are asked for on the editors of posts, pages and catalog items.
  import { enhance } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import {
    aiResultMessage,
    contentHref,
    translationBusy,
    translationErrorText,
  } from '#lib/ai-content.ts';
  import AiTranslationStatus from '#lib/components/ai-translation-status.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { resultToast } from '#lib/toasts.svelte.ts';
  import { formatDate } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const typeText = {
    post: m.ai_translation_type_post,
    page: m.ai_translation_type_page,
    catalog_item: m.ai_translation_type_item,
  };
  const busy = $derived(data.records.some(translationBusy));

  $effect(() => {
    if (!busy) return;
    const timer = setInterval(() => void invalidate('ai:translations'), 3000);
    return () => clearInterval(timer);
  });

  resultToast(
    () => form,
    () => aiResultMessage(form),
  );
</script>

<svelte:head>
  <title>{m.ai_tab_translations()} · {m.nav_ai()} · {m.app_name()}</title>
</svelte:head>

<div class="grid max-w-5xl grid-cols-1 gap-6">
  {#if data.modelMissing}
    <p
      class="border-warning/40 bg-warning/10 rounded-md border p-3 text-sm"
      role="status"
      data-testid="ai-translations-model-missing"
    >
      {m.ai_translate_model_missing()}
      {#if data.can.manage}
        <a href="/ai" class="link">{m.ai_translate_model_missing_admin()}</a>
      {:else}
        {m.ai_writing_model_missing_ask()}
      {/if}
    </p>
  {/if}

  <Card.Root data-testid="ai-translations">
    <Card.Header>
      <Card.Title>{m.ai_translations_title()}</Card.Title>
      <Card.Description>
        {m.ai_translations_hint({ max: String(data.limit) })}
      </Card.Description>
    </Card.Header>
    <Card.Content class="grid grid-cols-1">
      {#if data.records.length === 0}
        <p class="text-muted-foreground text-sm" data-testid="ai-translations-empty">
          {m.ai_translations_empty()}
        </p>
      {:else}
        <div class="overflow-x-auto rounded-md border">
          <Table.Root>
            <Table.Header>
              <Table.Row>
                <Table.Head>{m.ai_translations_col_content()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_status()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_updated()}</Table.Head>
                <Table.Head class="whitespace-nowrap">{m.ai_writing_col_actions()}</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {#each data.records as record (record.id)}
                <Table.Row data-testid="ai-translation-record">
                  <Table.Cell class="max-w-80 min-w-40">
                    {#if record.mine}
                      <a
                        href={contentHref(
                          record.type,
                          record.entityId,
                          record.status === 'done' ? record.to : record.from,
                        )}
                        class="block truncate font-medium hover:underline"
                        dir="auto"
                      >
                        {record.title || '—'}
                      </a>
                    {:else}
                      <span class="block truncate font-medium" dir="auto">
                        {record.title || '—'}
                      </span>
                    {/if}
                    <span class="text-muted-foreground block text-xs whitespace-nowrap">
                      {typeText[record.type]()} ·
                      <span class="font-mono">{record.from} → {record.to}</span>
                    </span>
                  </Table.Cell>
                  <Table.Cell>
                    <div class="grid justify-items-start gap-0.5">
                      <AiTranslationStatus
                        status={record.status}
                        done={record.callsDone}
                        total={record.callsTotal}
                      />
                      {#if record.status === 'failed'}
                        <span class="text-muted-foreground max-w-56 min-w-40 text-xs break-words">
                          {translationErrorText(record.error)}
                        </span>
                      {:else if record.status === 'done'}
                        <span class="text-muted-foreground text-xs whitespace-nowrap">
                          {record.created
                            ? m.ai_translations_done_created()
                            : m.ai_translations_done_replaced()}
                        </span>
                      {/if}
                    </div>
                  </Table.Cell>
                  <Table.Cell class="whitespace-nowrap">
                    <span class="block">{formatDate(record.updatedAt)}</span>
                    <span class="text-muted-foreground block text-xs">
                      {record.requestedBy ?? '—'}
                    </span>
                  </Table.Cell>
                  <Table.Cell>
                    {#if record.mine}
                      <div class="flex gap-2">
                        {#if translationBusy(record)}
                          <form method="POST" action="?/cancel" {@attach enhance()}>
                            <input type="hidden" name="id" value={record.id} />
                            <Button
                              type="submit"
                              variant="outline"
                              size="sm"
                              aria-label={m.ai_translations_cancel_named({
                                title: record.title,
                                locale: record.to,
                              })}
                              data-confirm={m.ai_translate_cancel_confirm()}
                            >
                              {m.ai_translate_cancel()}
                            </Button>
                          </form>
                        {:else}
                          {#if record.status === 'failed' && record.error !== 'source_gone'}
                            <form method="POST" action="?/retry" {@attach enhance()}>
                              <input type="hidden" name="id" value={record.id} />
                              <!-- Whether the language has content by now is asked on the server. -->
                              <input type="hidden" name="overwrite" value="1" />
                              <Button
                                type="submit"
                                variant="outline"
                                size="sm"
                                aria-label={m.ai_translations_retry_named({
                                  title: record.title,
                                  locale: record.to,
                                })}
                                data-confirm={m.ai_translations_retry_confirm({
                                  locale: record.to,
                                })}
                              >
                                {m.ai_translate_retry()}
                              </Button>
                            </form>
                          {/if}
                          <form method="POST" action="?/remove" {@attach enhance()}>
                            <input type="hidden" name="id" value={record.id} />
                            <Button
                              type="submit"
                              variant="outline"
                              size="sm"
                              aria-label={m.ai_translations_remove_named({
                                title: record.title,
                                locale: record.to,
                              })}
                              data-confirm={m.ai_translations_remove_confirm()}
                            >
                              {m.ai_writing_remove()}
                            </Button>
                          </form>
                        {/if}
                      </div>
                    {/if}
                  </Table.Cell>
                </Table.Row>
              {/each}
            </Table.Body>
          </Table.Root>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
</div>
