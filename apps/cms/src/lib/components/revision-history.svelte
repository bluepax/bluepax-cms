<script lang="ts">
  // Version history of one language in the page and post editors (docs/adr/0020): the snapshot
  // kept at each publication, newest first, with a link to view it and a button that loads it
  // into the working copy. The live version only changes when the copy is published.
  import { enhance } from '$app/forms';
  import type { SubmitFunction } from '$app/forms';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate } from '#lib/ui.ts';

  interface Revision {
    id: string;
    publishedAt: Date | string;
    publishedBy: string | null;
    title: string;
    slug: string;
  }

  let {
    base,
    locale,
    revisions,
    live,
    version,
    sharedVersion,
    dir,
  }: {
    /** The editor's address, e.g. `/pages/<id>`. */
    base: string;
    locale: string;
    revisions: Revision[];
    /** Whether the language is published: the newest snapshot is then its latest publication. */
    live: boolean;
    /** Version of what the editor opened, so a rollback never overwrites newer changes. */
    version: string;
    sharedVersion?: string | undefined;
    dir: 'ltr' | 'rtl';
  } = $props();

  const confirmFirst: SubmitFunction = ({ cancel }) => {
    if (!confirm(m.revisions_rollback_confirm())) cancel();
  };
</script>

<section class="bg-card grid gap-3 rounded-lg border p-4" aria-labelledby="revisions-title">
  <div>
    <h2 id="revisions-title" class="text-base font-semibold">{m.revisions_title()}</h2>
    <p class="text-muted-foreground text-xs">{m.revisions_hint()}</p>
  </div>
  {#if revisions.length === 0}
    <p class="text-muted-foreground text-sm">{m.revisions_none()}</p>
  {:else}
    <div class="overflow-x-auto">
      <table class="w-full text-sm">
        <thead class="text-muted-foreground text-left text-xs">
          <tr>
            <th class="py-1 pe-3 font-medium">{m.revisions_published()}</th>
            <th class="py-1 pe-3 font-medium">{m.revisions_by()}</th>
            <th class="py-1 pe-3 font-medium">{m.revisions_version()}</th>
            <th class="py-1"><span class="sr-only">{m.revisions_view()}</span></th>
          </tr>
        </thead>
        <tbody>
          {#each revisions as revision, index (revision.id)}
            <tr class="border-t align-top">
              <td class="py-2 pe-3 whitespace-nowrap">
                {formatDate(revision.publishedAt)}
                {#if live && index === 0}
                  <span
                    class="ms-1 rounded bg-emerald-100 px-1.5 py-0.5 text-xs text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
                  >
                    {m.revisions_live()}
                  </span>
                {/if}
              </td>
              <td class="py-2 pe-3 whitespace-nowrap">{revision.publishedBy ?? '—'}</td>
              <td class="py-2 pe-3">
                <span {dir} lang={locale}>{revision.title}</span>
                <span class="text-muted-foreground block font-mono text-xs">{revision.slug}</span>
              </td>
              <td class="py-2">
                <div class="flex justify-end gap-2 whitespace-nowrap">
                  <Button
                    size="sm"
                    variant="outline"
                    href="{base}/revisions/{revision.id}?locale={encodeURIComponent(locale)}"
                  >
                    {m.revisions_view()}
                  </Button>
                  <form
                    method="POST"
                    action="{base}?/rollback&locale={encodeURIComponent(locale)}"
                    {@attach enhance(confirmFirst)}
                  >
                    <input type="hidden" name="locale" value={locale} />
                    <input type="hidden" name="revisionId" value={revision.id} />
                    <input type="hidden" name="version" value={version} />
                    {#if sharedVersion}
                      <input type="hidden" name="sharedVersion" value={sharedVersion} />
                    {/if}
                    <Button type="submit" size="sm" variant="outline">
                      {m.revisions_rollback()}
                    </Button>
                  </form>
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>
