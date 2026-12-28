<script lang="ts">
  import { enhance } from '$app/forms';
  import { invalidate } from '$app/navigation';
  import ArrowLeftIcon from '@lucide/svelte/icons/arrow-left';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { mediaErrorText } from '#lib/media.ts';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import OriginCheck from './origin-check.svelte';
  import Origin from './origin.svelte';
  import R2 from './r2.svelte';
  import Status from './status.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  /**
   * How often the status is reloaded while the mirror has work waiting, a verification or an
   * origin check runs.
   */
  const REFRESH_MS = 3_000;
  $effect(() => {
    const { active, stats } = data.mirror;
    const backfilling = !!stats.backfill && !stats.backfill.completedAt && stats.failed === 0;
    const verifying = ['queued', 'running'].includes(data.verification.latest?.status ?? '');
    const checking = ['queued', 'running'].includes(data.originCheck.latest?.status ?? '');
    const syncing = active && (stats.pending > 0 || backfilling);
    if (!syncing && !verifying && !checking) return;
    const timer = setInterval(() => void invalidate('app:storage'), REFRESH_MS);
    return () => clearInterval(timer);
  });
  const bad = $derived(failedFields(form, 'save'));
  const limits = [
    { name: 'image', label: m.media_limit_image() },
    { name: 'document', label: m.media_limit_document() },
    { name: 'video', label: m.media_limit_video() },
  ] as const;
</script>

<svelte:head>
  <title>{m.media_storage()} · {m.app_name()}</title>
</svelte:head>

<a
  href="/media"
  class="text-muted-foreground hover:text-foreground mb-4 inline-flex items-center gap-1 text-sm"
>
  <ArrowLeftIcon class="size-4" />
  {m.nav_media()}
</a>
<h1 class="mb-6 text-2xl font-semibold">{m.media_storage()}</h1>

<Notice
  {form}
  texts={{
    r2Save: m.media_r2_saved(),
    r2Test: m.media_r2_tested(),
    r2Remove: m.media_r2_removed(),
    mirrorEnable: m.media_mirror_enabled(),
    mirrorDisable: m.media_mirror_disabled(),
    mirrorRetry: m.media_storage_retried(),
    originR2: m.media_origin_switched_r2(),
    originLocal: m.media_origin_switched_local(),
    verifyStart: m.media_verify_started(),
    checkStart: m.media_check_started(),
  }}
  errorText={(code) => mediaErrorText(code)}
/>

<div class="grid max-w-3xl gap-6">
  <Status
    mirror={data.mirror}
    verification={data.verification}
    failuresShown={data.failuresShown}
    timeZone={data.timeZone}
  />

  <Origin
    origin={data.origin}
    stats={data.mirror.stats}
    verified={data.verification.finished}
    timeZone={data.timeZone}
  />

  <OriginCheck
    check={data.originCheck}
    currentOrigin={data.origin.origin}
    {form}
    timeZone={data.timeZone}
  />

  <R2
    r2={data.r2}
    mirror={data.mirror}
    origin={data.origin.origin}
    endpoint={data.r2Endpoint}
    timeZone={data.timeZone}
    {form}
  />

  <form method="POST" action="?/save" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.media_cache_and_limits()}</Card.Title>
        <Card.Description>{m.media_cache_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <div class="grid max-w-56 gap-2">
          <Label for="cacheDays">{m.media_cache_days()}</Label>
          <Input
            id="cacheDays"
            name="cacheDays"
            type="number"
            min={1}
            max={3650}
            required
            value={data.config.cacheDays}
            aria-invalid={bad('cacheDays')}
          />
        </div>
        <fieldset class="grid gap-2">
          <legend class="mb-2 text-sm font-medium">{m.media_limits()}</legend>
          <div class="grid gap-4 sm:grid-cols-3">
            {#each limits as limit (limit.name)}
              <div class="grid gap-2">
                <Label for="limit-{limit.name}">{limit.label}</Label>
                <Input
                  id="limit-{limit.name}"
                  name={limit.name}
                  type="number"
                  min={1}
                  max={1024}
                  required
                  value={data.config.uploadLimitsMb[limit.name]}
                  aria-invalid={bad(`uploadLimitsMb.${limit.name}`)}
                />
              </div>
            {/each}
          </div>
          <p class="text-muted-foreground text-xs">{m.media_limits_hint()}</p>
        </fieldset>
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
