<script lang="ts">
	import { page } from '$app/state';
	import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import CheckIcon from 'phosphor-svelte/lib/Check';
	import FileIcon from 'phosphor-svelte/lib/File';
	import NotePencilIcon from 'phosphor-svelte/lib/NotePencil';
	import SparkleIcon from 'phosphor-svelte/lib/Sparkle';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { untrack } from 'svelte';
	import { toast } from 'svelte-sonner';
	import ConfirmDialog from '#lib/components/confirm-dialog.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as ButtonGroup from '#lib/components/ui/button-group/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Separator } from '#lib/components/ui/separator/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { client } from '#lib/orpc.js';

	type Detail = Awaited<ReturnType<typeof client.mail.thread>>;
	type Message = Detail['messages'][number];
	type Party = Message['from'][number];
	type Draft = Awaited<ReturnType<typeof client.mail.draftReply>>;
	type SendPayload = {
		accountId: string;
		threadId: string;
		from: string;
		to: string[];
		cc: string[];
		subject: string;
		text: string;
		inReplyTo?: string;
		references: string[];
	};
	type Tone = 'neutral' | 'friendly' | 'formal' | 'direct';
	type Length = 'short' | 'medium' | 'long';

	const tones: Tone[] = ['neutral', 'friendly', 'formal', 'direct'];
	const lengths: Length[] = ['short', 'medium', 'long'];

	let thread = $state<Detail | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let busy = $state(false);
	let tone = $state<Tone>('neutral');
	let length = $state<Length>('medium');
	let instructions = $state('');
	let draft = $state<Draft | null>(null);
	let draftTo = $state('');
	let draftSubject = $state('');
	let draftText = $state('');
	let drafting = $state(false);
	let acting = $state(false);
	let discarding = $state(false);
	let refreshing = $state(false);
	/** Reply panel feedback, shown next to its buttons rather than at the top of the page. */
	let replyError = $state<string | null>(null);
	let sent = $state<string | null>(null);

	const editable = $derived(draft?.status === 'pending' || draft?.status === 'edited');

	const label = (party: Party) => party.name || party.address || '(unknown)';
	const parties = (list: Party[]) => list.map(label).join(', ');
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
	const iso = (date: Date | string | null) => (date ? new Date(date).toISOString() : undefined);
	const bytes = (n: number) =>
		n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
	const list = (text: string) =>
		text
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);

	$effect(() => {
		const id = page.params.id;
		if (!id) return;
		untrack(() => load(id));
	});

	async function load(id: string) {
		loading = true;
		error = null;
		draft = null;
		draftTo = '';
		draftSubject = '';
		draftText = '';
		replyError = null;
		sent = null;
		try {
			const detail = await client.mail.thread({ id });
			if (page.params.id !== id) return;
			thread = detail;
		} catch (err) {
			if (page.params.id !== id) return;
			error = (err as Error).message;
		} finally {
			loading = false;
		}
	}

	function retriage() {
		if (!thread) return;
		const id = thread.id;
		error = null;
		busy = true;
		client.mail
			.triage({ id })
			.then(({ thread: updated, error: failure }) => {
				thread = updated;
				error = failure;
			})
			.catch((err) => (error = (err as Error).message))
			.finally(() => (busy = false));
	}

	function showDraft(proposal: Draft) {
		const payload = proposal.payload as SendPayload;
		draft = proposal;
		draftTo = payload.to.join(', ');
		draftSubject = payload.subject;
		draftText = payload.text;
	}

	async function draftReply() {
		if (!thread) return;
		const threadId = thread.id;
		// Redraft drops the previous pending draft so it does not linger in approvals.
		const stale = editable && draft ? draft.id : null;
		replyError = null;
		sent = null;
		drafting = true;
		try {
			if (stale) {
				await client.approvals.reject({ id: stale });
				draft = null;
			}
			showDraft(
				await client.mail.draftReply({
					threadId,
					tone,
					length,
					instructions: instructions.trim() || undefined
				})
			);
		} catch (err) {
			replyError = (err as Error).message;
		} finally {
			drafting = false;
		}
	}

	async function send() {
		if (!draft) return;
		const { id } = draft;
		const original = draft.payload as SendPayload;
		const payload = { ...original, to: list(draftTo), subject: draftSubject, text: draftText };
		if (!payload.to.length) {
			replyError = 'Add at least one recipient in the To field before sending.';
			return;
		}
		replyError = null;
		acting = true;
		try {
			let updatedAt = draft.updatedAt;
			if (JSON.stringify(payload) !== JSON.stringify(original)) {
				const edited = await client.approvals.edit({ id, payload });
				updatedAt = edited.updatedAt;
			}
			const done = await client.approvals.approve({ id, updatedAt });
			if (done.status === 'executed') {
				sent = `Sent to ${payload.to.join(', ')}`;
				toast.success(sent);
				draft = null;
				refresh();
			} else {
				draft = done;
				replyError = done.error ?? `Not sent (status ${done.status})`;
			}
		} catch (err) {
			replyError = (err as Error).message;
		} finally {
			acting = false;
		}
	}

	/** Syncs the account so the sent reply shows up in the thread. Best effort. */
	async function refresh() {
		if (!thread) return;
		const { id, accountId } = thread;
		refreshing = true;
		try {
			await client.mail.sync({ id: accountId });
			thread = await client.mail.thread({ id });
		} catch {
			// the reply is sent; it shows after the next sync
		} finally {
			refreshing = false;
		}
	}

	async function discard() {
		if (!draft) return;
		const { id } = draft;
		replyError = null;
		acting = true;
		try {
			await client.approvals.reject({ id });
			draft = null;
		} catch (err) {
			replyError = (err as Error).message;
		} finally {
			acting = false;
		}
	}
