<script lang="ts">
	import { page } from '$app/state';
	import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
	import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
	import NotePencilIcon from 'phosphor-svelte/lib/NotePencil';
	import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
	import TrashIcon from 'phosphor-svelte/lib/Trash';
	import TrayIcon from 'phosphor-svelte/lib/Tray';
	import UserFocusIcon from 'phosphor-svelte/lib/UserFocus';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import ContactForm from '#lib/components/contact-form.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as Item from '#lib/components/ui/item/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { client } from '#lib/orpc.js';

	type Detail = Awaited<ReturnType<typeof client.contacts.get>>;
	type Thread = Detail['threads'][number];
	type Event = Detail['events'][number];

	let detail = $state.raw<Detail | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let requestId = 0;
	let editing = $state(false);
	let editKey = $state(0);
	let editBusy = $state(false);
	let editError = $state<string | null>(null);
	let deleting = $state(false);
	let selectedEditCardId = $state<string | null>(null);
	let selectedDeleteCardId = $state<string | null>(null);
	const editCard = $derived(
		detail?.cards.find((card) => card.id === selectedEditCardId) ?? detail?.cards[0] ?? null
	);
	const deleteCard = $derived(
		detail?.cards.find((card) => card.id === selectedDeleteCardId) ?? detail?.cards[0] ?? null
	);
	const multipleCards = $derived((detail?.cards.length ?? 0) > 1);
	const cardLabel = (card: Detail['cards'][number]) => {
		const email = card.emails[0]?.value;
		return `${card.displayName}${email ? `, ${email}` : ''}, ${card.addressBook}`;
	};

	const initials = (name: string) =>
		name.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 2).toUpperCase() || '?';
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'No date';
	const iso = (date: Date | string | null) => (date ? new Date(date).toISOString() : undefined);
	const sender = (thread: Thread) =>
		thread.participants[0]?.name || thread.participants[0]?.address || '(unknown)';
	const phoneHref = (value: string) => `tel:${value.replace(/[^\d+]/g, '')}`;
	const phoneKey = (phone: Detail['phones'][number]) => `${phone.type ?? ''}\u0000${phone.value}`;
	const eventStatus = (event: Event) => event.status?.toUpperCase() ?? null;
	const isUpcoming = (event: Event) => new Date(event.end).getTime() >= Date.now();
	const upcoming = $derived(detail ? detail.events.filter(isUpcoming) : []);
	const past = $derived(detail ? detail.events.filter((event) => !isUpcoming(event)).toReversed() : []);
	const events = $derived([...upcoming, ...past]);

	function eventWhen(event: Event) {
		const start = new Date(event.start);
		const end = new Date(event.end);
		if (event.allDay) {
			return start.toLocaleDateString(undefined, {
				weekday: 'short',
				month: 'short',
				day: 'numeric',
				year: 'numeric'
			});
		}
		const day = start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
		const startTime = start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
		const endTime = end.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
		if (start.toDateString() === end.toDateString()) return `${day}, ${startTime} to ${endTime}`;
		const endDay = end.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
		return `${day}, ${startTime} to ${endDay}, ${endTime}`;
	}

	$effect(() => {
		const id = page.params.id;
		if (!id) return;
		untrack(() => load(id));
	});

	async function load(id: string) {
		const request = ++requestId;
		loading = true;
		error = null;
		if (detail?.id !== id) detail = null;
		try {
			const result = await client.contacts.get({ id });
			if (request !== requestId) return;
			detail = result;
		} catch (err) {
			if (request !== requestId) return;
			detail = null;
			error = (err as Error).message;
		} finally {
			if (request === requestId) loading = false;
		}
	}

	function openEdit() {
		selectedEditCardId = detail?.cards[0]?.id ?? null;
		editKey += 1;
		editError = null;
		editing = true;
	}

	function openDelete() {
		selectedDeleteCardId = detail?.cards[0]?.id ?? null;
		deleting = true;
	}

	async function saveEdit(draft: {
		displayName: string;
		firstName: string;
		lastName: string;
		organization: string;
		emails: { value: string; type?: string }[];
		phones: { value: string; type?: string }[];
		notes: string;
	}) {
		if (!editCard) return;
		editBusy = true;
		editError = null;
		try {
			await client.contacts.edit({ id: editCard.id, contact: draft });
			editing = false;
			toast.success('Edit proposal sent to Approvals', {
				description: 'Approve it there to update your address book.'
			});
		} catch (err) {
			editError = (err as Error).message;
		} finally {
			editBusy = false;
		}
	}

	async function deleteContact() {
		if (!deleteCard) return;
		try {
			await client.contacts.delete({ id: deleteCard.id });
			deleting = false;
			toast.success('Delete proposal sent to Approvals', {
				description: 'Approve it there to remove the selected address book entry.'
			});
		} catch (err) {
			toast.error((err as Error).message);
		}
	}
