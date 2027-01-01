<script lang="ts">
	import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
	import CheckIcon from 'phosphor-svelte/lib/Check';
	import CopyIcon from 'phosphor-svelte/lib/Copy';
	import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import ConfirmDialog from '#lib/components/confirm-dialog.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { client, orpc } from '#lib/orpc.js';

	type Proposal = Awaited<ReturnType<typeof client.approvals.list>>[number];
	// Chat-made proposals can carry `to` as a string and `body` instead of `text`, so read loosely.
	type SendEmail = { from?: string; to?: string | string[]; cc?: string | string[]; subject?: string; text?: string; body?: string };
	type ContactField = { value?: string; type?: string };
	type ContactSnapshot = {
		displayName?: string;
		firstName?: string | null;
		lastName?: string | null;
		organization?: string | null;
		emails?: ContactField[];
		phones?: ContactField[];
		notes?: string | null;
	};
	type CreateEvent = {
		summary?: string;
		start?: string;
		end?: string;
		allDay?: boolean;
		location?: string;
		attendees?: unknown;
		description?: string;
	};
	const list = (value: unknown) =>
		(Array.isArray(value) ? value : typeof value === 'string' && value ? [value] : []).map(String);
	const snapshot = (value: unknown): ContactSnapshot | null =>
		value && typeof value === 'object' && !Array.isArray(value) ? (value as ContactSnapshot) : null;
	const textOf = (value: unknown) =>
		typeof value === 'string' ? value : value == null ? '' : String(value);
	const fieldList = (fields: unknown) => {
		const items = Array.isArray(fields)
			? fields
			: typeof fields === 'string' && fields
				? [fields]
				: [];
		return (
			items
				.map((field) => {
					if (typeof field === 'string') return field.trim();
					if (!field || typeof field !== 'object') return '';
					const value = (field as ContactField).value;
					const type = (field as ContactField).type;
					if (typeof value !== 'string' || !value.trim()) return '';
					return typeof type === 'string' && type.trim() ? `${value} (${type})` : value;
				})
				.filter(Boolean)
				.join(', ') || 'none'
		);
	};
	const eventAttendees = (value: unknown): string[] => {
		const entries = Array.isArray(value)
			? value
			: typeof value === 'string' && value.trim()
				? value.split(',').map((item) => item.trim())
				: [];
		return entries
			.map((entry) => {
				if (typeof entry === 'string') return entry.trim();
				if (!entry || typeof entry !== 'object') return '';
				const record = entry as { email?: unknown; name?: unknown };
				const name = textOf(record.name).trim();
				const email = textOf(record.email).trim();
				if (name && email) return `${name} <${email}>`;
				return email || name;
			})
			.filter(Boolean);
	};
	const hasEventAttendees = (payload: Record<string, unknown>) =>
		eventAttendees((payload as CreateEvent).attendees).length > 0;
	const formatEventDate = (value: unknown, allDay: boolean): string => {
		const raw = textOf(value).trim();
		if (!raw) return 'Not set';
		const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
		if (allDay && dateOnly) {
			const date = new Date(Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3])));
			return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
		}
		if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
			const date = new Date(`${raw}T00:00:00Z`);
			return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
		}
		const date = new Date(raw);
		if (Number.isNaN(date.getTime())) return raw;
		return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
	};
	const contactLines = (contact: ContactSnapshot): [string, string][] => [
		['Name', textOf(contact.displayName) || 'none'],
		...(typeof contact.firstName === 'string' && contact.firstName
			? ([['First name', contact.firstName]] as [string, string][])
			: []),
		...(typeof contact.lastName === 'string' && contact.lastName
			? ([['Last name', contact.lastName]] as [string, string][])
			: []),
		['Emails', fieldList(contact.emails)],
		['Phones', fieldList(contact.phones)],
		['Organization', textOf(contact.organization) || 'none'],
		...(typeof contact.notes === 'string' && contact.notes
			? ([['Notes', contact.notes]] as [string, string][])
			: [])
	];
	const contactDiff = (
		before: ContactSnapshot,
		after: ContactSnapshot
	): [string, string, string][] =>
		(
			[
				['Name', textOf(before.displayName) || 'none', textOf(after.displayName) || 'none'],
				['First name', textOf(before.firstName) || 'none', textOf(after.firstName) || 'none'],
				['Last name', textOf(before.lastName) || 'none', textOf(after.lastName) || 'none'],
				['Emails', fieldList(before.emails), fieldList(after.emails)],
				['Phones', fieldList(before.phones), fieldList(after.phones)],
				[
					'Organization',
					textOf(before.organization) || 'none',
					textOf(after.organization) || 'none'
				],
				['Notes', textOf(before.notes) || 'none', textOf(after.notes) || 'none']
			] as [string, string, string][]
		).filter(([, oldValue, newValue]) => oldValue !== newValue);

	const queryClient = useQueryClient();
	const listKey = orpc.approvals.list.queryKey();
	const proposalsQuery = createQuery(() => orpc.approvals.list.queryOptions());

	const proposals = $derived(proposalsQuery.data ?? []);
	const open = $derived(
		proposals
			.filter((p) => p.status === 'pending' || p.status === 'edited')
			.sort((a, b) => Number(a.status === 'edited') - Number(b.status === 'edited'))
	);
	const done = $derived(proposals.filter((p) => p.status !== 'pending' && p.status !== 'edited'));

	let editing = $state<{ id: string; summary: string; payload: string } | null>(null);
	let editError = $state<string | null>(null);
	let rejecting = $state<string | null>(null);
	let approving = $state<{ id: string; updatedAt: Proposal['updatedAt']; actionType: string } | null>(null);
	let liveError = $state<string | null>(null);
	let copied = $state<string | null>(null);
	let expanded = $state<Record<string, boolean>>({});

	const approveMutation = createMutation(() => ({
		...orpc.approvals.approve.mutationOptions(),
		onSettled: () => queryClient.invalidateQueries({ queryKey: listKey })
	}));
	const rejectMutation = createMutation(() => ({
		...orpc.approvals.reject.mutationOptions(),
		onSettled: () => queryClient.invalidateQueries({ queryKey: listKey })
	}));
	const editMutation = createMutation(() => ({
		...orpc.approvals.edit.mutationOptions(),
		onSettled: () => queryClient.invalidateQueries({ queryKey: listKey })
	}));

	const actionError = $derived(
		approveMutation.error?.message ?? rejectMutation.error?.message ?? editMutation.error?.message ?? null
	);

	const statusVariant = (status: Proposal['status']) =>
		status === 'executed'
			? 'default'
			: status === 'pending' || status === 'edited'
				? 'secondary'
				: status === 'approved'
					? 'outline'
					: 'destructive';

	const actionLabels: Record<string, string> = {
		send_email: 'Send email',
		create_task: 'Create task',
		prioritize_task: 'Prioritize task',
		set_task_due_date: 'Set due date',
		complete_task: 'Complete task',
		create_contact: 'Create contact',
		edit_contact: 'Edit contact',
		delete_contact: 'Delete contact',
		create_event: 'Create event',
		create_note: 'Create note',
		link_note: 'Link note'
	};
	const actionLabel = (actionType: string) =>
		actionLabels[actionType] ?? actionType.replaceAll('_', ' ');

	function upsert(list: Proposal[], proposal: Proposal): Proposal[] {
		const index = list.findIndex((p) => p.id === proposal.id);
		if (index === -1) return [proposal, ...list];
		return list.map((p, i) => (i === index ? proposal : p));
	}

	// Initial fetch comes from the query, then live changes from every surface over SSE.
	$effect(() => {
		const controller = new AbortController();
		(async () => {
			try {
				const updates = await client.approvals.subscribe(undefined, { signal: controller.signal });
				for await (const proposal of updates) {
					queryClient.setQueryData(listKey, (list) =>
						list ? upsert(list, proposal) : list
					);
				}
			} catch (err) {
				if (!controller.signal.aborted) liveError = (err as Error).message;
			}
		})();
		return () => controller.abort();
	});

	function approve(proposal: Pick<Proposal, 'id' | 'updatedAt'>) {
		approveMutation.mutate({ id: proposal.id, updatedAt: proposal.updatedAt });
	}

	function onApproveClick(proposal: Proposal) {
		if (
			proposal.actionType === 'send_email' ||
			proposal.actionType === 'delete_contact' ||
			(proposal.actionType === 'create_event' && hasEventAttendees(proposal.payload))
		) {
			approving = {
				id: proposal.id,
				updatedAt: proposal.updatedAt,
				actionType: proposal.actionType
			};
		} else approve(proposal);
	}

	const approvingDeleteContact = $derived(approving?.actionType === 'delete_contact');
	const approvingCreateEvent = $derived(approving?.actionType === 'create_event');

	function confirmApprove() {
		const proposal = approving;
		approving = null;
		if (proposal) approve(proposal);
	}

	function reject() {
		const id = rejecting;
		rejecting = null;
		if (id) rejectMutation.mutate({ id });
	}

	function openEdit(proposal: Proposal) {
		editError = null;
		editing = {
			id: proposal.id,
			summary: proposal.summary,
			payload: JSON.stringify(proposal.payload, null, 2)
		};
	}

	function saveEdit() {
		if (!editing) return;
		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(editing.payload);
		} catch {
			editError = 'Payload must be valid JSON';
			return;
		}
		editError = null;
		editMutation.mutate(
			{ id: editing.id, summary: editing.summary, payload },
			{ onSuccess: () => (editing = null) }
		);
	}

	async function copyPayload(id: string, json: string) {
		try {
			await navigator.clipboard.writeText(json);
			copied = id;
			setTimeout(() => {
				if (copied === id) copied = null;
			}, 2000);
		} catch {
			liveError = 'Could not copy the payload';
		}
	}
