<script lang="ts">
  // "Turn into a topic" (chapter 14, "看板联动"; docs/adr/0079): from an opportunity keyword or
  // a monitored question to the new-topic form of AI writing, which is filled in and creates
  // nothing by itself. A keyword or question that already has a writing record says so, and
  // can be turned into another one all the same.
  import { topicHandoverLink, topicKey, type AiTopicSource } from '#lib/ai.ts';
  import { m } from '#lib/paraglide/messages.js';

  let {
    from,
    text,
    topics,
  }: {
    from: AiTopicSource;
    text: string;
    /** The latest writing record of each handed-over text, by `topicKey`. */
    topics: Record<string, string>;
  } = $props();

  const existing = $derived(Object.hasOwn(topics, topicKey(text)) ? topics[topicKey(text)] : null);
</script>

<span class="inline-flex flex-wrap items-baseline gap-x-3 gap-y-0.5" data-topic-link={from}>
  <a
    href={topicHandoverLink(from, text)}
    class="link text-xs whitespace-nowrap"
    aria-label={m.insights_topic_turn_named({ text })}
  >
    {m.insights_topic_turn()}
  </a>
  {#if existing}
    <a
      href="/ai/writing/{existing}"
      class="text-muted-foreground text-xs whitespace-nowrap hover:underline"
      data-testid="topic-existing"
    >
      {m.insights_topic_existing()}
    </a>
  {/if}
</span>
