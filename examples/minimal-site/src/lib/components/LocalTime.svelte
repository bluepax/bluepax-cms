<script lang="ts">
  import { formatDate, formatDateTime } from '#lib/format.ts';

  // UTC in the HTML; static/local-time.js writes it again in the visitor's time zone.
  let {
    iso,
    locale,
    time = false,
  }: {
    /** As the CMS delivers it: ISO 8601, UTC. */
    iso: string;
    locale: string;
    /** Show the time of day and the zone too. */
    time?: boolean;
  } = $props();
  const format = $derived(time ? formatDateTime : formatDate);
</script>

<time datetime={iso} lang={locale} data-local={time ? 'time' : 'date'}>{format(iso, locale)}</time>
