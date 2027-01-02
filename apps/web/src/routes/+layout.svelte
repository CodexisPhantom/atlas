<script lang="ts">
	import './layout.css';
	import { QueryClientProvider } from '@tanstack/svelte-query';
	import { SvelteQueryDevtools } from '@tanstack/svelte-query-devtools';
	import { queryClient } from '#lib/orpc.js';
	import { Toaster } from '#lib/components/ui/sonner/index.js';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();
</script>

<QueryClientProvider client={queryClient}>
	{@render children()}
	<Toaster theme="dark" position="top-center" />
	<SvelteQueryDevtools />
</QueryClientProvider>
