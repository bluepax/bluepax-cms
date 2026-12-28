<script lang="ts">
  import type { RegionalOffice } from '@bluepax/cms-client';
  import type { BlockContext, BlockOf } from '#lib/blocks.ts';
  import { countryName, messages } from '#lib/i18n.ts';
  import { inquiryPath } from '#lib/inquiry.ts';
  import { mailtoHref, safeHref } from '#lib/links.ts';
  import MediaImage from '../MediaImage.svelte';

  // 10 Service network (regions module): the site's legal entities and the offices grouped by
  // region, as the CMS resolved them into the block (`legalEntities`, `regions`). The block is
  // not delivered while the module is off. An office's link is one of three: none, an external
  // address, or "contact this office" — the inquiry form with the office filled in, or its
  // e-mail address and phone number while there is no form.
  let { block, ctx }: { block: BlockOf<'service-network'>; ctx: BlockContext } = $props();
  const t = $derived(messages(ctx.locale));
  const entities = $derived(block.legalEntities ?? []);
  const regions = $derived(block.regions ?? []);

  const place = (office: RegionalOffice) =>
    [office.city, countryName(office.country, ctx.locale)].filter(Boolean).join(', ');
  const tel = (phone: string) => `tel:${phone.replace(/[^+\d]/g, '')}`;
</script>

{#if block.data.title || entities.length > 0 || regions.length > 0}
  <section class="block container service-network">
    {#if block.data.title}<h2>{block.data.title}</h2>{/if}

    {#if entities.length > 0}
      <ul class="entities">
        {#each entities as entity (entity.id)}
          <li>
            <h3>{entity.legalName}</h3>
            {#if entity.role}<p class="meta">{entity.role}</p>{/if}
            {#each entity.locations as location (location.id)}
              <p>
                {#if location.name}<strong>{location.name}</strong><br />{/if}
                {[
                  location.address.street,
                  location.address.locality,
                  location.address.region,
                  location.postalCode,
                  countryName(location.country, ctx.locale),
                ]
                  .filter(Boolean)
                  .join(', ')}
              </p>
            {/each}
            {#if entity.phone}<p><a href={tel(entity.phone)}>{entity.phone}</a></p>{/if}
            {#if entity.email}<p><a href={mailtoHref(entity.email)}>{entity.email}</a></p>{/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#each regions as region (region.id)}
      <section class="region" data-region={region.id}>
        <h3>{region.name}</h3>
        <ul class="offices">
          {#each region.offices as office (office.id)}
            {const href = $derived(
              office.link.type === 'external' ? safeHref(office.link.url) : null,
            )}
            <li data-office={office.id}>
              {#if office.logo}
                <MediaImage media={office.logo} locale={ctx.locale} sizes="120px" />
              {/if}
              <h4>{office.name}</h4>
              {#if office.relationType?.label}
                <p class="meta">{office.relationType.label}</p>
              {/if}
              {#if office.company}<p>{office.company}</p>{/if}
              {#if place(office)}<p>{place(office)}</p>{/if}
              {#if office.address}<p class="address">{office.address}</p>{/if}
              {#if office.coverage}<p>{office.coverage}</p>{/if}
              {#if office.tags.length > 0}
                <ul class="tags">
                  {#each office.tags as tag (tag)}<li>{tag}</li>{/each}
                </ul>
              {/if}
              {#if office.link.type === 'contact'}
                <p class="contact">
                  {#if ctx.site.inquiryForm}
                    <a class="button" href={inquiryPath(ctx.site, { office: office.id })}>
                      {t.contactOffice}
                    </a>
                  {:else}
                    <strong>{t.contactOffice}</strong>
                    {#if office.email}<a href={mailtoHref(office.email)}>{office.email}</a>{/if}
                    {#if office.phone}<a href={tel(office.phone)}>{office.phone}</a>{/if}
                  {/if}
                </p>
              {:else}
                {#if office.phone}<p>{office.phone}</p>{/if}
                {#if office.email}<p>{office.email}</p>{/if}
                {#if href}
                  <p><a {href} rel="noopener noreferrer" target="_blank">{t.visitWebsite}</a></p>
                {/if}
              {/if}
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  </section>
{/if}
