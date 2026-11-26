<script lang="ts">
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import MagnifyingGlassIcon from 'phosphor-svelte/lib/MagnifyingGlass';
	import TrayIcon from 'phosphor-svelte/lib/Tray';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import XIcon from 'phosphor-svelte/lib/X';
	import { untrack } from 'svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as Item from '#lib/components/ui/item/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { client } from '#lib/orpc.js';

	type Thread = Awaited<ReturnType<typeof client.mail.threads>>['items'][number];
	type Row = Thread & { match?: { messageId: string; highlight: string | null } };
	type Category = 'actionable' | 'fyi' | 'newsletter' | 'noise';

	const tabs: { value: Category | 'all'; label: string }[] = [
		{ value: 'all', label: 'All' },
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
	const initials = (name: string) => name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 2).toUpperCase() || '?';
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
	const iso = (date: Date | string | null) => (date ? new Date(date).toISOString() : undefined);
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

	function retry() {
		if (searching) return search(query.trim());
		return reload();
	}

	$effect(() => {
		untrack(() => reload());
	});
</script>

{#snippet listSkeleton(count: number)}
	<div class="space-y-2" role="status">
		<span class="sr-only">Loading mail</span>
		{#each { length: count } as _, i (i)}
			<div class="flex items-start gap-3 rounded-lg border p-3" aria-hidden="true">
				<Skeleton class="size-8 shrink-0 rounded-full" />
				<div class="w-full space-y-2">
					<Skeleton class="h-3 w-1/3" />
					<Skeleton class="h-3 w-2/3" />
					<Skeleton class="h-3 w-1/2" />
				</div>
			</div>
		{/each}
	</div>
{/snippet}

<div class="mx-auto w-full max-w-3xl space-y-4 p-4 md:p-6">
	<header class="flex items-start justify-between gap-3">
		<div class="space-y-1">
			<h1 class="font-heading text-2xl font-medium">Inbox</h1>
			<p class="text-sm text-muted-foreground">
				{searching
					? 'Matching every synced account.'
					: scope === 'inbox'
						? 'Recent mail in your inbox.'
						: 'Mail from every folder.'}
			</p>
		</div>
		<Button
			variant="outline"
			size="icon"
			aria-label="Refresh mail"
			title="Refresh mail"
			disabled={busy !== null}
			onclick={reload}
		>
			{#if busy === 'list'}<Spinner />{:else}<ArrowsClockwiseIcon />{/if}
		</Button>
	</header>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Couldn't load mail</Alert.Title>
			<Alert.Description>{error}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" disabled={busy !== null} onclick={retry}>Retry</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	<InputGroup.Root>
		<InputGroup.Addon>
			{#if busy === 'search'}<Spinner />{:else}<MagnifyingGlassIcon />{/if}
		</InputGroup.Addon>
		<InputGroup.Input type="search" placeholder="Search mail" aria-label="Search mail" bind:value={query} />
		{#if searching}
			<InputGroup.Addon align="inline-end">
				<InputGroup.Button size="icon-xs" aria-label="Clear search" title="Clear search" onclick={() => (query = '')}>
					<XIcon />
				</InputGroup.Button>
			</InputGroup.Addon>
		{/if}
	</InputGroup.Root>

	{#if !searching}
		<div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
			<Tabs.Root
				value={category ?? 'all'}
				onValueChange={(value) => {
					category = value === 'all' ? undefined : (value as Category);
					reload();
				}}
			>
				<Tabs.List class="max-w-full overflow-x-auto" aria-label="Filter by triage category">
					{#each tabs as tab (tab.value)}
						<Tabs.Trigger value={tab.value}>{tab.label}</Tabs.Trigger>
					{/each}
				</Tabs.List>
			</Tabs.Root>
			<ToggleGroup.Root
				type="single"
				variant="outline"
				size="sm"
				aria-label="Mail scope"
				value={scope}
				onValueChange={(value) => {
					if (value !== 'inbox' && value !== 'all') return;
					scope = value;
					reload();
				}}
			>
				<ToggleGroup.Item value="inbox">Inbox</ToggleGroup.Item>
				<ToggleGroup.Item value="all">All mail</ToggleGroup.Item>
			</ToggleGroup.Root>
		</div>
	{/if}

	{#if searching && !searched && !error}
		{@render listSkeleton(4)}
	{:else if !searching && !loaded && !error}
		{@render listSkeleton(6)}
	{:else if searching && searched && results.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><MagnifyingGlassIcon /></Empty.Media>
				<Empty.Title>No results</Empty.Title>
				<Empty.Description>No mail matches "{query.trim()}". Try fewer or different words.</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				<Button variant="outline" onclick={() => (query = '')}>Clear search</Button>
			</Empty.Content>
		</Empty.Root>
	{:else if !searching && loaded && threads.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><TrayIcon /></Empty.Media>
				<Empty.Title>{category || scope === 'all' ? 'No mail in this view' : 'Inbox is empty'}</Empty.Title>
				<Empty.Description>
					{category || scope === 'all'
						? 'Nothing matches this filter. Pick another category or scope.'
						: 'No mail synced yet. Connect an account and sync to pull mail in.'}
				</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				{#if category || scope === 'all'}
					<Button
						variant="outline"
						onclick={() => {
							category = undefined;
							scope = 'inbox';
							reload();
						}}
					>
						Show inbox
					</Button>
				{:else}
					<Button variant="outline" href="/connectors">Open Connectors</Button>
				{/if}
			</Empty.Content>
		</Empty.Root>
	{/if}

	<Item.Group class="gap-2">
		{#each rows as thread (thread.id)}
			<Item.Root variant="outline">
				{#snippet child({ props })}
					<a href={`/inbox/${thread.id}`} {...props}>
						<Item.Media class="self-start">
							<Avatar.Root>
								<Avatar.Fallback>{initials(sender(thread))}</Avatar.Fallback>
							</Avatar.Root>
						</Item.Media>
						<Item.Content class="min-w-0">
							<div class="flex items-baseline justify-between gap-3">
								<span class="truncate text-xs {thread.unread ? 'font-semibold text-foreground' : 'text-muted-foreground'}">
									{sender(thread)}
								</span>
								<time class="shrink-0 text-xs text-muted-foreground" datetime={iso(thread.lastMessageAt)}>
									{when(thread.lastMessageAt)}
								</time>
							</div>
							<Item.Title class="w-full">
								<span class="min-w-0 truncate {thread.unread ? 'font-semibold' : 'font-normal'}">
									{thread.subject || '(no subject)'}
								</span>
								{#if thread.messageCount > 1}
									<Badge variant="secondary" aria-label={`${thread.messageCount} messages`}>{thread.messageCount}</Badge>
								{/if}
								{#if thread.unread}
									<span class="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true"></span>
									<span class="sr-only">Unread</span>
								{/if}
							</Item.Title>
							{#if thread.match?.highlight}
								<p class="truncate text-sm text-muted-foreground">
									{#each highlightParts(thread.match.highlight) as seg, i (i)}{#if seg.hit}<mark class="bg-primary/20 text-foreground">{seg.part}</mark>{:else}{seg.part}{/if}{/each}
								</p>
							{:else}
								<p class="truncate text-sm text-muted-foreground">{thread.snippet ?? ''}</p>
							{/if}
							{#if thread.summary}
								<p class="line-clamp-2 text-xs text-muted-foreground">{thread.summary}</p>
							{/if}
							{#if thread.triageCategory || thread.triageScore !== null}
								<div class="flex flex-wrap items-center gap-2 pt-0.5 text-xs">
									{#if thread.triageCategory}<Badge variant="outline">{thread.triageCategory}</Badge>{/if}
									{#if thread.triageScore !== null}
										<span class="text-muted-foreground">score {thread.triageScore}</span>
									{/if}
								</div>
							{/if}
						</Item.Content>
					</a>
				{/snippet}
			</Item.Root>
		{/each}
	</Item.Group>

	{#if !searching && nextCursor !== null}
		<Button variant="outline" class="w-full sm:w-auto" disabled={busy !== null} onclick={loadMore}>
			{#if busy === 'more'}<Spinner />{/if}
			Load more
		</Button>
	{/if}
</div>
