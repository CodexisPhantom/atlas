<script lang="ts">
	import { goto } from '$app/navigation';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';

	type Account = Awaited<ReturnType<typeof client.mail.accounts>>[number];
	type Provider = Account['provider'];

	const sessionQuery = authClient.useSession();

	let accounts = $state<Account[]>([]);
	let error = $state<string | null>(null);
	let busy = $state<string | null>(null);
	let synced = $state<Record<string, string>>({});
	let reauth = $state<{ id: string; password: string } | null>(null);
	let form = $state<{ provider: Provider; email: string; password: string }>({
		provider: 'gmail',
		email: '',
		password: ''
	});

	const statusClass: Record<Account['status'], string> = {
		pending: 'text-neutral-400',
		ok: 'text-green-400',
		error: 'text-amber-400',
		auth_failed: 'text-red-400'
	};

	function upsert(account: Account) {
		const i = accounts.findIndex((a) => a.id === account.id);
		if (i === -1) accounts.push(account);
		else accounts[i] = account;
	}

	$effect(() => {
		if (!$sessionQuery.isPending && !$sessionQuery.data) goto('/login');
	});

	$effect(() => {
		if (!$sessionQuery.data) return;
		client.mail
			.accounts()
			.then((list) => (accounts = list))
			.catch((err) => (error = (err as Error).message));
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

	function add(event: SubmitEvent) {
		event.preventDefault();
		act('add', async () => {
			const { account } = await client.mail.addAccount(form);
			upsert(account);
			form = { provider: form.provider, email: '', password: '' };
		});
	}

	function syncNow(id: string) {
		act(id, async () => {
			const { stats, error: failure } = await client.mail.sync({ id });
			if (failure) {
				error = failure;
				synced[id] = '';
			} else if (stats) {
				const { folders, inserted, updated, deleted } = stats;
				synced[id] = `Synced ${folders} folders: ${inserted} new, ${updated} updated, ${deleted} deleted.`;
			}
			accounts = await client.mail.accounts();
		});
	}

	function saveReauth() {
		if (!reauth) return;
		const { id, password } = reauth;
		reauth = null;
		act(id, async () => upsert((await client.mail.setPassword({ id, password })).account));
	}

	const when = (date: Date | string | null) => (date ? new Date(date).toLocaleString() : '—');
</script>

{#if !$sessionQuery.data}
	<div class="p-4">Loading...</div>
{:else}
	<div class="mx-auto max-w-3xl space-y-6 p-4">
		<h1 class="text-lg font-semibold">Mail connectors</h1>
		{#if error}<p class="text-sm text-red-400">{error}</p>{/if}

		{#if accounts.length === 0}<p class="text-sm text-neutral-400">No mail account yet.</p>{/if}
		<ul class="space-y-2">
			{#each accounts as account (account.id)}
				<li class="space-y-2 rounded-lg border border-neutral-800 p-3">
					<div class="flex items-center justify-between gap-2">
						<span class="font-medium">{account.email}</span>
						<span class="text-xs">
							<span class="text-neutral-400">{account.provider} ·</span>
							<span class={statusClass[account.status]}>{account.status}</span>
							{#if !account.enabled}<span class="text-neutral-400"> · disabled</span>{/if}
						</span>
					</div>
					<p class="text-xs text-neutral-400">
						Last success {when(account.lastSuccessAt)}
						{#if account.nextRetryAt}· retry after {when(account.nextRetryAt)} ({account.failureCount} failures){/if}
					</p>
					{#if account.lastError}<p class="text-sm text-red-400">{account.lastError}</p>{/if}
					{#if synced[account.id]}<p class="text-xs text-neutral-400">{synced[account.id]}</p>{/if}

					{#if reauth?.id === account.id}
						<div class="flex gap-2">
							<input
								type="password"
								placeholder="New app password"
								autocomplete="off"
								class="flex-1 rounded-md border border-neutral-800 bg-transparent px-2 py-1"
								bind:value={reauth.password}
							/>
							<button class="rounded-md bg-neutral-100 px-3 py-1 text-neutral-900" onclick={saveReauth}>Save</button>
							<button class="rounded-md border border-neutral-800 px-3 py-1" onclick={() => (reauth = null)}>Cancel</button>
						</div>
					{:else}
						<div class="flex gap-2">
							<button
								class="rounded-md border border-neutral-800 px-3 py-1 disabled:opacity-50"
								disabled={busy === account.id || !account.enabled}
								onclick={() => act(account.id, async () => upsert((await client.mail.check({ id: account.id })).account))}
								>Check</button
							>
							<button
								class="rounded-md border border-neutral-800 px-3 py-1 disabled:opacity-50"
								disabled={busy === account.id || !account.enabled}
								onclick={() => syncNow(account.id)}>Sync now</button
							>
							<button class="rounded-md border border-neutral-800 px-3 py-1" onclick={() => (reauth = { id: account.id, password: '' })}>Re-auth</button>
							<button
								class="rounded-md border border-neutral-800 px-3 py-1"
								onclick={() =>
									act(account.id, async () =>
										upsert(await client.mail.setEnabled({ id: account.id, enabled: !account.enabled }))
									)}>{account.enabled ? 'Disable' : 'Enable'}</button
							>
							<button
								class="rounded-md border border-red-900 px-3 py-1 text-red-400"
								onclick={() =>
									act(account.id, async () => {
										await client.mail.removeAccount({ id: account.id });
										accounts = accounts.filter((a) => a.id !== account.id);
									})}>Remove</button
							>
						</div>
					{/if}
				</li>
			{/each}
		</ul>

		<form class="space-y-2 rounded-lg border border-neutral-800 p-3" onsubmit={add}>
			<h2 class="text-neutral-400">Add an account</h2>
			<p class="text-xs text-neutral-400">
				Use an app password. It is encrypted on the server and never shown again.
			</p>
			<div class="flex flex-wrap gap-2">
				<select class="rounded-md border border-neutral-800 bg-transparent px-2 py-1" bind:value={form.provider}>
					<option value="gmail">Gmail</option>
					<option value="infomaniak">Infomaniak</option>
				</select>
				<input
					type="email"
					required
					placeholder="Email"
					class="flex-1 rounded-md border border-neutral-800 bg-transparent px-2 py-1"
					bind:value={form.email}
				/>
				<input
					type="password"
					required
					placeholder="App password"
					autocomplete="off"
					class="flex-1 rounded-md border border-neutral-800 bg-transparent px-2 py-1"
					bind:value={form.password}
				/>
				<button class="rounded-md bg-neutral-100 px-3 py-1 text-neutral-900 disabled:opacity-50" disabled={busy === 'add'}>Add</button>
			</div>
		</form>
	</div>
{/if}
