<script lang="ts">
  import { knownBlock, type DeliveredBlock } from '@bluepax/cms-client';
  import type { BlockContext } from '#lib/blocks.ts';
  import Cards from './Cards.svelte';
  import CatalogList from './CatalogList.svelte';
  import CategoryEntry from './CategoryEntry.svelte';
  import ContactCta from './ContactCta.svelte';
  import Hero from './Hero.svelte';
  import Logos from './Logos.svelte';
  import PostsBlock from './PostsBlock.svelte';
  import RichText from './RichText.svelte';
  import ServiceNetwork from './ServiceNetwork.svelte';
  import Stats from './Stats.svelte';
  import Steps from './Steps.svelte';
  import TextMedia from './TextMedia.svelte';

  // The 13 standard blocks (chapter 7). Unknown types are skipped; the load logs them.
  let { blocks, ctx }: { blocks: DeliveredBlock[]; ctx: BlockContext } = $props();
</script>

{#each blocks as raw (raw.id)}
  {const block = $derived(knownBlock(raw))}
  {#if block?.type === 'hero'}
    <Hero {block} {ctx} />
  {:else if block?.type === 'text-media'}
    <TextMedia {block} {ctx} />
  {:else if block?.type === 'cards'}
    <Cards {block} {ctx} />
  {:else if block?.type === 'steps'}
    <Steps {block} />
  {:else if block?.type === 'stats'}
    <Stats {block} />
  {:else if block?.type === 'logos'}
    <Logos {block} {ctx} />
  {:else if block?.type === 'featured-posts' || block?.type === 'latest-posts'}
    <PostsBlock {block} {ctx} />
  {:else if block?.type === 'contact-cta'}
    <ContactCta {block} {ctx} />
  {:else if block?.type === 'rich-text'}
    <RichText {block} />
  {:else if block?.type === 'service-network'}
    <ServiceNetwork {block} {ctx} />
  {:else if block?.type === 'category-entry'}
    <CategoryEntry {block} {ctx} />
  {:else if block?.type === 'catalog-list'}
    <CatalogList {block} />
  {/if}
{/each}
