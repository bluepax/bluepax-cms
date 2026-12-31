<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { textareaClass } from '#lib/ui.ts';

  // One input per content language, named `<name>.<language>`; RTL languages get dir="rtl".
  let {
    id,
    name,
    label,
    hint,
    languages,
    values = {},
    placeholders = {},
    primary,
    multiline = false,
    maxlength,
    translate = true,
    invalid = () => false,
  }: {
    id: string;
    name: string;
    label: string;
    hint?: string;
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    values?: Record<string, string | undefined>;
    /** What applies while a language is empty, shown in its field. */
    placeholders?: Record<string, string | undefined>;
    /** Language that must be filled in, if any. */
    primary?: string;
    multiline?: boolean;
    maxlength?: number;
    /**
     * Whether "Translate with AI" of the form fills this field (ai-fill.svelte, chapter 14):
     * not for what must be copied from a document, such as a legal name.
     */
    translate?: boolean;
    invalid?: (field: string) => boolean;
  } = $props();
</script>

<fieldset class="grid gap-2" data-ai-group>
  <legend class="mb-2 text-sm font-medium">{label}</legend>
  {#each languages as language (language.code)}
    {const fieldName = $derived(`${name}.${language.code}`)}
    <div class="flex items-start gap-2">
      <label
        for="{id}-{language.code}"
        class="text-muted-foreground w-16 shrink-0 pt-2 font-mono text-xs"
      >
        {language.code}{language.code === primary ? ' *' : ''}
      </label>
      {#if multiline}
        <textarea
          id="{id}-{language.code}"
          name={fieldName}
          data-ai-fill={translate ? name : undefined}
          class={textareaClass}
          dir={language.dir}
          lang={language.code}
          {maxlength}
          placeholder={placeholders[language.code]}
          required={language.code === primary}
          aria-invalid={invalid(fieldName)}
          value={values[language.code] ?? ''}></textarea>
      {:else}
        <Input
          id="{id}-{language.code}"
          name={fieldName}
          data-ai-fill={translate ? name : undefined}
          dir={language.dir}
          lang={language.code}
          {maxlength}
          placeholder={placeholders[language.code]}
          required={language.code === primary}
          aria-invalid={invalid(fieldName)}
          value={values[language.code] ?? ''}
        />
      {/if}
    </div>
  {/each}
  {#if hint}<p class="text-muted-foreground text-xs">{hint}</p>{/if}
</fieldset>