</script>

{#snippet picker(id: string, value: string, options: string[], onChange: (value: string) => void)}
	<Select.Root type="single" {value} onValueChange={onChange} disabled={drafting}>
		<Select.Trigger {id} class="w-full capitalize">{value}</Select.Trigger>
		<Select.Content>
			{#each options as option (option)}
				<Select.Item value={option} label={option} class="capitalize" />
			{/each}
		</Select.Content>
	</Select.Root>
{/snippet}

<div class="mx-auto w-full max-w-3xl space-y-5 p-4 md:p-6">
	<Button variant="ghost" size="sm" href="/inbox" class="-ml-2"><ArrowLeftIcon />Back to inbox</Button>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Couldn't load this thread</Alert.Title>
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

	{#if loading && !thread && !error}
		<div class="space-y-3" role="status">
			<span class="sr-only">Loading thread</span>
			<Skeleton class="h-8 w-2/3" aria-hidden="true" />
			<Skeleton class="h-24 w-full" aria-hidden="true" />
			<Skeleton class="h-40 w-full" aria-hidden="true" />
		</div>
	{/if}

	{#if thread}
		<header class="space-y-3">
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div class="min-w-0 space-y-1">
					<h1 class="font-heading text-2xl font-medium wrap-break-word">{thread.subject || '(no subject)'}</h1>
					<p class="text-sm text-muted-foreground">{thread.accountEmail}</p>
				</div>
				<Button variant="outline" size="sm" disabled={busy} onclick={retriage}>
					{#if busy}<Spinner />{:else}<ArrowsClockwiseIcon />{/if}
					{busy ? 'Triaging…' : 'Re-triage'}
				</Button>
			</div>
			<div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
				{#if thread.triageCategory}<Badge variant="outline">{thread.triageCategory}</Badge>{/if}
				{#if thread.triageScore !== null}<span>score {thread.triageScore}</span>{/if}
				{#if thread.triagedAt}<span>triaged {when(thread.triagedAt)}</span>{/if}
			</div>
			{#if thread.summary}
				<Alert.Root>
					<SparkleIcon />
					<Alert.Title>Summary</Alert.Title>
					<Alert.Description>{thread.summary}</Alert.Description>
				</Alert.Root>
			{/if}
		</header>

		<div class="space-y-3">
			{#each thread.messages as message (message.id)}
				{@const from = parties(message.from) || '(unknown)'}
				<Card.Root>
					<Card.Header>
						<div class="flex min-w-0 items-center gap-3">
							<Avatar.Root>
								<Avatar.Fallback>{from.slice(0, 2).toUpperCase()}</Avatar.Fallback>
							</Avatar.Root>
							<div class="min-w-0">
								<Card.Title class="truncate">{from}</Card.Title>
								<Card.Description class="text-xs">
									{#if message.to.length}To {parties(message.to)}{/if}
									{#if message.cc.length}· Cc {parties(message.cc)}{/if}
								</Card.Description>
							</div>
						</div>
						<Card.Action class="text-xs text-muted-foreground">
							<time datetime={iso(message.date)}>{when(message.date)}</time>
						</Card.Action>
					</Card.Header>
					<Card.Content class="space-y-3">
						{#if message.labels.length}
							<div class="flex flex-wrap gap-1">
								{#each message.labels as tag (tag)}<Badge variant="secondary">{tag}</Badge>{/each}
							</div>
						{/if}
						{#if message.bodyText === null}
							<p class="text-sm text-muted-foreground">Body not synced yet.</p>
						{:else if message.bodyText}
							<p class="text-sm wrap-break-word whitespace-pre-wrap">{message.bodyText}</p>
						{/if}
						{#if message.attachments.length}
							<ul class="space-y-1">
								{#each message.attachments as file (file.partId)}
									<li class="flex items-center gap-2 rounded-md border px-2 py-1.5 text-sm">
										<FileIcon class="size-4 shrink-0 text-muted-foreground" />
										<span class="truncate">{file.filename ?? file.contentType}</span>
										{#if file.size !== undefined}
											<span class="ml-auto shrink-0 text-xs text-muted-foreground">{bytes(file.size)}</span>
										{/if}
									</li>
								{/each}
							</ul>
						{/if}
					</Card.Content>
				</Card.Root>
			{/each}
		</div>

		<Card.Root>
			<Card.Header>
				<Card.Title class="flex items-center gap-2">
					<NotePencilIcon class="size-4 text-muted-foreground" />
					Notes
					{#if thread.notes.length}
						<Badge variant="secondary">{thread.notes.length}</Badge>
					{/if}
				</Card.Title>
			</Card.Header>
			<Card.Content>
				{#if thread.notes.length}
					<div class="flex flex-col gap-3">
						{#each thread.notes as note, index (note.id)}
							{#if index > 0}<Separator />{/if}
							<div class="flex flex-col gap-1">
								<p class="text-sm wrap-break-word whitespace-pre-wrap">{note.content}</p>
								<time class="text-xs text-muted-foreground" datetime={iso(note.createdAt)}>
									{when(note.createdAt)}
								</time>
							</div>
						{/each}
					</div>
				{:else}
					<Empty.Root>
						<Empty.Header>
							<Empty.Media variant="icon"><NotePencilIcon /></Empty.Media>
							<Empty.Title>No notes on this thread</Empty.Title>
							<Empty.Description>
								Ask Atlas in <a href="/chat" class="underline hover:text-foreground">chat</a> to
								take one.
							</Empty.Description>
						</Empty.Header>
					</Empty.Root>
				{/if}
			</Card.Content>
		</Card.Root>

		<Card.Root>
			<Card.Header>
				<Card.Title>Reply</Card.Title>
				<Card.Description>
					Atlas drafts the reply. The draft also sits in <a href="/approvals" class="underline hover:text-foreground">approvals</a>.
				</Card.Description>
			</Card.Header>
			<Card.Content>
				<Field.Group>
					<div class="grid gap-4 sm:grid-cols-2">
						<Field.Field>
							<Field.Label for="reply-tone">Tone</Field.Label>
							{@render picker('reply-tone', tone, tones, (value) => (tone = value as Tone))}
						</Field.Field>
						<Field.Field>
							<Field.Label for="reply-length">Length</Field.Label>
							{@render picker('reply-length', length, lengths, (value) => (length = value as Length))}
						</Field.Field>
					</div>
					<Field.Field>
						<Field.Label for="reply-instructions">Instructions (optional)</Field.Label>
						<Textarea id="reply-instructions" class="h-20" maxlength={1000} bind:value={instructions} disabled={drafting} />
					</Field.Field>

					<div class="flex flex-wrap items-center gap-2">
						<Button variant={draft ? 'outline' : 'default'} disabled={drafting || acting} onclick={draftReply}>
							{#if drafting}<Spinner />{:else}<SparkleIcon />{/if}
							{drafting ? 'Drafting…' : draft ? 'Redraft' : 'Draft reply'}
						</Button>
					</div>

					{#if replyError}
						<Alert.Root variant="destructive">
							<WarningCircleIcon />
							<Alert.Title>Couldn't complete the reply</Alert.Title>
							<Alert.Description>{replyError}</Alert.Description>
						</Alert.Root>
					{/if}
					{#if sent}
						<Alert.Root>
							<CheckIcon />
							<Alert.Title>{sent}</Alert.Title>
							<Alert.Description>It may take a moment to appear in the thread below.</Alert.Description>
							<Alert.Action>
								<Button variant="outline" size="sm" disabled={refreshing} onclick={refresh}>
									{#if refreshing}<Spinner />{/if}
									Refresh
								</Button>
							</Alert.Action>
						</Alert.Root>
					{/if}

					{#if draft}
						<Field.Separator />
						<Field.Field>
							<Field.Label for="draft-to">To</Field.Label>
							<Input id="draft-to" placeholder="Comma separated" bind:value={draftTo} disabled={!editable || acting} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="draft-subject">Subject</Field.Label>
							<Input id="draft-subject" bind:value={draftSubject} disabled={!editable || acting} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="draft-text">Message</Field.Label>
							<Textarea id="draft-text" class="h-48" bind:value={draftText} disabled={!editable || acting} />
						</Field.Field>
						{#if editable}
							<ButtonGroup.Root class="flex-wrap">
								<Button disabled={acting} onclick={send}>
									{#if acting}<Spinner />{/if}
									{acting ? 'Sending…' : 'Send'}
								</Button>
								<Button variant="destructive" disabled={acting} onclick={() => (discarding = true)}>Discard</Button>
							</ButtonGroup.Root>
						{:else}
							<p class="text-sm text-muted-foreground">
								This draft is {draft.status}. Review it in
								<a href="/approvals" class="underline hover:text-foreground">approvals</a>.
							</p>
						{/if}
					{/if}
				</Field.Group>
			</Card.Content>
		</Card.Root>
	{/if}
</div>

<ConfirmDialog
	bind:open={discarding}
	title="Discard this draft?"
	description="The draft is rejected in approvals. You can draft a new reply."
	confirmLabel="Discard"
	onconfirm={discard}
/>
