<script lang="ts">
	import forDarkTheme from '../../../../../assets/logos/atlas-mark-dark.svg';
	import forLightTheme from '../../../../../assets/logos/atlas-mark-light.svg';
	import { cn } from '#lib/utils.js';

	let { class: className }: { class?: string } = $props();
</script>

<!-- Decorative: every caller names "Atlas" in text next to the mark. -->
<img src={forLightTheme} alt="" class={cn('size-8 dark:hidden', className)} />
<img src={forDarkTheme} alt="" class={cn('hidden size-8 dark:block', className)} />
