<script lang="ts">
  import { enhance } from '$app/forms';
  import MediaPicker from '#lib/components/media-picker.svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Card from '#lib/components/ui/card/index.js';
  import { mediaErrorText } from '#lib/media.ts';
  import { m } from '#lib/paraglide/messages.js';
  import { failedFields, keepValues } from '#lib/ui.ts';
  import LocalizedField from '../../settings/localized-field.svelte';
  import Notice from '../../settings/notice.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
  const bad = $derived(failedFields(form, 'defaults'));
  const reason = $derived((form as { reason?: string } | null)?.reason);
</script>

<svelte:head>
  <title>{m.seo_defaults()} · {m.app_name()}</title>
</svelte:head>

<Notice {form} />

<form method="POST" action="?/defaults" {@attach enhance(keepValues)} class="max-w-3xl">
  <Card.Root>
    <Card.Header>
      <Card.Title>{m.seo_defaults()}</Card.Title>
      <Card.Description>{m.seo_defaults_hint()}</Card.Description>
    </Card.Header>
    <Card.Content class="grid gap-6">
      <LocalizedField
        id="description"
        name="description"
        label={m.seo_defaults_description()}
        hint={m.seo_defaults_description_hint({ max: data.max })}
        languages={data.languages}
        values={data.defaults.description}
        multiline
        maxlength={data.max}
        invalid={bad}
      />
      <MediaPicker
        id="image"
        name="image"
        label={m.seo_defaults_image()}
        hint={m.seo_defaults_image_hint()}
        kind="image"
        value={data.image}
        invalid={bad('image')}
        error={bad('image') && reason ? mediaErrorText(reason) : null}
      />
      <div><Button type="submit">{m.save()}</Button></div>
    </Card.Content>
  </Card.Root>
</form>