</script>

{#snippet card(proposal: Proposal, actions: boolean)}
	{@const busy = approveMutation.isPending && approveMutation.variables?.id === proposal.id}
	<Card.Root>
		<Card.Header>
			<Card.Title class="pr-20">{proposal.summary}</Card.Title>
			<Card.Description>{actionLabel(proposal.actionType)} · {proposal.actor}</Card.Description>
			<Card.Action><Badge variant={statusVariant(proposal.status)}>{proposal.status}</Badge></Card.Action>
		</Card.Header>
		<Card.Content class="space-y-3">
			{#if proposal.actionType === 'send_email'}
				{@const mail = proposal.payload as SendEmail}
				{@const to = list(mail.to)}
				{@const cc = list(mail.cc)}
				{@const text = String(mail.text ?? mail.body ?? '')}
				<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
					<dt class="text-muted-foreground">From</dt>
					<dd class="break-all">{mail.from}</dd>
					<dt class="text-muted-foreground">To</dt>
					<dd class="break-all">{to.join(', ')}</dd>
					{#if cc.length}
						<dt class="text-muted-foreground">Cc</dt>
						<dd class="break-all">{cc.join(', ')}</dd>
					{/if}
					<dt class="text-muted-foreground">Subject</dt>
					<dd class="font-medium">{mail.subject}</dd>
				</dl>
				<div class="rounded-lg border bg-muted/40 px-3 py-2 text-sm">
					<p class="whitespace-pre-wrap" class:line-clamp-4={!expanded[proposal.id]}>
						{text}
					</p>
					{#if text.length > 240}
						<Button
							variant="link"
							size="xs"
							class="mt-1 h-auto px-0 text-muted-foreground"
							aria-expanded={!!expanded[proposal.id]}
							onclick={() => (expanded[proposal.id] = !expanded[proposal.id])}
						>
							{expanded[proposal.id] ? 'Show less' : 'Show full message'}
						</Button>
					{/if}
				</div>
			{:else if proposal.actionType.endsWith('_contact')}
				{@const before = snapshot(proposal.payload.before)}
				{@const after = snapshot(proposal.payload.after)}
				{#if before && !after}
					<p class="text-xs text-muted-foreground">Removes the address book entry.</p>
					<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
						{#each contactLines(before) as [label, value] (label)}
							<dt class="text-muted-foreground">{label}</dt>
							<dd class={label === 'Notes' ? 'wrap-break-word whitespace-pre-wrap' : 'break-all'}>{value}</dd>
						{/each}
					</dl>
				{:else if !before && after}
					<p class="text-xs text-muted-foreground">New contact.</p>
					<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
						{#each contactLines(after) as [label, value] (label)}
							<dt class="text-muted-foreground">{label}</dt>
							<dd class={label === 'Notes' ? 'wrap-break-word whitespace-pre-wrap' : 'break-all'}>{value}</dd>
						{/each}
					</dl>
				{:else if before && after}
					{@const changes = contactDiff(before, after)}
					{#if changes.length}
						<div class="flex flex-col gap-3 text-sm">
							{#each changes as [label, oldValue, newValue] (label)}
								<div class="rounded-lg border bg-muted/40 px-3 py-2">
									<span class="text-xs text-muted-foreground">{label}</span>
									<dl class="mt-1 flex flex-col gap-1">
										<div class="flex flex-col gap-0.5">
											<dt class="text-xs text-muted-foreground">Before</dt>
											<dd
												class={label === 'Notes'
													? 'wrap-break-word whitespace-pre-wrap text-muted-foreground'
													: 'break-all text-muted-foreground'}
											>
												<del>{oldValue}</del>
											</dd>
										</div>
										<div class="flex flex-col gap-0.5">
											<dt class="text-xs text-muted-foreground">After</dt>
											<dd
												class={label === 'Notes'
													? 'wrap-break-word whitespace-pre-wrap font-medium'
													: 'break-all font-medium'}
											>
												<ins class="no-underline">{newValue}</ins>
											</dd>
										</div>
									</dl>
								</div>
							{/each}
						</div>
					{:else if proposal.preview}
						<p class="whitespace-pre-wrap rounded-lg border bg-muted/40 px-3 py-2 text-sm">
							{proposal.preview}
						</p>
					{:else}
						<p class="text-xs text-muted-foreground">No changes in this proposal.</p>
					{/if}
				{:else if proposal.preview}
					<p class="whitespace-pre-wrap rounded-lg border bg-muted/40 px-3 py-2 text-sm">{proposal.preview}</p>
				{/if}
			{:else if proposal.actionType === 'create_event'}
				{@const event = proposal.payload as CreateEvent}
				{@const allDay = event.allDay === true}
				{@const attendees = eventAttendees(event.attendees)}
				{@const location = textOf(event.location).trim()}
				{@const description = textOf(event.description).trim()}
				<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
					<dt class="text-muted-foreground">Summary</dt>
					<dd class="font-medium">{textOf(event.summary).trim() || 'Untitled event'}</dd>
					<dt class="text-muted-foreground">All day</dt>
					<dd>{allDay ? 'Yes' : 'No'}</dd>
					<dt class="text-muted-foreground">Start</dt>
					<dd>{formatEventDate(event.start, allDay)}</dd>
					<dt class="text-muted-foreground">End</dt>
					<dd>{formatEventDate(event.end, allDay)}</dd>
					{#if location}
						<dt class="text-muted-foreground">Location</dt>
						<dd class="break-all">{location}</dd>
					{/if}
					{#if attendees.length}
						<dt class="text-muted-foreground">Attendees</dt>
						<dd class="break-all">{attendees.join(', ')}</dd>
					{/if}
					{#if description}
						<dt class="text-muted-foreground">Description</dt>
						<dd class="wrap-break-word whitespace-pre-wrap">{description}</dd>
					{/if}
				</dl>
			{:else}
				{@const json = JSON.stringify(proposal.payload, null, 2)}
				{#if proposal.preview}
					<p class="whitespace-pre-wrap rounded-lg border bg-muted/40 px-3 py-2 text-sm">{proposal.preview}</p>
				{/if}
				<div class="flex flex-col gap-1">
					<div class="flex items-center justify-between">
						<span class="text-xs text-muted-foreground">Payload</span>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label="Copy payload"
							title="Copy payload"
							onclick={() => copyPayload(proposal.id, json)}
						>
							{#if copied === proposal.id}<CheckIcon />{:else}<CopyIcon />{/if}
						</Button>
					</div>
					<pre class="max-h-64 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs">{json}</pre>
				</div>
			{/if}
			{#if proposal.error}
				<Alert.Root variant="destructive">
					<WarningCircleIcon />
					<Alert.Title>{proposal.error}</Alert.Title>
				</Alert.Root>
			{/if}
		</Card.Content>
		{#if actions}
			<Card.Footer class="flex-col gap-2 sm:flex-row">
				<Button
					class="h-10 w-full sm:h-8 sm:w-auto"
					disabled={busy}
					onclick={() => onApproveClick(proposal)}
				>
					{#if busy}<Spinner />{/if}
					{busy ? 'Approving…' : 'Approve'}
				</Button>
				<Button
					variant="outline"
					class="h-10 w-full sm:h-8 sm:w-auto"
					onclick={() => openEdit(proposal)}
				>
					Edit
				</Button>
				<Button
					variant="secondary"
					class="h-10 w-full sm:h-8 sm:w-auto"
					onclick={() => (rejecting = proposal.id)}
				>
					Reject
				</Button>
			</Card.Footer>
		{/if}
	</Card.Root>
{/snippet}

<div class="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-6">
	<header class="space-y-1">
		<h1 class="font-heading text-2xl font-medium">Approvals</h1>
		<p class="text-sm text-muted-foreground">Nothing runs until you approve it.</p>
	</header>

	{#if proposalsQuery.isError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Could not load approvals</Alert.Title>
			<Alert.Description>{proposalsQuery.error.message}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" onclick={() => proposalsQuery.refetch()}>Retry</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}
	{#if actionError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>{actionError}</Alert.Title>
		</Alert.Root>
	{/if}
	{#if liveError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Live updates stopped: {liveError}</Alert.Title>
			<Alert.Description>Reload the page to catch up on new proposals.</Alert.Description>
		</Alert.Root>
	{/if}

	<section class="space-y-3">
		<h2 class="text-sm text-muted-foreground">Waiting for approval ({open.length})</h2>
		{#if proposalsQuery.isPending}
			<div class="space-y-3" aria-busy="true" aria-label="Loading approvals">
				{#each [0, 1, 2] as placeholder (placeholder)}
					<Card.Root>
						<Card.Header>
							<Skeleton class="h-4 w-1/2" />
							<Skeleton class="h-3 w-1/4" />
						</Card.Header>
						<Card.Content class="space-y-2">
							<Skeleton class="h-3 w-full" />
							<Skeleton class="h-3 w-4/5" />
							<Skeleton class="h-10 w-full" />
						</Card.Content>
					</Card.Root>
				{/each}
			</div>
		{:else}
			{#each open as proposal (proposal.id)}{@render card(proposal, true)}{:else}
				<Empty.Root class="border">
					<Empty.Header>
						<Empty.Media variant="icon"><SealCheckIcon /></Empty.Media>
						<Empty.Title>Nothing to approve</Empty.Title>
						<Empty.Description>
							Ask Atlas to draft something in chat and the proposed action waits here for you.
						</Empty.Description>
					</Empty.Header>
				</Empty.Root>
			{/each}
		{/if}
	</section>

	{#if done.length}
		<section class="space-y-3">
			<h2 class="text-sm text-muted-foreground">History ({done.length})</h2>
			{#each done as proposal (proposal.id)}{@render card(proposal, false)}{/each}
		</section>
	{/if}
</div>

<Dialog.Root open={editing !== null} onOpenChange={(isOpen) => !isOpen && (editing = null)}>
	<Dialog.Content class="sm:max-w-xl">
		<Dialog.Header>
			<Dialog.Title>Edit proposal</Dialog.Title>
			<Dialog.Description>Change the summary or the JSON payload before you approve.</Dialog.Description>
		</Dialog.Header>
		{#if editing}
			<Field.Group>
				<Field.Field>
					<Field.Label for="edit-summary">Summary</Field.Label>
					<Input id="edit-summary" bind:value={editing.summary} />
				</Field.Field>
				<Field.Field>
					<Field.Label for="edit-payload">Payload</Field.Label>
					<Textarea id="edit-payload" class="h-56 font-mono text-xs" bind:value={editing.payload} />
				</Field.Field>
			</Field.Group>
			{#if editError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon />
					<Alert.Title>{editError}</Alert.Title>
					<Alert.Description>Fix the payload and save again. Your text is kept.</Alert.Description>
				</Alert.Root>
			{/if}
		{/if}
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (editing = null)}>Cancel</Button>
			<Button onclick={saveEdit} disabled={editMutation.isPending}>
				{#if editMutation.isPending}<Spinner />{/if}
				{editMutation.isPending ? 'Saving…' : 'Save'}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<ConfirmDialog
	bind:open={() => rejecting !== null, (isOpen) => !isOpen && (rejecting = null)}
	title="Reject this proposal?"
	description="The action will not run. You cannot undo a rejection."
	confirmLabel="Reject"
	onconfirm={reject}
/>

<ConfirmDialog
	bind:open={() => approving !== null, (isOpen) => !isOpen && (approving = null)}
	title={approvingDeleteContact
		? 'Delete this contact?'
		: approvingCreateEvent
			? 'Create this event?'
			: 'Send this email?'}
	description={approvingDeleteContact
		? 'Approving removes the address book entry from the provider. Mail history stays.'
		: approvingCreateEvent
			? 'Approving adds the event to the calendar and invites the attendees.'
			: 'Approving sends the message immediately. Sending cannot be undone.'}
	confirmLabel={approvingDeleteContact ? 'Delete contact' : approvingCreateEvent ? 'Create event' : 'Send email'}
	onconfirm={confirmApprove}
/>
