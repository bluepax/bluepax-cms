<script lang="ts">
  // One kind of API token on "接入与 API" (docs/adr/0012, 0025): the list with revoking, the
  // token just issued (shown once) and the form to issue one.
  import { enhance, type SubmitFunction } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { formatDate, selectClass } from '#lib/ui.ts';
  import { confirmSubmit } from '#lib/confirm.svelte.ts';

  interface Token {
    id: string;
    name: string;
    prefix: string;
    scopes: string[];
    createdAt: Date;
    createdBy: string | null;
    expiresAt: Date | null;
    lastUsedAt: Date | null;
    status: 'active' | 'expired' | 'revoked';
  }

  let {
    title,
    hint,
    namePlaceholder,
    tokens,
    scopes,
    expiryDays,
    issued,
    issueAction,
    revokeAction,
    idPrefix = '',
    testId,
    invalid,
    scopeLabel,
    scopeHint = () => null,
    optInScopes = [],
  }: {
    title: string;
    hint: string;
    /** An example name for a new token. */
    namePlaceholder: string;
    tokens: Token[];
    scopes: string[];
    expiryDays: number[];
    /** The token this response issued, shown once. */
    issued: string | null;
    /** Form actions of the page. */
    issueAction: string;
    revokeAction: string;
    /** Keeps the form's element ids apart from another card's. */
    idPrefix?: string;
    testId: string;
    invalid: (field: string) => boolean;
    scopeLabel: (scope: string) => string;
    /** A line under a scope, e.g. that it gives out personal data. */
    scopeHint?: (scope: string) => string | null;
    /** Scopes left unticked in the form: they are picked on purpose (docs/adr/0049). */
    optInScopes?: string[];
  } = $props();

  const statusLabel = (status: string) =>
    status === 'active'
      ? m.api_token_active()
      : status === 'expired'
        ? m.api_token_expired()
        : m.api_token_revoked_status();

  // Stays on the page as it is: see the same function in +page.svelte.
  const inPlace: SubmitFunction =
    () =>
    ({ update }) =>
      update({ navigate: false });
  // On the button: `enhance` submits whatever a submit listener does.
  const confirmRevoke = (event: MouseEvent) => {
    confirmSubmit(event, m.api_token_revoke_confirm());
  };

  let copied = $state<string | null>(null);
  async function copy(value: string) {
    await navigator.clipboard.writeText(value);
    copied = value;
  }
</script>

<Card.Root>
  <Card.Header>
    <Card.Title>{title}</Card.Title>
    <Card.Description>{hint}</Card.Description>
  </Card.Header>
  <Card.Content class="grid gap-6">
    {#if issued}
      <Alert.Root role="status">
        <Alert.Title>{m.api_token_issued()}</Alert.Title>
        <Alert.Description class="grid gap-2">
          <code class="bg-muted rounded px-2 py-1 font-mono text-xs break-all" data-testid={testId}>
            {issued}
          </code>
          <span>{m.api_shown_once()}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="w-fit"
            onclick={() => copy(issued)}
          >
            {copied === issued ? m.api_copied() : m.api_copy()}
          </Button>
        </Alert.Description>
      </Alert.Root>
    {/if}

    {#if tokens.length === 0}
      <p class="text-muted-foreground text-sm">{m.api_tokens_none()}</p>
    {:else}
      <Table.Root>
        <Table.Header>
          <Table.Row>
            <Table.Head>{m.api_token_name()}</Table.Head>
            <Table.Head>{m.api_token_scopes()}</Table.Head>
            <Table.Head>{m.api_token_dates()}</Table.Head>
            <Table.Head>{m.api_token_status()}</Table.Head>
            <Table.Head></Table.Head>
          </Table.Row>
        </Table.Header>
        <Table.Body>
          {#each tokens as token (token.id)}
            <Table.Row>
              <Table.Cell>
                <div class="font-medium">{token.name}</div>
                <code class="text-muted-foreground font-mono text-xs">{token.prefix}…</code>
              </Table.Cell>
              <Table.Cell>
                <div class="flex flex-wrap gap-1">
                  {#each token.scopes as scope (scope)}
                    <Badge variant="outline" title={scope}>{scopeLabel(scope)}</Badge>
                  {/each}
                </div>
              </Table.Cell>
              <Table.Cell class="text-muted-foreground text-xs">
                <div>
                  {m.api_token_created({
                    date: formatDate(token.createdAt),
                    by: token.createdBy ?? '—',
                  })}
                </div>
                <div>
                  {token.lastUsedAt
                    ? m.api_token_last_used({ date: formatDate(token.lastUsedAt) })
                    : m.api_token_never_used()}
                </div>
                <div>
                  {token.expiresAt
                    ? m.api_token_expires({ date: formatDate(token.expiresAt) })
                    : m.api_token_no_expiry()}
                </div>
              </Table.Cell>
              <Table.Cell>
                <Badge variant={token.status === 'active' ? 'success' : 'neutral'}>
                  {statusLabel(token.status)}
                </Badge>
              </Table.Cell>
              <Table.Cell class="text-right">
                {#if token.status === 'active'}
                  <form method="POST" action="?/{revokeAction}" {@attach enhance(inPlace)}>
                    <input type="hidden" name="id" value={token.id} />
                    <Button type="submit" variant="outline" size="sm" onclick={confirmRevoke}>
                      {m.api_token_revoke()}
                    </Button>
                  </form>
                {/if}
              </Table.Cell>
            </Table.Row>
          {/each}
        </Table.Body>
      </Table.Root>
    {/if}

    <form
      method="POST"
      action="?/{issueAction}"
      {@attach enhance(inPlace)}
      class="grid gap-4 border-t pt-4"
    >
      <h3 class="text-sm font-medium">{m.api_token_new()}</h3>
      <div class="grid items-start gap-4 sm:grid-cols-[2fr_1fr]">
        <div class="grid gap-2">
          <Label for="{idPrefix}name">{m.api_token_name()}</Label>
          <Input
            id="{idPrefix}name"
            name="name"
            required
            maxlength={100}
            placeholder={namePlaceholder}
            aria-invalid={invalid('name')}
          />
        </div>
        <div class="grid gap-2">
          <Label for="{idPrefix}expiresInDays">{m.api_token_expiry()}</Label>
          <select id="{idPrefix}expiresInDays" name="expiresInDays" class={selectClass}>
            <option value="">{m.api_token_no_expiry()}</option>
            {#each expiryDays as days (days)}
              <option value={String(days)}>{m.api_token_days({ days })}</option>
            {/each}
          </select>
        </div>
      </div>
      <fieldset class="grid gap-2">
        <legend class="mb-1 text-sm font-medium">{m.api_token_scopes()}</legend>
        {#each scopes as scope (scope)}
          <label class="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="scopes"
              value={scope}
              class="mt-1"
              defaultChecked={!optInScopes.includes(scope)}
            />
            <span>
              {scopeLabel(scope)} <code class="text-muted-foreground text-xs">{scope}</code>
              {#if scopeHint(scope)}
                <span class="text-muted-foreground block text-xs">{scopeHint(scope)}</span>
              {/if}
            </span>
          </label>
        {/each}
        {#if invalid('scopes')}
          <p class="text-destructive text-xs">{m.api_token_scopes_required()}</p>
        {/if}
      </fieldset>
      <Button type="submit" class="w-fit">{m.api_token_issue()}</Button>
    </form>
  </Card.Content>
</Card.Root>
