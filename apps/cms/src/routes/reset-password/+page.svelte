<script lang="ts">
  import { enhance } from '$app/forms';
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { errorText } from '#lib/ui.ts';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const gone = $derived(data.email === null || form?.error === 'invalid');
  const problem = $derived(
    !form ? null : form.error === 'mismatch' ? m.reset_mismatch() : errorText(form.error),
  );
</script>

<svelte:head>
  <title>{m.reset_title()} · {m.app_name()}</title>
</svelte:head>

<main class="bg-muted/40 flex min-h-svh items-center justify-center p-6">
  <Card.Root class="w-full max-w-sm">
    <Card.Header>
      <Card.Title class="text-xl">{m.app_name()}</Card.Title>
      <Card.Description>{m.reset_title()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-4">
      {#if gone}
        <Alert.Root variant="destructive" role="status">
          <Alert.Description>{m.reset_invalid()}</Alert.Description>
        </Alert.Root>
        {#if data.canRequest}
          <a class="text-center text-sm underline" href="/forgot-password">{m.reset_again()}</a>
        {/if}
        <a class="text-muted-foreground text-center text-sm underline" href="/login">
          {m.forgot_back()}
        </a>
      {:else}
        {#if problem}
          <Alert.Root variant="destructive">
            <Alert.Description>{problem}</Alert.Description>
          </Alert.Root>
        {/if}
        <form method="POST" {@attach enhance()} class="grid gap-4">
          <p class="text-muted-foreground text-sm break-all">
            {m.reset_for({ email: data.email ?? '' })}
          </p>
          <!-- For password managers: which account the new password belongs to. -->
          <input type="hidden" autocomplete="username" value={data.email} />
          <div class="grid gap-2">
            <Label for="password">{m.reset_password()}</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autocomplete="new-password"
              minlength={12}
              required
            />
            <p class="text-muted-foreground text-xs">{m.reset_password_hint()}</p>
          </div>
          <div class="grid gap-2">
            <Label for="repeat">{m.reset_repeat()}</Label>
            <Input id="repeat" name="repeat" type="password" autocomplete="new-password" required />
          </div>
          <Button type="submit" class="w-full">{m.reset_submit()}</Button>
        </form>
      {/if}
    </Card.Content>
  </Card.Root>
</main>
