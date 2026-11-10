<script lang="ts">
	import { goto } from '$app/navigation';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';

	type Proposal = Awaited<ReturnType<typeof client.approvals.list>>[number];
	type SendEmail = { from: string; to: string[]; cc: string[]; subject: string; text: string };

	const sessionQuery = authClient.useSession();

	let proposals = $state<Proposal[]>([]);
	let error = $state<string | null>(null);
	let editing = $state<{ id: string; summary: string; payload: string } | null>(null);

	const open = $derived(proposals.filter((p) => p.status === 'pending' || p.status === 'edited'));
	const done = $derived(proposals.filter((p) => p.status !== 'pending' && p.status !== 'edited'));

	function upsert(proposal: Proposal) {
		const i = proposals.findIndex((p) => p.id === proposal.id);
		if (i === -1) proposals.unshift(proposal);
		else proposals[i] = proposal;
	}

	$effect(() => {
		if (!$sessionQuery.isPending && !$sessionQuery.data) goto('/login');
	});

	// Initial list, then live changes from every surface over SSE.
	$effect(() => {
		if (!$sessionQuery.data) return;
		const controller = new AbortController();
		(async () => {
			try {
				const updates = await client.approvals.subscribe(undefined, { signal: controller.signal });
				proposals = await client.approvals.list();
				for await (const proposal of updates) upsert(proposal);
			} catch (err) {
				if (!controller.signal.aborted) error = (err as Error).message;
			}
		})();
		return () => controller.abort();
	});

	async function act(run: () => Promise<Proposal>) {
		error = null;
		try {
			upsert(await run());
		} catch (err) {
			error = (err as Error).message;
		}
	}

	function saveEdit() {
		if (!editing) return;
		let payload: Record<string, unknown>;
		try {
			payload = JSON.parse(editing.payload);
		} catch {
			error = 'Payload must be valid JSON';
			return;
		}
		const { id, summary } = editing;
		editing = null;
		act(() => client.approvals.edit({ id, summary, payload }));
	}
</script>

{#snippet card(proposal: Proposal, actions: boolean)}
	<li class="space-y-2 rounded-lg border border-neutral-800 p-3">
		<div class="flex items-center justify-between gap-2">
			<span class="font-medium">{proposal.summary}</span>
			<span class="text-xs text-neutral-400">{proposal.actionType} · {proposal.status} · {proposal.actor}</span>
		</div>
		{#if editing?.id === proposal.id}
			<input class="w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1" bind:value={editing.summary} />
			<textarea class="h-32 w-full rounded-md border border-neutral-800 bg-transparent px-2 py-1 font-mono text-xs" bind:value={editing.payload}></textarea>
			<div class="flex gap-2">
				<button class="rounded-md bg-neutral-100 px-3 py-1 text-neutral-900" onclick={saveEdit}>Save</button>
				<button class="rounded-md border border-neutral-800 px-3 py-1" onclick={() => (editing = null)}>Cancel</button>
			</div>
		{:else}
			{#if proposal.actionType === 'send_email'}
				{@const mail = proposal.payload as SendEmail}
				<dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
					<dt class="text-neutral-400">From</dt>
					<dd>{mail.from}</dd>
					<dt class="text-neutral-400">To</dt>
					<dd>{mail.to.join(', ')}</dd>
					{#if mail.cc?.length}
						<dt class="text-neutral-400">Cc</dt>
						<dd>{mail.cc.join(', ')}</dd>
					{/if}
					<dt class="text-neutral-400">Subject</dt>
					<dd>{mail.subject}</dd>
				</dl>
				<pre class="whitespace-pre-wrap text-sm">{mail.text}</pre>
			{:else}
				<pre class="overflow-x-auto text-xs text-neutral-400">{JSON.stringify(proposal.payload, null, 2)}</pre>
			{/if}
			{#if proposal.error}<p class="text-sm text-red-400">{proposal.error}</p>{/if}
			{#if actions}
				<div class="flex gap-2">
					<button class="rounded-md bg-neutral-100 px-3 py-1 text-neutral-900" onclick={() => act(() => client.approvals.approve({ id: proposal.id }))}>Approve</button>
					<button
						class="rounded-md border border-neutral-800 px-3 py-1"
						onclick={() =>
							(editing = {
								id: proposal.id,
								summary: proposal.summary,
								payload: JSON.stringify(proposal.payload, null, 2)
							})}>Edit</button
					>
					<button class="rounded-md border border-red-900 px-3 py-1 text-red-400" onclick={() => act(() => client.approvals.reject({ id: proposal.id }))}>Reject</button>
				</div>
			{/if}
		{/if}
	</li>
{/snippet}

{#if !$sessionQuery.data}
	<div class="p-4">Loading...</div>
{:else}
	<div class="mx-auto max-w-3xl space-y-6 p-4">
		{#if error}<p class="text-sm text-red-400">{error}</p>{/if}
		<section class="space-y-2">
			<h1 class="text-lg font-semibold">Waiting for approval ({open.length})</h1>
			{#if open.length === 0}<p class="text-sm text-neutral-400">Nothing to approve.</p>{/if}
			<ul class="space-y-2">
				{#each open as proposal (proposal.id)}{@render card(proposal, true)}{/each}
			</ul>
		</section>
		{#if done.length}
			<section class="space-y-2">
				<h2 class="text-neutral-400">History</h2>
				<ul class="space-y-2">
					{#each done as proposal (proposal.id)}{@render card(proposal, false)}{/each}
				</ul>
			</section>
		{/if}
	</div>
{/if}
