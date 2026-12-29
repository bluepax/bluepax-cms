<script lang="ts" module>
  import { type VariantProps, tv } from 'tailwind-variants';

  // Two kinds (chapter 5, "界面样式"): a state is a dot and a word, a label is a small tag.
  export const badgeVariants = tv({
    base: 'w-fit shrink-0 whitespace-nowrap',
    variants: {
      variant: {
        success: 'status tone-success',
        info: 'status tone-info',
        warning: 'status tone-warning',
        destructive: 'status tone-danger',
        neutral: 'status',
        secondary: 'bg-secondary text-secondary-foreground rounded-sm px-1.5 py-0.5 text-xs',
        outline: 'text-muted-foreground rounded-sm border px-1.5 py-px text-xs',
      },
    },
    defaultVariants: {
      variant: 'secondary',
    },
  });

  export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>['variant']>;
</script>

<script lang="ts">
  import { cn, type WithElementRef } from '#lib/utils.js';
  import type { HTMLAttributes } from 'svelte/elements';

  let {
    ref = $bindable(null),
    class: className,
    variant = 'secondary',
    children,
    ...restProps
  }: WithElementRef<HTMLAttributes<HTMLSpanElement>> & {
    variant?: BadgeVariant;
  } = $props();
</script>

<span
  bind:this={ref}
  data-slot="badge"
  class={cn(badgeVariants({ variant }), className)}
  {...restProps}
>
  {@render children?.()}
</span>
