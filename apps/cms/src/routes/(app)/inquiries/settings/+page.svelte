<script lang="ts">
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import * as Table from '#lib/components/ui/table/index.js';
  import { inquiriesReason } from '#lib/inquiries.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import Notice from '../../settings/notice.svelte';
  import InquiriesNav from '../inquiries-nav.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'form'));
  const badTurnstile = $derived(failedFields(form, 'turnstile'));
  const contactMissing = $derived(bad('builtIn.email.required'));

  const names = {
    company: m.inquiries_company,
    email: m.inquiries_email,
    phone: m.inquiries_phone,
    country: m.inquiries_country,
    city: m.inquiries_city,
    businessType: m.inquiries_business_type,
  };
  type Name = keyof typeof names;
  let fields = $state(
    untrack(() => (Object.keys(names) as Name[]).map((name) => ({ name, ...data.builtIn[name] }))),
  );
</script>

<svelte:head>
  <title>{m.inquiries_nav_settings()} · {m.nav_inquiries()} · {m.app_name()}</title>
</svelte:head>

<h1 class="mb-4 text-2xl font-semibold">{m.inquiries_nav_settings()}</h1>
<InquiriesNav
  current="/inquiries/settings"
  view={data.inquiriesNav.view}
  manage={data.inquiriesNav.manage}
/>
<Notice {form} reasonText={inquiriesReason} texts={{ turnstile: m.inquiries_turnstile_saved() }} />

<div class="grid max-w-3xl gap-6">
  <form method="POST" action="?/form" {@attach enhance(keepValues)}>
    <Card.Root>
      <Card.Header>
        <Card.Title>{m.inquiries_built_in()}</Card.Title>
        <Card.Description>{m.inquiries_built_in_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-6">
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.Head>{m.inquiries_field()}</Table.Head>
              <Table.Head class="w-32">{m.inquiries_field_enabled()}</Table.Head>
              <Table.Head class="w-32">{m.inquiries_field_required()}</Table.Head>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {#each [m.inquiries_visitor_name(), m.inquiries_message()] as name (name)}
              <Table.Row>
                <Table.Cell>{name}</Table.Cell>
                <Table.Cell>
                  <input type="checkbox" checked disabled aria-label={name} />
                </Table.Cell>
                <Table.Cell>
                  <input type="checkbox" checked disabled aria-label={name} />
                </Table.Cell>
              </Table.Row>
            {/each}
            {#each fields as field (field.name)}
              {const name = $derived(names[field.name]())}
              <Table.Row>
                <Table.Cell>{name}</Table.Cell>
                <Table.Cell>
                  <input
                    type="checkbox"
                    name="{field.name}.enabled"
                    aria-label="{name}: {m.inquiries_field_enabled()}"
                    aria-invalid={bad(`builtIn.${field.name}.enabled`)}
                    bind:checked={field.enabled}
                  />
                </Table.Cell>
                <Table.Cell>
                  <input
                    type="checkbox"
                    name="{field.name}.required"
                    aria-label="{name}: {m.inquiries_field_required()}"
                    aria-invalid={bad(`builtIn.${field.name}.required`)}
                    disabled={!field.enabled}
                    bind:checked={field.required}
                  />
                </Table.Cell>
              </Table.Row>
            {/each}
          </Table.Body>
        </Table.Root>
        <p class={contactMissing ? 'text-destructive text-sm' : 'text-muted-foreground text-xs'}>
          {m.inquiries_built_in_contact()}
        </p>
        <fieldset class="grid gap-2">
          <legend class="mb-2 text-sm font-medium">{m.inquiries_rate_limit()}</legend>
          <div class="grid items-start gap-4 sm:grid-cols-2">
            <div class="grid gap-2">
              <Label for="rateMax">{m.inquiries_rate_limit_max()}</Label>
              <Input
                id="rateMax"
                name="rateLimit.max"
                type="number"
                min={1}
                max={1000}
                step={1}
                required
                value={data.rateLimit.max}
                aria-invalid={bad('rateLimit.max')}
              />
            </div>
            <div class="grid gap-2">
              <Label for="rateWindow">{m.inquiries_rate_limit_window()}</Label>
              <Input
                id="rateWindow"
                name="rateLimit.windowMinutes"
                type="number"
                min={1}
                max={1440}
                step={1}
                required
                value={data.rateLimit.windowMinutes}
                aria-invalid={bad('rateLimit.windowMinutes')}
              />
            </div>
          </div>
          <p class="text-muted-foreground text-xs">{m.inquiries_rate_limit_hint()}</p>
        </fieldset>
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>

  <form method="POST" action="?/turnstile" {@attach enhance()}>
    <Card.Root>
      <Card.Header>
        <Card.Title class="flex items-center gap-2">
          Cloudflare Turnstile
          {#if data.turnstile.siteKey && data.turnstile.hasSecret}
            <Badge variant="secondary">{m.inquiries_turnstile_on()}</Badge>
          {:else}
            <Badge variant="outline">{m.inquiries_turnstile_off()}</Badge>
          {/if}
        </Card.Title>
        <Card.Description>{m.inquiries_turnstile_hint()}</Card.Description>
      </Card.Header>
      <Card.Content class="grid gap-4">
        <div class="grid gap-2">
          <Label for="turnstileSiteKey">{m.inquiries_turnstile_site_key()}</Label>
          {#key data.turnstile.siteKey}
            <Input
              id="turnstileSiteKey"
              name="turnstileSiteKey"
              class="font-mono"
              maxlength={100}
              autocomplete="off"
              value={data.turnstile.siteKey}
              aria-invalid={badTurnstile('turnstileSiteKey')}
            />
          {/key}
          <p class="text-muted-foreground text-xs">{m.inquiries_turnstile_site_key_hint()}</p>
        </div>
        <div class="grid gap-2">
          <Label for="turnstileSecret">{m.inquiries_turnstile_secret()}</Label>
          <Input
            id="turnstileSecret"
            name="turnstileSecret"
            type="password"
            maxlength={200}
            autocomplete="off"
            placeholder={data.turnstile.hasSecret ? m.inquiries_turnstile_secret_set() : ''}
            aria-invalid={badTurnstile('turnstileSecret')}
          />
          <p class="text-muted-foreground text-xs">{m.inquiries_turnstile_secret_hint()}</p>
        </div>
        <div><Button type="submit">{m.save()}</Button></div>
      </Card.Content>
    </Card.Root>
  </form>
</div>
