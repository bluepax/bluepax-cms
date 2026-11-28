<script lang="ts">
  import { page } from '$app/state';
  import ErrorNotice from '#lib/components/error-notice.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // Errors outside the admin shell: on the login and setup pages, or when the admin shell
  // itself could not load (e.g. the database is down). Without a session it leads to the login
  // page; anonymous visitors of admin addresses are sent there by the guard before any error.
  const signedIn = $derived(page.data['signedIn'] === true);
</script>

<main class="bg-muted/40 flex min-h-svh items-center justify-center p-6">
  <Card.Root class="w-full max-w-lg">
    <Card.Content class="py-2">
      <ErrorNotice status={page.status} message={page.error?.message}>
        {#if signedIn}
          <Button href="/">{m.error_page_home()}</Button>
        {:else}
          <Button href="/login">{m.error_page_login()}</Button>
        {/if}
      </ErrorNotice>
    </Card.Content>
  </Card.Root>
</main>
