<script lang="ts">
  import { COUNTRY_CODES, type InquiryFieldError, type Site } from '@bluepax/cms-client';
  import { page } from '$app/state';
  import { countryName, messages } from '#lib/i18n.ts';
  import { businessTypeRules, TRAP, TURNSTILE_ORIGIN, turnstileLanguage } from '#lib/inquiry.ts';

  // The inquiry form as the CMS describes it (`inquiryForm` of `/site`), posted to /inquiry
  // without JavaScript. Used by that page and by the contact block. Fields for some business
  // types only are never `required` in HTML: a hidden one would keep the form from being sent.
  let {
    site,
    businessType = null,
    item = null,
    office = null,
    source = page.url.pathname,
    submissionId = crypto.randomUUID(),
    values = {},
    errors = [],
  }: {
    site: Site;
    /** Chosen when the form opens, if it is offered. */
    businessType?: string | null;
    item?: { id: string; label: string } | null;
    office?: { id: string; name: string } | null;
    /** Path of the page the visitor wrote from. */
    source?: string;
    /**
     * The number of this form (pages render on the server only, so every visit gets its own).
     * Passed back with the values when the form is shown again: the CMS takes the same content
     * with the same number once, however often it is sent.
     */
    submissionId?: string | undefined;
    /** What was typed before, by input name. */
    values?: Record<string, string[]>;
    errors?: InquiryFieldError[];
  } = $props();

  const t = $derived(messages(site.locale));
  const form = $derived(site.inquiryForm);
  const uid = $props.id();
  const id = `inquiry-${uid}`;
  // Editors look at the form in a preview; they do not send it.
  const preview = $derived(page.route.id === '/preview');
  const countries = $derived(
    COUNTRY_CODES.map((code) => ({ code, name: countryName(code, site.locale) })).sort((a, b) =>
      a.name.localeCompare(b.name, site.locale),
    ),
  );
  const value = (name: string) =>
    values[name]?.[0] ?? (name === 'businessType' ? (businessType ?? '') : '');
  const errorOf = (name: string) => errors.find((error) => error.field === name);
  const TYPES: Record<string, string> = {
    email: 'email',
    phone: 'tel',
    number: 'number',
    date: 'date',
  };
  const COMPLETE: Record<
    string,
    'name' | 'organization' | 'email' | 'tel' | 'country' | 'address-level2'
  > = {
    name: 'name',
    company: 'organization',
    email: 'email',
    phone: 'tel',
    country: 'country',
    city: 'address-level2',
  };
</script>

