<script lang="ts">
  import AiFill from '#lib/components/ai-fill.svelte';
  import type { PickedMedia } from '#lib/components/media-dialog.svelte';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import { Label } from '#lib/components/ui/label/index.js';
  import { m } from '#lib/paraglide/messages.js';
  import { localizedName } from '#lib/regions.ts';
  import { selectClass } from '#lib/ui.ts';
  import LocalizedField from '../settings/localized-field.svelte';

  // Fields of an office, shared by the new and edit pages (chapter 9, "区域与分部").
  type Values = {
    regionId: string;
    name: Record<string, string>;
    company: Record<string, string>;
    country: string;
    city: Record<string, string>;
    relationType: string;
    tags: Record<string, string[]>;
    coverage: Record<string, string>;
    address: Record<string, string>;
    phone: string;
    email: string;
    linkType: string;
    linkUrl: string;
    sortOrder: number;
  };
  let {
    languages,
    primary,
    regions,
    relationTypes,
    values,
    regionId = '',
    logo = null,
    invalid,
  }: {
    languages: { code: string; dir: 'ltr' | 'rtl' }[];
    primary: string;
    regions: { id: string; name: Record<string, string> }[];
    relationTypes: { key: string; label: Record<string, string> }[];
    values?: Values;
    /** The region of a new office. */
    regionId?: string;
    logo?: PickedMedia | null;
    invalid: (field: string) => boolean;
  } = $props();

  // svelte-ignore state_referenced_locally
  let linkType = $state(values?.linkType ?? 'none');
  const tagLines = $derived(
    Object.fromEntries(
      Object.entries(values?.tags ?? {}).map(([code, list]) => [code, list.join('\n')]),
    ),
  );
</script>

<div class="grid items-start gap-4 sm:grid-cols-2">
  <div class="grid gap-2">
    <Label for="regionId">{m.regions_region()}</Label>
    <select
      id="regionId"
      name="regionId"
      class={selectClass}
      required
      value={values?.regionId ?? regionId}
      aria-invalid={invalid('regionId')}
    >
      {#each regions as region (region.id)}
        <option value={region.id}>{localizedName(region.name, primary)}</option>
      {/each}
    </select>
  </div>
  <div class="grid gap-2">
    <Label for="relationType">{m.regions_office_relation()}</Label>
    <select
      id="relationType"
      name="relationType"
      class={selectClass}
      value={values?.relationType ?? ''}
      aria-invalid={invalid('relationType')}
    >
      <option value="">{m.regions_office_relation_none()}</option>
      {#each relationTypes as type (type.key)}
        <option value={type.key}>{localizedName(type.label, primary)}</option>
      {/each}
    </select>
  </div>
</div>
<LocalizedField
  id="name"
  name="name"
  label={m.regions_office_name()}
  hint={m.regions_name_hint()}
  {languages}
  {primary}
  values={values?.name}
  maxlength={200}
  {invalid}
/>
<LocalizedField
  id="company"
  name="company"
  label={m.regions_office_company()}
  hint={m.regions_office_company_hint()}
  {languages}
  values={values?.company}
  maxlength={300}
  {invalid}
/>
<div class="grid gap-2 sm:max-w-60">
  <Label for="country">{m.settings_location_country()}</Label>
  <Input
    id="country"
    name="country"
    class="uppercase"
    maxlength={2}
    placeholder="CN"
    value={values?.country ?? ''}
    aria-invalid={invalid('country')}
  />
  <p class="text-muted-foreground text-xs">{m.settings_location_country_hint()}</p>
</div>
<LocalizedField
  id="city"
  name="city"
  label={m.regions_office_city()}
  {languages}
  values={values?.city}
  maxlength={100}
  {invalid}
/>
<LocalizedField
  id="tags"
  name="tags"
  label={m.regions_office_tags()}
  hint={m.regions_office_tags_hint()}
  {languages}
  values={tagLines}
  multiline
  {invalid}
/>
<LocalizedField
  id="coverage"
  name="coverage"
  label={m.regions_office_coverage()}
  {languages}
  values={values?.coverage}
  multiline
  maxlength={1000}
  {invalid}
/>
<LocalizedField
  id="address"
  name="address"
  label={m.regions_office_address()}
  {languages}
  values={values?.address}
  multiline
  maxlength={500}
  {invalid}
/>
<div class="grid items-start gap-4 sm:grid-cols-3">
  <div class="grid gap-2">
    <Label for="phone">{m.settings_phone()}</Label>
    <Input
      id="phone"
      name="phone"
      type="tel"
      value={values?.phone ?? ''}
      aria-invalid={invalid('phone')}
    />
  </div>
  <div class="grid gap-2">
    <Label for="email">{m.users_email()}</Label>
    <Input
      id="email"
      name="email"
      type="email"
      value={values?.email ?? ''}
      aria-invalid={invalid('email')}
    />
  </div>
  <div class="grid gap-2">
    <Label for="sortOrder">{m.settings_sort_order()}</Label>
    <Input
      id="sortOrder"
      name="sortOrder"
      type="number"
      step="1"
      value={String(values?.sortOrder ?? 0)}
      aria-invalid={invalid('sortOrder')}
    />
  </div>
</div>
<MediaPicker
  id="logo"
  name="logo"
  label={m.regions_office_logo()}
  value={logo}
  kind="image"
  invalid={invalid('logo')}
/>
<div class="grid items-start gap-4 sm:grid-cols-[14rem_1fr]">
  <div class="grid gap-2">
    <Label for="linkType">{m.regions_office_link()}</Label>
    <select id="linkType" name="linkType" class={selectClass} bind:value={linkType}>
      <option value="none">{m.regions_office_link_none()}</option>
      <option value="external">{m.regions_office_link_external()}</option>
      <option value="contact">{m.regions_office_link_contact()}</option>
    </select>
  </div>
  {#if linkType === 'external'}
    <div class="grid gap-2">
      <Label for="linkUrl">{m.regions_office_link_url()}</Label>
      <Input
        id="linkUrl"
        name="linkUrl"
        type="url"
        placeholder="https://"
        maxlength={2000}
        required
        value={values?.linkUrl ?? ''}
        aria-invalid={invalid('linkUrl')}
      />
    </div>
  {:else if linkType === 'contact'}
    <p class="text-muted-foreground pt-7 text-xs">{m.regions_office_link_contact_hint()}</p>
  {/if}
</div>
<AiFill kind="regions" />
