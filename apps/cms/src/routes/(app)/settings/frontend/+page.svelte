<script lang="ts">
  import {
    isListRoute,
    ROUTE_KIND_RULES,
    ROUTE_KINDS,
    routePath,
    routeTemplateIssues,
    type RouteKind,
    type RouteTemplateIssue,
    type RouteTemplates,
  } from '@bluepax/presets/routes';
  import { enhance } from '$app/forms';
  import ResultDetails from '#lib/components/result-details.svelte';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues, textareaClass } from '#lib/ui.ts';
  import Notice from '../notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  interface InUse {
    locale: string;
    slug: string;
    title: string;
  }
  interface Result {
    failed?: string;
    reason?: string;
    details?: {
      pages?: (InUse & { pageId: string })[];
      posts?: (InUse & { postId: string })[];
      count?: number;
      changes?: { from: string; to: string }[];
      /** `catalog_type_key`: the catalog type keys the slugs or fixed segments collide with. */
      keys?: string[];
    };
  }
  const result = $derived(form as Result | null);

  const invalid = $derived(failedFields(form, 'frontend'));
  const invalidRoute = $derived(failedFields(form, 'routes'));

  /** Pages and posts whose slug was to become reserved (a reserved slug or a fixed segment). */
  const inUse = $derived.by(() => {
    if (result?.reason !== 'slug_in_use') return [];
    return [
      ...(result.details?.pages ?? []).map((p) => ({
        ...p,
        href: `/pages/${p.pageId}`,
        key: `page:${p.pageId}:${p.locale}`,
      })),
      ...(result.details?.posts ?? []).map((p) => ({
        ...p,
        href: `/posts/${p.postId}`,
        key: `post:${p.postId}:${p.locale}`,
      })),
    ];
  });

  // Route templates as typed, checked while typing with the same rules as the server. Saved
  // values come back with the reloaded data.
  let routes: Record<RouteKind, string> = $derived({ ...data.frontend.routes });
  const trimmed = (values: Record<RouteKind, string>) =>
    Object.fromEntries(
      Object.entries(values).map(([kind, value]) => [kind, value.trim()]),
    ) as RouteTemplates;
  const issues = $derived(routeTemplateIssues(trimmed(routes)));
  const issueOf = (kind: RouteKind) => issues.find((i) => i.kind === kind);

  const LABELS: Record<RouteKind, () => string> = {
    home: m.settings_routes_home,
    page: m.settings_routes_page,
    post: m.settings_routes_post,
    postList: m.settings_routes_postList,
    postCategory: m.settings_routes_postCategory,
    postCategoryList: m.settings_routes_postCategoryList,
    tag: m.settings_routes_tag,
    author: m.settings_routes_author,
    catalogType: m.settings_routes_catalogType,
    catalogCategory: m.settings_routes_catalogCategory,
    catalogItem: m.settings_routes_catalogItem,
  };
  const SAMPLE_SLUGS: Record<RouteKind, string> = {
    home: '',
    page: 'about',
    post: 'hello-world',
    postList: '',
    postCategory: 'news',
    postCategoryList: '',
    tag: 'tips',
    author: 'alex',
    catalogType: '',
    catalogCategory: '',
    catalogItem: 'a100',
  };
  const placeholders = {
    locale: '{locale}',
    slug: '{slug}',
    type: '{type}',
    category: '{category}',
  };
  const placeholdersOf = (kind: RouteKind) => ROUTE_KIND_RULES[kind].placeholders.join(', ');

  function note(kind: RouteKind): string {
    switch (kind) {
      case 'home':
        return m.settings_routes_home_note(placeholders);
      case 'postList':
        return m.settings_routes_postList_note(placeholders);
      case 'postCategoryList':
        return m.settings_routes_postCategoryList_note(placeholders);
      case 'author':
        return m.settings_routes_author_note(placeholders);
      case 'catalogType':
        return m.settings_routes_catalogType_note(placeholders);
      case 'catalogCategory':
        return m.settings_routes_catalogCategory_note(placeholders);
      case 'catalogItem':
        return m.settings_routes_catalogItem_note(placeholders);
      default:
        return m.settings_routes_slug_note(placeholders);
    }
  }

  function issueText(issue: RouteTemplateIssue): string {
    switch (issue.code) {
      case 'format':
        return m.settings_routes_issue_format({ example: '/{locale}/blog/{slug}' });
      case 'segment':
        return m.settings_routes_issue_segment({ placeholders: placeholdersOf(issue.kind) });
      case 'locale_first':
        return m.settings_routes_issue_locale_first({ prefix: '/{locale}' });
      case 'placeholders':
        return m.settings_routes_issue_placeholders({ placeholders: placeholdersOf(issue.kind) });
      case 'overlap':
        return m.settings_routes_issue_overlap({
          other: issue.other ? LABELS[issue.other]() : '',
          example: issue.example ?? '',
        });
    }
  }

  /** A list page may have no template: the frontend does not have the page then. */
  const switchedOff = (kind: RouteKind) => isListRoute(kind) && routes[kind].trim() === '';

  const example = (kind: RouteKind) =>
    data.frontend.baseUrl +
    routePath(routes[kind], {
      locale: data.primary,
      slug: SAMPLE_SLUGS[kind],
      type: data.sampleType,
      category: 'pumps',
    });

  /** Catalog type keys that a reserved slug or a fixed segment was to take. */
  const typeKeys = $derived(
    result?.reason === 'catalog_type_key' ? (result.details?.keys ?? []) : [],
  );

  /** Why slugs or segments were refused; the page lists what they collide with. */
  const refusal = $derived.by(() => {
    const forRoutes = result?.failed === 'routes';
    if (inUse.length > 0) {
      return forRoutes ? m.settings_routes_slug_in_use() : m.settings_frontend_slug_in_use();
    }
    if (typeKeys.length > 0) {
      return forRoutes ? m.settings_routes_type_key() : m.settings_frontend_type_key();
    }
    return null;
  });

  /** Published addresses the change moves; the admin confirms their number. */
  // Raw: compared by identity with `form`, which a deep $state proxy would never equal.
  let dismissed = $state.raw<unknown>(null);
  const confirmation = $derived(
    result?.failed === 'routes' && result.reason === 'confirm_required' && dismissed !== form
      ? { count: result.details?.count ?? 0, changes: result.details?.changes ?? [] }
      : null,
  );
  function discard() {
    routes = { ...data.frontend.routes };
    dismissed = form;
  }