<svelte:head>
  {#if form?.turnstileSiteKey && !preview}
    <script src="{TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>
  {/if}
</svelte:head>

{#if form}
  {const rules = $derived(businessTypeRules(form, id))}
  {#if rules}<svelte:element this={'style'}>{rules}</svelte:element>{/if}
  <form {id} class="inquiry-form" method="post" action="/inquiry?locale={site.locale}">
    <fieldset class="fields" disabled={preview}>
      <input type="hidden" name="locale" value={site.locale} />
      <input type="hidden" name="formVersion" value={form.version} />
      <input type="hidden" name="source" value={source} />
      <input type="hidden" name="submissionId" value={submissionId} />
      {#if item}
        <input type="hidden" name="itemId" value={item.id} />
        <input type="hidden" name="itemLabel" value={item.label} />
        <p>{t.inquiryAbout}: <strong>{item.label}</strong></p>
      {/if}
      {#if office}
        <input type="hidden" name="officeId" value={office.id} />
        <input type="hidden" name="officeName" value={office.name} />
        <p>{t.inquiryOffice}: <strong>{office.name}</strong></p>
      {/if}
      <!--
        A trap for robots, which people do not see. Browsers and password managers must not fill it
        in either, or a real inquiry ends up as spam: hence a name that stands for no personal
        data, and the attributes with which the common password managers leave a field alone.
      -->
      <div class="visually-hidden" aria-hidden="true">
        <label>
          {t.inquiryLeaveEmpty}
          <input
            name={TRAP}
            tabindex="-1"
            autocomplete="off"
            data-1p-ignore
            data-bwignore
            data-lpignore="true"
            data-form-type="other"
          />
        </label>
      </div>

      {#each form.fields as field (field.name)}
        {const inputId = $derived(`${id}-${field.name.replace('.', '-')}`)}
        {const label = $derived(field.label || (t.inquiryFields[field.name] ?? field.name))}
        {const error = $derived(errorOf(field.name))}
        {const limited = $derived(field.businessTypes.length > 0)}
        {const invalid = $derived(error ? ('true' as const) : undefined)}
        {const describedBy = $derived(
          [field.hint && `${inputId}-hint`, error && `${inputId}-error`]
            .filter(Boolean)
            .join(' ') || undefined,
        )}
        {const common = $derived({
          id: inputId,
          name: field.name,
          required: field.required && !limited,
          // Said to screen readers although the browser does not insist on it.
          'aria-required': field.required && limited ? ('true' as const) : undefined,
          'aria-invalid': invalid,
          'aria-describedby': describedBy,
        })}
        <div
          class="field"
          data-field={field.name}
          data-types={limited ? field.businessTypes.join(' ') : undefined}
        >
          {#if field.type === 'multiSelect' || field.type === 'dateRange'}
            <fieldset aria-describedby={describedBy}>
              <legend>
                {label}{#if field.required}<span aria-hidden="true"> *</span>
                  <span class="visually-hidden">({t.inquiryRequired})</span>{/if}
              </legend>
              {#if field.type === 'multiSelect'}
                {#each field.options as option (option.key)}
                  <label class="choice">
                    <input
                      type="checkbox"
                      name={field.name}
                      value={option.key}
                      checked={values[field.name]?.includes(option.key)}
                      aria-invalid={invalid}
                    />
                    {option.label}
                  </label>
                {/each}
              {:else}
                <label class="choice">
                  {t.from}
                  <input
                    type="date"
                    name="{field.name}.from"
                    value={value(`${field.name}.from`)}
                    aria-required={field.required}
                    aria-invalid={invalid}
                  />
                </label>
                <label class="choice">
                  {t.to}
                  <input
                    type="date"
                    name="{field.name}.to"
                    value={value(`${field.name}.to`)}
                    aria-required={field.required}
                    aria-invalid={invalid}
                  />
                </label>
              {/if}
            </fieldset>
          {:else}
            <label for={inputId}>
              {label}{#if field.required}<span aria-hidden="true"> *</span>{/if}
            </label>
            {#if field.type === 'textarea'}
              <textarea {...common} rows="5" maxlength={field.max} value={value(field.name)}
              ></textarea>
            {:else if field.type === 'select' || field.type === 'country'}
              {const options = $derived(
                field.type === 'country'
                  ? countries
                  : field.options.map((option) => ({ code: option.key, name: option.label })),
              )}
              <select {...common} autocomplete={COMPLETE[field.name]}>
                <option value="">{t.inquiryChoose}</option>
                {#each options as option (option.code)}
                  <option value={option.code} selected={option.code === value(field.name)}>
                    {option.name}
                  </option>
                {/each}
              </select>
            {:else if field.type === 'number'}
              <input
                {...common}
                type="number"
                min={field.min}
                max={field.max}
                step={field.integer ? 1 : 'any'}
                value={value(field.name)}
              />
            {:else}
              <input
                {...common}
                type={TYPES[field.type] ?? 'text'}
                maxlength={field.max}
                autocomplete={COMPLETE[field.name]}
                value={value(field.name)}
              />
            {/if}
          {/if}
          {#if field.hint}<p class="meta" id="{inputId}-hint">{field.hint}</p>{/if}
          {#if error}
            <p class="field-error" id="{inputId}-error">
              {t.inquiryErrors[error.code](error.limit)}
            </p>
          {/if}
        </div>
      {/each}

      {#if form.turnstileSiteKey && !preview}
        <div
          class="cf-turnstile"
          data-sitekey={form.turnstileSiteKey}
          data-language={turnstileLanguage(site.locale)}
        ></div>
        <noscript><p class="notice">{t.inquiryNeedsScript}</p></noscript>
      {/if}
      <p><button class="button primary" type="submit">{t.inquirySend}</button></p>
    </fieldset>
  </form>
{/if}
