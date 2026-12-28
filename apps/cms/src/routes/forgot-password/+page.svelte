<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>{m.forgot_title()} · {m.app_name()}</title>
</svelte:head>

<main class="bg-muted/40 flex min-h-svh items-center justify-center p-6">
  <Card.Root class="w-full max-w-sm">
    <Card.Header>
      <Card.Title class="text-xl">{m.app_name()}</Card.Title>
      <Card.Description>{m.forgot_title()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#if form?.sent}
        <Alert.Root role="status">
          <Alert.Description>
            {m.forgot_sent({ minutes: String(data.minutes), limit: String(data.limit) })}
          </Alert.Description>
        </Alert.Root>
      {:else}
        {#if form}
          <Alert.Root variant="destructive">
            <Alert.Description>
              {m.forgot_rate_limited({ minutes: String(form.minutes) })}
            </Alert.Description>
          </Alert.Root>
        {/if}
        <form method="POST" {@attach enhance()} class="grid gap-4">
          <p class="text-muted-foreground text-sm">{m.forgot_hint()}</p>
          <div class="grid gap-2">
            <Label for="email">{m.login_email()}</Label>
            <Input id="email" name="email" type="email" autocomplete="username" required />
          </div>
          <Button type="submit" class="w-full">{m.forgot_submit()}</Button>
        </form>
      {/if}
      <a class="text-muted-foreground text-center text-sm underline" href="/login">
        {m.forgot_back()}
      </a>
    </Card.Content>
  </Card.Root>
</main>