</script>

<div class="mx-auto flex w-full max-w-3xl flex-col gap-5 p-4 md:p-6">
	<Button variant="ghost" size="sm" href="/contacts" class="-ml-2 self-start">
		<ArrowLeftIcon data-icon="inline-start" />Back to contacts
	</Button>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Couldn't load this contact</Alert.Title>
			<Alert.Description>{error}</Alert.Description>
			<Alert.Action>
				<Button
					variant="outline"
					size="sm"
					disabled={loading}
					onclick={() => {
						if (page.params.id) load(page.params.id);
					}}
				>
					Retry
				</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	{#if loading && !detail && !error}
		<div class="flex flex-col gap-3" role="status">
			<span class="sr-only">Loading contact</span>
			<Skeleton class="h-8 w-1/2" aria-hidden="true" />
			<Skeleton class="h-32 w-full" aria-hidden="true" />
			<Skeleton class="h-40 w-full" aria-hidden="true" />
		</div>
	{/if}

	{#if detail}
		<header class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
			<div class="flex min-w-0 items-start gap-3">
				<Avatar.Root class="size-12 shrink-0">
					<Avatar.Fallback>{initials(detail.displayName)}</Avatar.Fallback>
				</Avatar.Root>
				<div class="flex min-w-0 flex-col gap-1">
					<h1 class="font-heading text-2xl font-medium wrap-break-word">{detail.displayName}</h1>
					{#if detail.organization}
						<p class="text-sm text-muted-foreground">{detail.organization}</p>
					{/if}
					<div class="flex flex-wrap items-center gap-1.5">
						{#if detail.fromAddressBook}
							<Badge variant="secondary">Address book</Badge>
						{/if}
						{#if detail.fromMail}
							<Badge variant="outline">Mail history</Badge>
						{/if}
					</div>
				</div>
			</div>
			<div class="flex shrink-0 flex-col gap-2 text-sm sm:items-end">
				<div class="flex flex-col gap-1 sm:items-end">
					<span class="text-xs text-muted-foreground">Last interaction</span>
					<span>{detail.lastInteractionAt ? when(detail.lastInteractionAt) : 'No interaction yet'}</span>
				</div>
				{#if editCard}
					<div class="flex flex-wrap gap-2">
						<Button variant="outline" size="sm" onclick={openEdit}>
							<PencilSimpleIcon data-icon="inline-start" />Edit
						</Button>
						<Button variant="destructive" size="sm" onclick={openDelete}>
							<TrashIcon data-icon="inline-start" />Delete
						</Button>
					</div>
				{/if}
			</div>
		</header>

		{#if detail.possibleMatches.length}
			<Card.Root>
				<Card.Header>
					<Card.Title class="flex items-center gap-2">
						<UserFocusIcon class="size-4 shrink-0 text-muted-foreground" />
						Possible match
					</Card.Title>
					<Card.Description>
						Same name, different address. These contacts stay separate and were not merged.
					</Card.Description>
				</Card.Header>
				<Card.Content>
					<ul class="flex flex-col gap-2">
						{#each detail.possibleMatches as match (match.id)}
							<li>
								<a
									href={`/contacts/${match.id}`}
									class="flex flex-wrap items-baseline gap-x-2 underline-offset-4 hover:underline"
								>
									<span class="font-medium">{match.displayName}</span>
									{#if match.email}
										<span class="text-xs text-muted-foreground">{match.email}</span>
									{/if}
								</a>
							</li>
						{/each}
					</ul>
					{#if detail.possibleMatchCount > detail.possibleMatches.length}
						<p class="mt-2 text-xs text-muted-foreground">
							and {detail.possibleMatchCount - detail.possibleMatches.length} more with the same
							name.
						</p>
					{/if}
				</Card.Content>
			</Card.Root>
		{/if}

		<Card.Root>
			<Card.Header>
				<Card.Title>Details</Card.Title>
			</Card.Header>
			<Card.Content>
				{#if detail.emails.length || detail.phones.length || detail.organization || detail.notes}
					<dl class="grid gap-x-6 gap-y-3 sm:grid-cols-[8rem_1fr]">
						{#if detail.emails.length}
							<dt class="text-xs text-muted-foreground">Email</dt>
							<dd class="flex flex-col gap-1 text-sm">
								{#each detail.emails as email (email)}
									<a href={`mailto:${email}`} class="w-fit break-all underline-offset-4 hover:underline">
										{email}
									</a>
								{/each}
							</dd>
						{/if}
						{#if detail.phones.length}
							<dt class="text-xs text-muted-foreground">Phone</dt>
							<dd class="flex flex-col gap-1 text-sm">
								{#each detail.phones as phone (phoneKey(phone))}
									<span class="flex flex-wrap items-baseline gap-x-2">
										<a href={phoneHref(phone.value)} class="w-fit underline-offset-4 hover:underline">
											{phone.value}
										</a>
										{#if phone.type}
											<span class="text-xs text-muted-foreground">{phone.type}</span>
										{/if}
									</span>
								{/each}
							</dd>
						{/if}
						{#if detail.organization}
							<dt class="text-xs text-muted-foreground">Organization</dt>
							<dd class="text-sm">{detail.organization}</dd>
						{/if}
						{#if detail.notes}
							<dt class="text-xs text-muted-foreground">Address book note</dt>
							<dd class="text-sm wrap-break-word whitespace-pre-wrap">{detail.notes}</dd>
						{/if}
					</dl>
				{:else}
					<p class="text-sm text-muted-foreground">No details beyond this address yet.</p>
				{/if}
			</Card.Content>
		</Card.Root>

		<section class="flex flex-col gap-3">
			<div class="flex items-baseline justify-between gap-3">
				<h2 class="font-heading text-lg font-medium">Linked notes</h2>
				{#if detail.linkedNotes.length}
					<span class="text-xs text-muted-foreground">{detail.linkedNotes.length}</span>
				{/if}
			</div>
			{#if detail.linkedNotes.length}
				<ul class="flex flex-col gap-2">
					{#each detail.linkedNotes as note (note.id)}
						<li class="rounded-lg border p-3">
							<p class="text-sm wrap-break-word whitespace-pre-wrap">{note.content}</p>
							<time class="text-xs text-muted-foreground" datetime={iso(note.createdAt)}>
								{when(note.createdAt)}
							</time>
						</li>
					{/each}
				</ul>
			{:else}
				<Empty.Root class="border">
					<Empty.Header>
						<Empty.Media variant="icon"><NotePencilIcon /></Empty.Media>
						<Empty.Title>No linked notes</Empty.Title>
						<Empty.Description>
							{#if detail.cardIds.length === 0}
								Notes link to address book contacts. Notes on this contact's messages appear
								on those mail threads.
							{:else}
								Ask Atlas in chat to take a note or link one to this contact.
							{/if}
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{/if}
		</section>

		<section class="flex flex-col gap-3">
			<div class="flex items-baseline justify-between gap-3">
				<h2 class="font-heading text-lg font-medium">Mail threads</h2>
				{#if detail.threads.length}
					<span class="text-xs text-muted-foreground">
						{detail.threads.length}{detail.hasMoreThreads ? '+' : ''}
					</span>
				{/if}
			</div>
			{#if detail.threads.length === 0}
				<Empty.Root class="border">
					<Empty.Header>
						<Empty.Media variant="icon"><TrayIcon /></Empty.Media>
						<Empty.Title>No threads yet</Empty.Title>
						<Empty.Description>
							Mail from or to this contact appears here after the account syncs.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{:else}
				<Item.Group class="gap-2">
					{#each detail.threads as thread (thread.id)}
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
											<span
												class="truncate text-xs {thread.unread
													? 'font-semibold text-foreground'
													: 'text-muted-foreground'}"
											>
												{sender(thread)}
											</span>
											<time
												class="shrink-0 text-xs text-muted-foreground"
												datetime={iso(thread.lastMessageAt)}
											>
												{when(thread.lastMessageAt)}
											</time>
										</div>
										<Item.Title class="w-full">
											<span class="min-w-0 truncate {thread.unread ? 'font-semibold' : 'font-normal'}">
												{thread.subject || '(no subject)'}
											</span>
											{#if thread.messageCount > 1}
												<Badge variant="secondary" aria-label={`${thread.messageCount} messages`}>
													{thread.messageCount}
												</Badge>
											{/if}
											{#if thread.unread}
												<span class="size-2 shrink-0 rounded-full bg-primary" aria-hidden="true"></span>
												<span class="sr-only">Unread</span>
											{/if}
										</Item.Title>
										{#if thread.snippet}
											<p class="truncate text-sm text-muted-foreground">{thread.snippet}</p>
										{/if}
									</Item.Content>
								</a>
							{/snippet}
						</Item.Root>
					{/each}
				</Item.Group>
				{#if detail.hasMoreThreads}
					<p class="text-xs text-muted-foreground">
						Showing the {detail.threads.length} most recent threads.
					</p>
				{/if}
			{/if}
		</section>

		<section class="flex flex-col gap-3">
			<div class="flex items-baseline justify-between gap-3">
				<h2 class="font-heading text-lg font-medium">Events</h2>
				{#if detail.events.length}
					<span class="text-xs text-muted-foreground">{detail.events.length}</span>
				{/if}
			</div>
			{#if events.length === 0}
				<Empty.Root class="border">
					<Empty.Header>
						<Empty.Media variant="icon"><CalendarBlankIcon /></Empty.Media>
						<Empty.Title>No events</Empty.Title>
						<Empty.Description>
							Events where this contact is the organizer or an attendee appear here.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{:else}
				<Item.Group class="gap-2">
					{#each events as event (event.id)}
						<Item.Root variant="outline">
							<Item.Media class="self-start">
								<CalendarBlankIcon class="text-muted-foreground" />
							</Item.Media>
							<Item.Content class="min-w-0">
								<div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
									<Item.Title class="min-w-0">{event.summary || '(no title)'}</Item.Title>
									<span class="shrink-0 text-xs text-muted-foreground">{eventWhen(event)}</span>
								</div>
								<Item.Description class="flex flex-wrap items-center gap-x-2 gap-y-1">
									{#if event.location}
										<span>{event.location}</span>
									{/if}
									<span>{event.calendarName}</span>
									{#if !isUpcoming(event)}
										<Badge variant="outline">Past</Badge>
									{/if}
									{#if eventStatus(event) === 'CANCELLED'}
										<Badge variant="destructive">Cancelled</Badge>
									{:else if eventStatus(event) === 'TENTATIVE'}
										<Badge variant="outline">Tentative</Badge>
									{/if}
								</Item.Description>
							</Item.Content>
						</Item.Root>
					{/each}
				</Item.Group>
			{/if}
		</section>
	{/if}
</div>

<Dialog.Root
	bind:open={editing}
	onOpenChange={(isOpen) => {
		if (!isOpen) {
			editing = false;
			editError = null;
		}
	}}
>
	<Dialog.Content class="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Edit contact</Dialog.Title>
			<Dialog.Description>
				The change goes to Approvals and updates your address book once you approve it.
			</Dialog.Description>
		</Dialog.Header>
		{#if editCard && detail}
			{#if multipleCards}
				<Field.Field>
					<Field.Label for="edit-card">Address book entry</Field.Label>
					<Select.Root
						type="single"
						value={editCard.id}
						onValueChange={(value) => {
							if (!value) return;
							selectedEditCardId = value;
							editKey += 1;
							editError = null;
						}}
					>
						<Select.Trigger id="edit-card" class="w-full">
							{cardLabel(editCard)}
						</Select.Trigger>
						<Select.Content>
							<Select.Group>
								{#each detail.cards as card (card.id)}
									<Select.Item value={card.id} label={cardLabel(card)} />
								{/each}
							</Select.Group>
						</Select.Content>
					</Select.Root>
					<Field.Description>
						This person has several address book entries. Only the selected entry changes; the
						others stay as they are.
					</Field.Description>
				</Field.Field>
			{/if}
			{#key editKey}
				<ContactForm
					initial={editCard}
					busy={editBusy}
					error={editError}
					oncancel={() => (editing = false)}
					onsubmit={saveEdit}
				/>
			{/key}
		{/if}
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={deleting}>
	<Dialog.Content class="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Delete this contact?</Dialog.Title>
			<Dialog.Description>
				The delete waits in Approvals. Once approved the selected address book entry is
				removed; mail history stays.
			</Dialog.Description>
		</Dialog.Header>
		{#if deleteCard && detail}
			{#if multipleCards}
				<Alert.Root>
					<WarningCircleIcon />
					<Alert.Title>This person has several address book entries</Alert.Title>
					<Alert.Description>
						Only the selected entry is removed. The other entries stay in your address book.
					</Alert.Description>
				</Alert.Root>
				<Field.Field>
					<Field.Label for="delete-card">Address book entry to remove</Field.Label>
					<Select.Root
						type="single"
						value={deleteCard.id}
						onValueChange={(value) => {
							if (value) selectedDeleteCardId = value;
						}}
					>
						<Select.Trigger id="delete-card" class="w-full">
							{cardLabel(deleteCard)}
						</Select.Trigger>
						<Select.Content>
							<Select.Group>
								{#each detail.cards as card (card.id)}
									<Select.Item value={card.id} label={cardLabel(card)} />
								{/each}
							</Select.Group>
						</Select.Content>
					</Select.Root>
				</Field.Field>
			{:else}
				<p class="text-sm text-muted-foreground">
					{cardLabel(deleteCard)} will be removed once you approve the proposal.
				</p>
			{/if}
		{/if}
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (deleting = false)}>Cancel</Button>
			<Button variant="destructive" disabled={!deleteCard} onclick={() => void deleteContact()}>
				Propose delete
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
