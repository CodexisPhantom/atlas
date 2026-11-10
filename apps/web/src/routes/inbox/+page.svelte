<script lang="ts">
	import { goto } from '$app/navigation';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';
	import { untrack } from 'svelte';

	type Thread = Awaited<ReturnType<typeof client.mail.threads>>['items'][number];
	type Row = Thread & { match?: { messageId: string; highlight: string | null } };
	type Category = 'actionable' | 'fyi' | 'newsletter' | 'noise';

	const sessionQuery = authClient.useSession();

	const tabs: { value: Category | undefined; label: string }[] = [
		{ value: undefined, label: 'All' },
		{ value: 'actionable', label: 'Actionable' },
		{ value: 'fyi', label: 'FYI' },
		{ value: 'newsletter', label: 'Newsletter' },
		{ value: 'noise', label: 'Noise' }
	];

	let threads = $state<Thread[]>([]);
	let nextCursor = $state<number | null>(null);
	let loaded = $state(false);
	let error = $state<string | null>(null);
	let busy = $state<string | null>(null);
	let category = $state<Category | undefined>(undefined);
	let scope = $state<'inbox' | 'all'>('inbox');
	let query = $state('');
	let results = $state<Row[]>([]);
	let searched = $state(false);

	const searching = $derived(query.trim() !== '');
	const rows = $derived<Row[]>(searching ? results : threads);

	const sender = (thread: Thread) => thread.participants[0]?.name || thread.participants[0]?.address || '(unknown)';
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
	// Splits «match» markers; odd indexes are matched parts. Rendered as Svelte text, never {@html}.
	const highlightParts = (text: string) => text.split(/«([^»]*)»/).map((part, i) => ({ part, hit: i % 2 === 1 }));

	$effect(() => {
		const q = query.trim();
		results = [];
		searched = false;
		if (!q) return;
		const timer = setTimeout(() => untrack(() => search(q)), 300);
		return () => clearTimeout(timer);
	});

	function search(q: string) {
		return act('search', async () => {
			const hits = await client.mail.search({ query: q });
			if (q !== query.trim()) return;
			results = hits;
			searched = true;
		});
	}

	$effect(() => {
		if (!$sessionQuery.isPending && !$sessionQuery.data) goto('/login');
	});

	async function act(key: string, run: () => Promise<void>) {
		error = null;
		busy = key;
		try {
			await run();
		} catch (err) {
			error = (err as Error).message;
		} finally {
			busy = null;
		}
	}

	function reload() {
		return act('list', async () => {
			const page = await client.mail.threads({ category, scope });
			threads = page.items;
			nextCursor = page.nextCursor;
			loaded = true;
		});
	}

	function loadMore() {
		return act('more', async () => {
			const page = await client.mail.threads({ category, scope, cursor: nextCursor ?? undefined });
			threads.push(...page.items);
			nextCursor = page.nextCursor;
		});
	}

	$effect(() => {
		if (!$sessionQuery.data) return;
		untrack(() => reload());
	});
</script>

{#if !$sessionQuery.data}
	<div class="p-4">Loading...</div>
{:else}
	<div class="mx-auto max-w-3xl space-y-4 p-4">
		<h1 class="text-lg font-semibold">Inbox</h1>
		{#if error}<p class="text-sm text-red-400">{error}</p>{/if}

		<input
			type="search"
			placeholder="Search mail"
			bind:value={query}
			class="w-full rounded-md border border-neutral-800 bg-transparent px-3 py-2 text-sm"
		/>

		{#if !searching}
			<div class="flex flex-wrap gap-2 text-sm">
				{#each tabs as tab (tab.label)}
					<button
						class="rounded-md px-3 py-1 {category === tab.value
							? 'bg-neutral-100 text-neutral-900'
							: 'border border-neutral-800'}"
						onclick={() => {
							category = tab.value;
							reload();
						}}>{tab.label}</button
					>
				{/each}
				<span class="mx-1 w-px bg-neutral-800"></span>
				<button
					class="rounded-md px-3 py-1 {scope === 'inbox' ? 'bg-neutral-100 text-neutral-900' : 'border border-neutral-800'}"
					onclick={() => {
						scope = 'inbox';
						reload();
					}}>Inbox</button
				>
				<button
					class="rounded-md px-3 py-1 {scope === 'all' ? 'bg-neutral-100 text-neutral-900' : 'border border-neutral-800'}"
					onclick={() => {
						scope = 'all';
						reload();
					}}>All mail</button
				>
			</div>
		{/if}

		{#if searching && searched && results.length === 0}<p class="text-sm text-neutral-400">No results</p>{/if}
		{#if !searching && loaded && threads.length === 0}<p class="text-sm text-neutral-400">No mail yet. Add an account in Connectors and sync.</p>{/if}
		<ul class="space-y-2">
			{#each rows as thread (thread.id)}
				<li>
					<a href="/inbox/{thread.id}" class="block space-y-1 rounded-lg border border-neutral-800 p-3 hover:border-neutral-600">
						<div class="flex items-center justify-between gap-2 text-xs text-neutral-400">
							<span class="truncate">{sender(thread)}</span>
							<span class="shrink-0">{when(thread.lastMessageAt)}</span>
						</div>
						<div class="flex items-center gap-2">
							<span class="truncate {thread.unread ? 'font-semibold' : 'font-medium'}">{thread.subject || '(no subject)'}</span>
							{#if thread.messageCount > 1}<span class="shrink-0 text-xs text-neutral-400">{thread.messageCount}</span>{/if}
						</div>
						{#if thread.match?.highlight}
							<p class="truncate text-sm text-neutral-400">{#each highlightParts(thread.match.highlight) as seg, i (i)}{#if seg.hit}<mark class="rounded bg-neutral-700 text-neutral-50">{seg.part}</mark>{:else}{seg.part}{/if}{/each}</p>
						{:else}
							<p class="truncate text-sm text-neutral-400">{thread.snippet ?? ''}</p>
						{/if}
						{#if thread.summary}<p class="text-sm text-neutral-300">{thread.summary}</p>{/if}
						{#if thread.triageCategory || thread.triageScore !== null}
							<div class="flex items-center gap-2 text-xs">
								{#if thread.triageCategory}<span class="rounded border border-neutral-700 px-1.5 py-0.5">{thread.triageCategory}</span>{/if}
								{#if thread.triageScore !== null}<span class="text-neutral-400">score {thread.triageScore}</span>{/if}
							</div>
						{/if}
					</a>
				</li>
			{/each}
		</ul>

		{#if !searching && nextCursor !== null}
			<button
				class="rounded-md border border-neutral-800 px-3 py-1 disabled:opacity-50"
				disabled={busy !== null}
				onclick={loadMore}>Load more</button
			>
		{/if}
	</div>
{/if}
