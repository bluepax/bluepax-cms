<script lang="ts">
  import { mediaOf, type BlockContext, type BlockOf } from '#lib/blocks.ts';
  import { messages } from '#lib/i18n.ts';
  import MediaImage from '../MediaImage.svelte';
  import LinkButton from './LinkButton.svelte';

  // 1 Hero: title, subtitle, background image or video, up to two buttons, and the spec
  // selector bar when the CMS sends one (`selector`): a plain GET form to the page of the
  // catalog type, whose fields carry the names the catalog list takes (`category`,
  // `spec.<key>`), so it works without JavaScript.
  let { block, ctx }: { block: BlockOf<'hero'>; ctx: BlockContext } = $props();
  const background = $derived(mediaOf(ctx, block.data.background));
  const t = $derived(messages(ctx.locale));
  const selector = $derived(block.selector?.type.path ? block.selector : null);
</script>

<section class={['block', 'hero', background && 'with-background']}>
  {#if background}
    <MediaImage media={background} locale={ctx.locale} class="hero-background" eager />
  {/if}
  <div class="container hero-content">
    {#if block.data.title}<h2 class="hero-title">{block.data.title}</h2>{/if}
    {#if block.data.subtitle}<p class="lead">{block.data.subtitle}</p>{/if}
    {#if block.data.buttons.length > 0}
      <p class="buttons">
        {#each block.data.buttons as button, i (i)}
          <LinkButton label={button.label} url={button.url} primary={i === 0} />
        {/each}
      </p>
    {/if}
    {#if selector}
      <form class="selector-bar" method="get" action={selector.type.path} aria-label={t.selector}>
        <label>
          <span>{selector.type.name}</span>
          <select name="category">
            <option value="">{t.anyOption}</option>
            {#each selector.categories as category (category.id)}
              <option value={category.slug}>{category.name}</option>
            {/each}
          </select>
        </label>
        {#each selector.specs as spec (spec.key)}
          <label>
            <span>{spec.name}</span>
            <select name="spec.{spec.key}">
              <option value="">{t.anyOption}</option>
              {#each spec.options as option (option.key)}
                <option value={option.key}>{option.label}</option>
              {/each}
            </select>
          </label>
        {/each}
        <button type="submit">{t.selectorSubmit}</button>
      </form>
    {/if}
  </div>
</section>
