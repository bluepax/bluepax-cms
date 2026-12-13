<script lang="ts">
  import * as Alert from '#lib/components/ui/alert/index.js';
  import { m } from '#lib/paraglide/messages.js';

  // Result of a settings form action: `{ saved }`, or `{ failed, invalid }` / `{ failed, error }`.
  // `errorText` names an error code, when the page knows its codes; `reasonText` the reason a
  // service gave for refusing (`{ failed, invalid, reason, details }`), when the page knows it.
  let {
    form,
    texts = {},
    errorText,
    reasonText,
  }: {
    form: unknown;
    texts?: Record<string, string>;
    errorText?: (code: string) => string;
    reasonText?: (reason: string, details: Record<string, unknown>) => string | undefined;
  } = $props();

  type Result = {
    saved?: string;
    failed?: string;
    error?: string;
    reason?: string;
    details?: Record<string, unknown>;
  };
  const notice = $derived.by(() => {
    const result = form as Result | null | undefined;
    if (result?.failed) {
      const text =
        (result.error && errorText ? errorText(result.error) : undefined) ??
        (result.reason ? reasonText?.(result.reason, result.details ?? {}) : undefined) ??
        m.settings_invalid();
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
