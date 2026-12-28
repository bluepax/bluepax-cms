<script lang="ts">
  import { m } from '#lib/paraglide/messages.js';
  import { arrivalToast, resultToast, type ToastMessage } from '#lib/toasts.svelte.ts';

  // Announces the result of a settings form action as a toast (docs/adr/0067): `{ saved }`, or
  // `{ failed, invalid }` / `{ failed, error }`. It renders nothing where it stands.
  // `errorText` names an error code, when the page knows its codes; `reasonText` the reason a
  // service gave for refusing (`{ failed, invalid, reason, details }`), when the page knows it.
  // `arrived` is the result of an action that redirected here, named like `saved`; `details`
  // says that the page shows more about the result in a `ResultDetails`, `silent` that it shows
  // this answer itself, such as a question or a secret shown once.
  let {
    form,
    arrived,
    texts = {},
    errorText,
    reasonText,
    details = false,
    silent = false,
  }: {
    form: unknown;
    arrived?: string | false | null | undefined;
    texts?: Record<string, string>;
    errorText?: (code: string) => string;
    reasonText?: (reason: string, details: Record<string, unknown>) => string | undefined;
    details?: boolean;
    silent?: boolean;
  } = $props();

  type Result = {
    saved?: string;
    failed?: string;
    error?: string;
    reason?: string;
    details?: Record<string, unknown>;
  };
  const savedText = (saved: string) => texts[saved] ?? m.saved();

  resultToast(
    () => form,
    (): ToastMessage | null => {
      if (silent) return null;
      const result = form as Result;
      if (result.failed) {
        const text =
          (result.error && errorText ? errorText(result.error) : undefined) ??
          (result.reason ? reasonText?.(result.reason, result.details ?? {}) : undefined) ??
          m.settings_invalid();
        return { error: true, text, details };
      }
      return result.saved ? { error: false, text: savedText(result.saved) } : null;
    },
  );
  arrivalToast(() => (arrived && !form ? { error: false, text: savedText(arrived) } : null));
</script>
