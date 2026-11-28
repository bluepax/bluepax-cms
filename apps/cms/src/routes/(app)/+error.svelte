<script lang="ts">
  import { page } from '$app/state';
  import ErrorNotice from '#lib/components/error-notice.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // Errors of admin pages (403 from a permission check, 404, 500) keep the admin shell and its
  // menu: this page renders inside (app)/+layout.svelte.
</script>

<div class="py-10">
  <ErrorNotice status={page.status} message={page.error?.message}>
    <Button href="/">{m.error_page_home()}</Button>
  </ErrorNotice>
</div>
