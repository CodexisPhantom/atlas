<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';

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

	const sessionQuery = authClient.useSession();

	const tones: Tone[] = ['neutral', 'friendly', 'formal', 'direct'];
	const lengths: Length[] = ['short', 'medium', 'long'];

	let thread = $state<Detail | null>(null);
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
	/** Reply panel feedback, shown next to its buttons rather than at the top of the page. */
	let replyError = $state<string | null>(null);
	let sent = $state<string | null>(null);

	const editable = $derived(draft?.status === 'pending' || draft?.status === 'edited');

	const label = (party: Party) => party.name || party.address || '(unknown)';
	const parties = (list: Party[]) => list.map(label).join(', ');
	const when = (date: Date | string | null) =>
		date ? new Date(date).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
	const bytes = (n: number) =>
		n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

	$effect(() => {
		if (!$sessionQuery.isPending && !$sessionQuery.data) goto('/login');
	});

	$effect(() => {
		const id = page.params.id;
		if (!$sessionQuery.data || !id) return;
		client.mail
			.thread({ id })
			.then((detail) => (thread = detail))
			.catch((err) => (error = (err as Error).message));
	});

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
	const list = (text: string) =>
		text
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);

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
			replyError = 'Add at least one recipient';
			return;
		}
		replyError = null;
		acting = true;
		try {
			if (JSON.stringify(payload) !== JSON.stringify(original)) await client.approvals.edit({ id, payload });
			const done = await client.approvals.approve({ id });
			if (done.status === 'executed') {
				sent = `Sent to ${payload.to.join(', ')}`;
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
		try {
			await client.mail.sync({ id: accountId });
			thread = await client.mail.thread({ id });
		} catch {
			// the reply is sent; it shows after the next sync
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

{#if !$sessionQuery.data}
	<div class="p-4">Loading...</div>
{:else}
	<div class="mx-auto max-w-3xl space-y-6 p-4">
		<a href="/inbox" class="text-sm text-neutral-400 hover:text-neutral-100">Back to inbox</a>
		{#if error}<p class="text-sm text-red-400">{error}</p>{/if}

		{#if thread}
			<header class="space-y-2">
				<h1 class="text-lg font-semibold">{thread.subject || '(no subject)'}</h1>
				<div class="flex flex-wrap items-center gap-2 text-xs">
					<span class="text-neutral-400">{thread.accountEmail}</span>
					{#if thread.triageCategory}<span class="rounded border border-neutral-700 px-1.5 py-0.5">{thread.triageCategory}</span>{/if}
					{#if thread.triageScore !== null}<span class="text-neutral-400">score {thread.triageScore}</span>{/if}
					{#if thread.triagedAt}<span class="text-neutral-400">triaged {when(thread.triagedAt)}</span>{/if}
					<button
						class="ml-auto rounded-md border border-neutral-800 px-3 py-1 disabled:opacity-50"
						disabled={busy}
						onclick={retriage}>Re-triage</button
					>
				</div>
				{#if thread.summary}<p class="text-sm text-neutral-300">{thread.summary}</p>{/if}
			</header>

			<ul class="space-y-3">
				{#each thread.messages as message (message.id)}
					<li class="space-y-2 rounded-lg border border-neutral-800 p-3">
						<div class="flex flex-wrap items-baseline justify-between gap-2">
							<span class="font-medium">{parties(message.from) || '(unknown)'}</span>
							<span class="text-xs text-neutral-400">{when(message.date)}</span>
						</div>
						{#if message.to.length}<p class="text-xs text-neutral-400">To {parties(message.to)}</p>{/if}
						{#if message.cc.length}<p class="text-xs text-neutral-400">Cc {parties(message.cc)}</p>{/if}
						{#if message.labels.length}<p class="text-xs text-neutral-400">Labels {message.labels.join(', ')}</p>{/if}
						{#if message.attachments.length}
							<ul class="text-xs text-neutral-400">
								{#each message.attachments as file (file.partId)}
									<li>
										{file.filename ?? file.contentType}{#if file.size !== undefined} ({bytes(file.size)}){/if}
									</li>
								{/each}
							</ul>
						{/if}
						{#if message.bodyText === null}
							<p class="text-sm text-neutral-400">Body not synced yet.</p>
						{:else if message.bodyText}
							<p class="whitespace-pre-wrap text-sm">{message.bodyText}</p>
						{/if}
					</li>
				{/each}
			</ul>

			<section class="space-y-3 rounded-lg border border-neutral-800 p-3">
				<h2 class="font-medium">Reply</h2>
				<div class="flex flex-wrap gap-2 text-sm">
					<select class="rounded-md border border-neutral-800 bg-transparent px-2 py-1" bind:value={tone} disabled={drafting}>
						{#each tones as option (option)}<option value={option}>{option}</option>{/each}
					</select>
					<select class="rounded-md border border-neutral-800 bg-transparent px-2 py-1" bind:value={length} disabled={drafting}>
						{#each lengths as option (option)}<option value={option}>{option}</option>{/each}
					</select>
				</div>
				<textarea
					class="h-20 w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1 text-sm"
					placeholder="Instructions (optional)"
					maxlength="1000"
					bind:value={instructions}
					disabled={drafting}
				></textarea>
				<div class="flex flex-wrap items-center gap-2 text-sm">
					<button
						class="rounded-md disabled:opacity-50 {draft ? 'border border-neutral-800 px-3 py-1' : 'bg-neutral-100 px-3 py-1 text-neutral-900'}"
						disabled={drafting || acting}
						onclick={draftReply}>{drafting ? 'Drafting...' : draft ? 'Redraft' : 'Draft reply'}</button
					>
					<span class="text-xs text-neutral-400">The draft also sits in <a href="/approvals" class="underline hover:text-neutral-100">approvals</a>.</span>
				</div>
				{#if replyError}<p class="text-sm text-red-400">{replyError}</p>{/if}
				{#if sent}<p class="rounded-md border border-green-900 px-3 py-2 text-sm text-green-400">{sent}</p>{/if}

				{#if draft}
					<div class="space-y-2">
						<input class="w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1" placeholder="To (comma separated)" bind:value={draftTo} disabled={!editable || acting} />
						<input class="w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1" placeholder="Subject" bind:value={draftSubject} disabled={!editable || acting} />
						<textarea
							class="h-48 w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1 text-sm"
							bind:value={draftText}
							disabled={!editable || acting}
						></textarea>
						{#if editable}
							<div class="flex gap-2">
								<button class="rounded-md bg-neutral-100 px-3 py-1 text-neutral-900 disabled:opacity-50" disabled={acting} onclick={send}>{acting ? 'Sending...' : 'Send'}</button>
								<button class="rounded-md border border-red-900 px-3 py-1 text-red-400 disabled:opacity-50" disabled={acting} onclick={discard}>Discard</button>
							</div>
						{/if}
					</div>
				{/if}
			</section>
		{/if}
	</div>
{/if}