</script>

<svelte:head>
  <title>{m.settings_frontend()} · {m.app_name()}</title>
</svelte:head>

<Notice
  {form}
  silent={result?.reason === 'confirm_required'}
  texts={{ routes: m.settings_routes_saved() }}
  reasonText={() => refusal ?? undefined}
  details={refusal !== null}
/>

{#if inUse.length > 0}
  <ResultDetails title={refusal ?? ''} class="mb-6 max-w-3xl">
    <ul class="list-disc ps-5">
      {#each inUse as item (item.key)}
        <li>
          <a href="{item.href}?locale={encodeURIComponent(item.locale)}" class="underline">
            {item.title}
          </a>
          <span class="font-mono text-xs">· {item.locale} · {item.slug}</span>
        </li>
      {/each}
    </ul>
  </ResultDetails>
{/if}

{#if typeKeys.length > 0}
  <ResultDetails title={refusal ?? ''} class="mb-6 max-w-3xl">
    <p class="font-mono text-xs" dir="ltr">{typeKeys.join(', ')}</p>
  </ResultDetails>
{/if}

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/routes" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.settings_routes()}</Card.Title>
        <Card.Description>{m.settings_routes_hint(placeholders)}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-5">
        <div class="grid gap-1">
          <span class="text-sm font-medium">{m.settings_frontend_base_url()}</span>
          <p class="font-mono text-sm" dir="ltr">{data.frontend.baseUrl}</p>
        </div>
        {#each ROUTE_KINDS as kind (kind)}
          {const issue = $derived(issueOf(kind))}
          <div class="grid gap-1.5">
            <Label for="route-{kind}">{LABELS[kind]()}</Label>
            <Input
              id="route-{kind}"
              name={kind}
              class="font-mono"
              dir="ltr"
              autocomplete="off"
              spellcheck={false}
              placeholder={isListRoute(kind) ? undefined : data.defaults[kind]}
              aria-invalid={Boolean(issue) || invalidRoute(`routes.${kind}`)}
              aria-describedby="route-{kind}-note"
              value={routes[kind]}
              oninput={(event) => (routes = { ...routes, [kind]: event.currentTarget.value })}
            />
            <p id="route-{kind}-note" class="text-muted-foreground text-xs">
              {note(kind)}
              {#if routes[kind].trim() !== data.defaults[kind]}
                {m.settings_routes_default({ template: data.defaults[kind] })}
              {/if}
            </p>
            {#if issue}
              <p class="text-destructive text-xs" role="alert">{issueText(issue)}</p>
            {:else if invalidRoute(`routes.${kind}`) && result?.reason === 'slug_in_use'}
              <p class="text-destructive text-xs" role="alert">
                {m.settings_routes_issue_in_use()}
              </p>
            {:else if invalidRoute(`routes.${kind}`) && result?.reason === 'catalog_type_key'}
              <p class="text-destructive text-xs" role="alert">
                {m.settings_routes_issue_type_key()}
              </p>
            {:else if switchedOff(kind)}
              <p class="text-muted-foreground text-xs">{m.settings_routes_off()}</p>
            {:else}
              <p class="text-muted-foreground font-mono text-xs break-all" dir="ltr">
                {m.settings_routes_example({ url: example(kind) })}
              </p>
            {/if}
          </div>
        {/each}

        {#if confirmation}
          <Alert.Root role="alert">
            <Alert.Title>
              {m.settings_routes_confirm_title({ count: confirmation.count })}
            </Alert.Title>
            <Alert.Description class="grid gap-2">
              <p>{m.settings_routes_confirm_text()}</p>
              <ul class="grid gap-0.5 font-mono text-xs" dir="ltr">
                {#each confirmation.changes as change (change.from)}
                  <li class="break-all">{change.from} → {change.to}</li>
                {/each}
              </ul>
              {#if confirmation.count > confirmation.changes.length}
                <p>
                  {m.settings_routes_confirm_more({
                    count: confirmation.count - confirmation.changes.length,
                  })}
                </p>
              {/if}
            </Alert.Description>
          </Alert.Root>
          <div class="flex flex-wrap gap-2">
            <Button type="submit" name="confirm" value={String(confirmation.count)}>
              {m.settings_routes_confirm()}
            </Button>
            <Button type="button" variant="outline" onclick={discard}>
              {m.settings_routes_cancel()}
            </Button>
          </div>
        {:else}
          <div><Button type="submit" disabled={issues.length > 0}>{m.save()}</Button></div>
        {/if}
      </Card.Content>
    </Card.Root>
  </form>

  <form method="POST" action="?/reserved" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.settings_frontend_reserved()}</Card.Title>
        <Card.Description>{m.settings_frontend_reserved_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <div class="grid gap-2">
          <Label for="reservedSlugs" class="sr-only">{m.settings_frontend_reserved()}</Label>
          <textarea
            id="reservedSlugs"
            name="reservedSlugs"
            class="{textareaClass} min-h-32 font-mono"
            dir="ltr"
            aria-invalid={invalid('reservedSlugs')}
            value={data.frontend.reservedSlugs.join('\n')}></textarea>
        </div>
        <div class="grid gap-2">
          <span class="text-sm font-medium">{m.settings_frontend_route_segments()}</span>
          <p class="font-mono text-sm" dir="ltr">{data.routeSegments.join(', ')}</p>
          <p class="text-muted-foreground text-xs">{m.settings_frontend_route_segments_hint()}</p>
        </div>
        {#if data.typeKeys.length > 0}
          <div class="grid gap-2">
            <span class="text-sm font-medium">{m.settings_frontend_type_keys()}</span>
            <p class="font-mono text-sm" dir="ltr">{data.typeKeys.join(', ')}</p>
            <p class="text-muted-foreground text-xs">{m.settings_frontend_type_keys_hint()}</p>
          </div>
        {/if}
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
