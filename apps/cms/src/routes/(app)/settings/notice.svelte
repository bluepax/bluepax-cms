<script lang="ts">
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // Result of a settings form action: `{ saved }`, or `{ failed, invalid }` / `{ failed, error }`.
  // `errorText` names an error code, when the page knows its codes.
  let {
    form,
    texts = {},
    errorText,
  }: {
    form: unknown;
    texts?: Record<string, string>;
    errorText?: (code: string) => string;
  } = $props();

  const notice = $derived.by(() => {
    const result = form as { saved?: string; failed?: string; error?: string } | null | undefined;
    if (result?.failed) {
      const text = result.error && errorText ? errorText(result.error) : m.settings_invalid();
      return { error: true, text };
    }
    if (result?.saved) return { error: false, text: texts[result.saved] ?? m.saved() };
    return null;
  });
</script>

{#if notice}
  <Alert.Root
    variant={notice.error ? 'destructive' : 'default'}
    class="mb-6 max-w-3xl"
    role="status"
  >
    <Alert.Description>{notice.text}</Alert.Description>
  </Alert.Root>
{/if}
