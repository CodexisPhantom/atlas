<script lang="ts">
	import AddressBookIcon from 'phosphor-svelte/lib/AddressBook';
	import MagnifyingGlassIcon from 'phosphor-svelte/lib/MagnifyingGlass';
	import UserFocusIcon from 'phosphor-svelte/lib/UserFocus';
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
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { client } from '#lib/orpc.js';

	type Contact = Awaited<ReturnType<typeof client.contacts.list>>['items'][number];

	let query = $state('');
	let items = $state<Contact[]>([]);
	let total = $state(0);
	let nextCursor = $state<number | null>(null);
	let loaded = $state(false);
	let busy = $state<string | null>(null);
	let error = $state<string | null>(null);
	let token = 0;

	const searching = $derived(query.trim() !== '');
	const initials = (name: string) =>
		name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 2).toUpperCase() || '?';
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'No date';
	const iso = (date: Date | string | null) => (date ? new Date(date).toISOString() : undefined);
	const primaryEmail = (contact: Contact) => contact.emails[0] ?? null;

	async function fetchList(q: string, cursor: number | undefined, append: boolean, current: number) {
		if (current !== token) return;
		error = null;
		busy = append ? 'more' : q ? 'search' : 'list';
		try {
			const page = await client.contacts.list({ query: q || undefined, cursor });
			if (current !== token) return;
			if (append) items = [...items, ...page.items];
			else items = page.items;
			total = page.total;
			nextCursor = page.nextCursor;
			loaded = true;
		} catch (err) {
			if (current !== token) return;
			error = (err as Error).message;
		} finally {
			if (current === token) busy = null;
		}
	}

	$effect(() => {
		const q = query.trim();
		token += 1;
		const current = token;
		const timer = setTimeout(
			() => untrack(() => fetchList(q, undefined, false, current)),
			q ? 300 : 0
		);
		return () => clearTimeout(timer);
	});

	function loadMore() {
		if (nextCursor === null) return;
		void fetchList(query.trim(), nextCursor, true, token);
	}

	function retry() {
		token += 1;
		void fetchList(query.trim(), undefined, false, token);
	}
</script>

{#snippet listSkeleton(count: number)}
	<div class="flex flex-col gap-2" role="status">
		<span class="sr-only">Loading contacts</span>
		{#each { length: count } as _, i (i)}
			<div class="flex items-start gap-3 rounded-lg border p-3" aria-hidden="true">
				<Skeleton class="size-8 shrink-0 rounded-full" />
				<div class="flex w-full flex-col gap-2">
					<Skeleton class="h-3 w-1/3" />
					<Skeleton class="h-3 w-2/3" />
				</div>
			</div>
		{/each}
	</div>
{/snippet}

<div class="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 md:p-6">
	<header class="flex flex-col gap-1">
		<h1 class="font-heading text-2xl font-medium">Contacts</h1>
		<p class="text-sm text-muted-foreground">
			{searching
				? `${total} ${total === 1 ? 'contact matches' : 'contacts match'} your search.`
				: 'One entry per person, built from your address books and mail history.'}
		</p>
	</header>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Couldn't load contacts</Alert.Title>
			<Alert.Description>{error}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" disabled={busy !== null} onclick={retry}>
					Retry
				</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	<InputGroup.Root>
		<InputGroup.Addon>
			{#if busy === 'search'}<Spinner />{:else}<MagnifyingGlassIcon />{/if}
		</InputGroup.Addon>
		<InputGroup.Input
			type="search"
			placeholder="Search contacts"
			aria-label="Search contacts"
			bind:value={query}
		/>
		{#if searching}
			<InputGroup.Addon align="inline-end">
				<InputGroup.Button
					size="icon-xs"
					aria-label="Clear search"
					title="Clear search"
					onclick={() => (query = '')}
				>
					<XIcon />
				</InputGroup.Button>
			</InputGroup.Addon>
		{/if}
	</InputGroup.Root>

	{#if !loaded && !error}
		{@render listSkeleton(5)}
	{:else if loaded && items.length === 0 && searching}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><MagnifyingGlassIcon /></Empty.Media>
				<Empty.Title>No contacts match</Empty.Title>
				<Empty.Description>
					Nothing matches "{query.trim()}". Try a name, an organization or an email address.
				</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				<Button variant="outline" onclick={() => (query = '')}>Clear search</Button>
			</Empty.Content>
		</Empty.Root>
	{:else if loaded && items.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><AddressBookIcon /></Empty.Media>
				<Empty.Title>No contacts yet</Empty.Title>
				<Empty.Description>
					Connect an address book or sync mail to build the contact list.
				</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				<Button variant="outline" href="/connectors">Open Connectors</Button>
			</Empty.Content>
		</Empty.Root>
	{/if}

	<Item.Group class="gap-2">
		{#each items as contact (contact.id)}
			<Item.Root variant="outline">
				{#snippet child({ props })}
					<a href={`/contacts/${contact.id}`} {...props}>
						<Item.Media class="self-start">
							<Avatar.Root>
								<Avatar.Fallback>{initials(contact.displayName)}</Avatar.Fallback>
							</Avatar.Root>
						</Item.Media>
						<Item.Content class="min-w-0">
							<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
								<Item.Title class="min-w-0 truncate">{contact.displayName}</Item.Title>
								{#if contact.lastInteractionAt}
									<time
										class="shrink-0 text-xs text-muted-foreground"
										datetime={iso(contact.lastInteractionAt)}
									>
										{when(contact.lastInteractionAt)}
									</time>
								{/if}
							</div>
							{#if contact.organization || primaryEmail(contact)}
								<div
									class="flex min-w-0 flex-wrap items-center gap-x-2 text-sm text-muted-foreground"
								>
									{#if contact.organization}
										<span class="truncate">{contact.organization}</span>
									{/if}
									{#if primaryEmail(contact)}
										<span class="truncate">{primaryEmail(contact)}</span>
									{/if}
								</div>
							{/if}
							<div class="flex flex-wrap items-center gap-1.5 pt-0.5">
								{#if contact.fromAddressBook}
									<Badge variant="secondary">Address book</Badge>
								{/if}
								{#if contact.fromMail}
									<Badge variant="outline">Mail</Badge>
								{/if}
							</div>
							{#if contact.possibleMatches.length}
								<p class="flex items-start gap-1.5 text-xs text-muted-foreground">
									<UserFocusIcon class="mt-0.5 size-3.5 shrink-0" />
									<span>
										Possible match with {contact.possibleMatches
											.map((match) => match.displayName)
											.join(', ')}. Kept separate.
									</span>
								</p>
							{/if}
						</Item.Content>
					</a>
				{/snippet}
			</Item.Root>
		{/each}
	</Item.Group>

	{#if nextCursor !== null}
		<Button variant="outline" class="w-full sm:w-auto" disabled={busy !== null} onclick={loadMore}>
			{#if busy === 'more'}<Spinner />{/if}
			Load more
		</Button>
	{/if}
</div>
