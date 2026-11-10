<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';

	type Detail = Awaited<ReturnType<typeof client.mail.thread>>;
	type Message = Detail['messages'][number];
	type Party = Message['from'][number];

	const sessionQuery = authClient.useSession();

	let thread = $state<Detail | null>(null);
	let error = $state<string | null>(null);
	let busy = $state(false);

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
		{/if}
	</div>
{/if}
