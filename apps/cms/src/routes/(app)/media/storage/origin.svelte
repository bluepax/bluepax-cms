<script lang="ts">
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { MirrorStats } from '#lib/server/modules/media/mirror.ts';
  import type { OriginView } from '#lib/server/modules/media/origin.ts';
  import type { VerificationView } from '#lib/server/modules/media/verification.ts';
  import { formatDateIn } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';
  import { verifySummary } from './verify-texts.ts';

  // "分发源" of chapter 10 (docs/adr/0030): where media URLs point, switching between this server
  // and R2 (R2 once the mirror's backfill is complete), and the last full verification.
  let {
    origin,
    stats,
    verified,
    timeZone,
  }: {
    origin: OriginView;
    stats: MirrorStats;
    /** The latest finished full verification. */
    verified: VerificationView | null;
    timeZone: string;
  } = $props();

  const onR2 = $derived(origin.origin === 'r2');
  const blocked = $derived(
    origin.blocked === 'mirror_off'
      ? m.media_origin_blocked_mirror_off()
      : origin.blocked === 'paused'
        ? m.media_origin_blocked_paused()
        : origin.blocked === 'backfilling'
          ? m.media_origin_blocked_backfilling()
          : null,
  );

  // On the button: `enhance` submits whatever a submit listener does.
  function confirmSwitch(event: MouseEvent) {
    const text = onR2 ? m.media_origin_confirm_local() : m.media_origin_confirm_r2();
    confirmSubmit(event, text);
  }
</script>

<Card.Root data-testid="origin">
  <Card.Header>
    <Card.Title class="flex items-center gap-2">
      {m.media_origin()}
      {#if onR2}
        <Badge variant="success" data-testid="origin-state">{m.media_origin_r2()}</Badge>
      {:else}
        <Badge variant="neutral" data-testid="origin-state">{m.media_origin_local()}</Badge>
      {/if}
    </Card.Title>
    <Card.Description>{m.media_origin_hint()}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-3 text-sm">
    <div class="flex flex-wrap items-center gap-3">
      {#if onR2}
        <form method="POST" action="?/originLocal" {@attach enhance()}>
          <Button type="submit" variant="outline" onclick={confirmSwitch}>
            {m.media_origin_to_local()}
          </Button>
        </form>
      {:else}
        <form method="POST" action="?/originR2" {@attach enhance()}>
          <Button type="submit" disabled={!!blocked} onclick={confirmSwitch}>
            {m.media_origin_to_r2()}
          </Button>
        </form>
      {/if}
      {#if blocked}
        <p class="text-muted-foreground text-xs" data-testid="origin-blocked">{blocked}</p>
      {/if}
    </div>

    {#if onR2 && stats.failed > 0}
      <p class="text-warning-text" data-testid="origin-failed">
        {m.media_origin_failed({ count: String(stats.failed) })}
      </p>
    {/if}
    <p class="text-muted-foreground text-xs">{m.media_origin_fallback()}</p>

    <p class="text-muted-foreground text-xs" data-testid="origin-verified">
      {#if verified?.finishedAt}
        {m.media_origin_verified({
          time: formatDateIn(verified.finishedAt, timeZone),
          result: verifySummary(verified),
        })}
      {:else}
        {m.media_origin_never_verified()}
      {/if}
    </p>
  </Card.Content>
</Card.Root>
