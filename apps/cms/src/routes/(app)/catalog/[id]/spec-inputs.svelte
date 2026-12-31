<script lang="ts" module>
  export type SpecValue =
    { num: number } | { text: Record<string, string> } | { options: string[] };

  export interface SpecField {
    id: string;
    key: string;
    name: Record<string, string>;
    unit: string;
    type: 'number' | 'text' | 'enum';
    multiple: boolean;
    options: { id: string; key: string; label: Record<string, string> }[];
  }
</script>

<script lang="ts">
  import { Input } from '#lib/components/ui/input/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { labelIn } from '#lib/posts.ts';
  import { selectClass } from '#lib/ui.ts';

  // The spec values of a catalog item (chapter 8, "规格定义"): one input per spec that applies
  // to the item's category — a number with the spec's unit, a text in the language being
  // edited, or the options of the spec. The inputs have no names: the editor submits the values
  // with the other shared fields.
  let {
    specs,
    values,
    locale,
    primary,
    dir,
    aiFrom = '',
    invalid,
    onchange,
  }: {
    /** The specs that apply, in dictionary order. */
    specs: SpecField[];
    values: Record<string, SpecValue>;
    locale: string;
    primary: string;
    dir: 'ltr' | 'rtl';
    /** The language "Translate with AI" fills the empty text values from (ai-fill.svelte). */
    aiFrom?: string;
    invalid: (field: string) => boolean;
    onchange: (values: Record<string, SpecValue>) => void;
  } = $props();

  function set(id: string, value: SpecValue | null) {
    const next = { ...values };
    if (value) next[id] = value;
    else delete next[id];
    onchange(next);
  }

  const numberOf = (id: string) => {
    const value = values[id];
    return value && 'num' in value ? String(value.num) : '';
  };
  const textsOf = (id: string) => {
    const value = values[id];
    return value && 'text' in value ? value.text : {};
  };
  const optionsOf = (id: string) => {
    const value = values[id];
    return value && 'options' in value ? value.options : [];
  };

  function setNumber(id: string, raw: string) {
    const text = raw.trim();
    // Not a number: kept as it is typed, so the server names the field.
    set(id, text === '' ? null : { num: Number(text) });
  }

  function setText(id: string, raw: string) {
    const texts = { ...textsOf(id) };
    if (raw.trim()) texts[locale] = raw;
    else delete texts[locale];
    set(id, Object.keys(texts).length > 0 ? { text: texts } : null);
  }

  function toggle(id: string, optionId: string, on: boolean) {
    const chosen = optionsOf(id).filter((o) => o !== optionId);
    if (on) chosen.push(optionId);
    set(id, chosen.length > 0 ? { options: chosen } : null);
  }
</script>

<div class="grid gap-3 md:grid-cols-2" data-specs>
  {#each specs as spec (spec.id)}
    {const label = $derived(labelIn(spec.name, locale, primary))}
    {const bad = $derived(invalid(`specs.${spec.id}`))}
    {#if spec.type === 'number'}
      <label class="grid gap-1 text-sm" data-spec={spec.key}>
        <span class="font-medium">
          {label}{#if spec.unit}<span class="text-muted-foreground font-normal">
              ({spec.unit})
            </span>{/if}
        </span>
        <Input
          type="number"
          step="any"
          inputmode="decimal"
          value={numberOf(spec.id)}
          oninput={(event) => setNumber(spec.id, event.currentTarget.value)}
          aria-invalid={bad}
        />
      </label>
    {:else if spec.type === 'text'}
      <label class="grid gap-1 text-sm" data-spec={spec.key}>
        <span class="font-medium">
          {label} <span class="text-muted-foreground font-mono text-xs font-normal">{locale}</span>
        </span>
        <Input
          {dir}
          lang={locale}
          maxlength={500}
          data-ai-fill="spec"
          data-ai-source={aiFrom ? (textsOf(spec.id)[aiFrom] ?? '') : undefined}
          value={textsOf(spec.id)[locale] ?? ''}
          oninput={(event) => setText(spec.id, event.currentTarget.value)}
          aria-invalid={bad}
        />
      </label>
    {:else if spec.multiple}
      <fieldset class="grid gap-1 text-sm" data-spec={spec.key}>
        <legend class={['font-medium', { 'text-destructive': bad }]}>{label}</legend>
        <div class="flex flex-wrap gap-x-4 gap-y-1 pt-1">
          {#each spec.options as option (option.id)}
            <label class="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={optionsOf(spec.id).includes(option.id)}
                onchange={(event) => toggle(spec.id, option.id, event.currentTarget.checked)}
              />
              {labelIn(option.label, locale, primary)}
            </label>
          {/each}
        </div>
      </fieldset>
    {:else}
      <label class="grid gap-1 text-sm" data-spec={spec.key}>
        <span class="font-medium">{label}</span>
        <select
          class={selectClass}
          value={optionsOf(spec.id)[0] ?? ''}
          onchange={(event) =>
            set(
              spec.id,
              event.currentTarget.value ? { options: [event.currentTarget.value] } : null,
            )}
          aria-invalid={bad}
        >
          <option value="">{m.catalog_item_spec_unset()}</option>
          {#each spec.options as option (option.id)}
            <option value={option.id}>{labelIn(option.label, locale, primary)}</option>
          {/each}
        </select>
      </label>
    {/if}
  {/each}
</div>
