<script lang="ts">
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
	import DotsThreeIcon from 'phosphor-svelte/lib/DotsThree';
	import KeyIcon from 'phosphor-svelte/lib/Key';
	import PlugsIcon from 'phosphor-svelte/lib/Plugs';
	import PlusIcon from 'phosphor-svelte/lib/Plus';
	import TrashIcon from 'phosphor-svelte/lib/Trash';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import XIcon from 'phosphor-svelte/lib/X';
	import { toast } from 'svelte-sonner';
	import { client } from '#lib/orpc.js';
	import ConfirmDialog from '#lib/components/confirm-dialog.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';

	type Account = Awaited<ReturnType<typeof client.mail.accounts>>[number];
	type Provider = Account['provider'];

	const providers: { value: Provider; label: string; hint: string }[] = [
		{
			value: 'gmail',
			label: 'Gmail',
			hint: 'IMAP and SMTP at imap.gmail.com and smtp.gmail.com. Turn on 2-step verification, then create an app password in your Google Account.'
		},
		{
			value: 'infomaniak',
			label: 'Infomaniak',
			hint: 'IMAP and SMTP at mail.infomaniak.com. Create an app password in the Mail security settings of your Infomaniak account.'
		}
	];

	const statuses: Record<
		Account['status'],
		{ label: string; variant: 'secondary' | 'outline' | 'destructive' }
	> = {
		pending: { label: 'Not verified', variant: 'outline' },
		ok: { label: 'Connected', variant: 'secondary' },
		error: { label: 'Sync error', variant: 'outline' },
		auth_failed: { label: 'Sign-in failed', variant: 'destructive' }
	};

	let accounts = $state<Account[]>([]);
	let loaded = $state(false);
	let loadError = $state<string | null>(null);
	let error = $state<string | null>(null);
	let busy = $state<string | null>(null);

	let synced = $state<Record<string, { text: string; failed: boolean }>>({});

	let adding = $state(false);
	let submitted = $state(false);
	let dialogError = $state<string | null>(null);
	let form = $state<{ provider: Provider; email: string; password: string }>({
		provider: 'gmail',
		email: '',
		password: ''
	});

	let reauthOpen = $state(false);
	let reauthAccount = $state<Account | null>(null);
	let reauthPassword = $state('');
	let reauthSubmitted = $state(false);

	let removing = $state<Account | null>(null);
	let confirmOpen = $state(false);

	const providerLabel = (value: Provider) => providers.find((p) => p.value === value)?.label ?? value;
	const providerHint = $derived(providers.find((p) => p.value === form.provider)?.hint ?? '');

	const emailError = $derived(
		!form.email.trim()
			? 'Enter the account email address.'
			: !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email.trim())
				? 'Enter a full email address, like you@gmail.com.'
				: null
	);
	const passwordError = $derived(!form.password.trim() ? 'Enter the app password.' : null);
	const showEmailError = $derived(submitted && emailError !== null);
	const showPasswordError = $derived(submitted && passwordError !== null);
	const showReauthError = $derived(reauthSubmitted && !reauthPassword.trim());

	const isBusy = (id: string) => busy !== null && busy.startsWith(id);
	const message = (err: unknown) => (err instanceof Error ? err.message : 'Something went wrong.');

	async function load() {
		loaded = false;
		loadError = null;
		try {
			accounts = await client.mail.accounts();
		} catch (err) {
			loadError = message(err);
		} finally {
			loaded = true;
		}
	}

	$effect(() => {
		void load();
	});

	async function act(key: string, run: () => Promise<void>): Promise<boolean> {
		error = null;
		busy = key;
		try {
			await run();
			return true;
		} catch (err) {
			error = message(err);
			return false;
		} finally {
			busy = null;
		}
	}

	function upsert(account: Account) {
		const i = accounts.findIndex((a) => a.id === account.id);
		if (i === -1) accounts.push(account);
		else accounts[i] = account;
	}

	async function add(event: SubmitEvent) {
		event.preventDefault();
		submitted = true;
		dialogError = null;
		if (emailError || passwordError) return;

		let added: Account | null = null;
		const ok = await act('add', async () => {
			const { account } = await client.mail.addAccount({
				provider: form.provider,
				email: form.email.trim(),
				password: form.password
			});
			upsert(account);
			added = account;
		});

		if (!ok) {
			dialogError = error;
			error = null;
			return;
		}

		adding = false;
		submitted = false;
		form = { provider: form.provider, email: '', password: '' };

		const account = added as Account | null;
		if (account?.status === 'ok') toast.success(`Connected ${account.email}`);
		else if (account?.lastError) error = `${account.email} was saved but sign-in failed: ${account.lastError}`;
	}

	async function check(account: Account) {
		await act(`${account.id}:check`, async () => {
			const { account: updated } = await client.mail.check({ id: account.id });
			upsert(updated);
			if (updated.lastError) error = updated.lastError;
			else toast.success(`Connection to ${updated.email} works.`);
		});
	}

	async function syncNow(account: Account) {
		await act(`${account.id}:sync`, async () => {
			const id = account.id;
			const { stats, error: failure } = await client.mail.sync({ id });
			if (failure) {
				synced = { ...synced, [id]: { text: `Last sync failed: ${failure}`, failed: true } };
			} else if (stats) {
				const { folders, inserted, updated, deleted } = stats;
				const text = `Synced ${folders} folders: ${inserted} new, ${updated} updated, ${deleted} deleted.`;
				synced = { ...synced, [id]: { text, failed: false } };
				toast.success(text);
			}
			accounts = await client.mail.accounts();
		});
	}

	async function setEnabled(account: Account, enabled: boolean) {
		await act(`${account.id}:toggle`, async () => {
			upsert(await client.mail.setEnabled({ id: account.id, enabled }));
		});
	}

	function openReauth(account: Account) {
		reauthAccount = account;
		reauthPassword = '';
		reauthSubmitted = false;
		dialogError = null;
		reauthOpen = true;
	}

	async function saveReauth(event: SubmitEvent) {
		event.preventDefault();
		reauthSubmitted = true;
		dialogError = null;
		const account = reauthAccount;
		if (!account || showReauthError) return;

		const ok = await act(`${account.id}:reauth`, async () => {
			const { account: updated } = await client.mail.setPassword({
				id: account.id,
				password: reauthPassword
			});
			upsert(updated);
			if (updated.lastError) error = updated.lastError;
			else toast.success(`Signed in to ${updated.email}.`);
		});

		if (!ok) {
			dialogError = error;
			error = null;
			return;
		}

		reauthOpen = false;
		reauthAccount = null;
	}

	async function remove() {
		const account = removing;
		if (!account) return;

		await act(`${account.id}:remove`, async () => {
			await client.mail.removeAccount({ id: account.id });
			accounts = accounts.filter((a) => a.id !== account.id);
			synced = Object.fromEntries(Object.entries(synced).filter(([key]) => key !== account.id));
			toast.success(`Removed ${account.email}.`);
		});

		removing = null;
	}

	const when = (date: Date | string | null) => (date ? new Date(date).toLocaleString() : null);
</script>

<div class="flex flex-col gap-6">
	<header class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
		<div class="flex flex-col gap-1">
			<h2 class="font-heading text-xl font-medium">Mail connectors</h2>
			<p class="text-sm text-muted-foreground">
				Atlas reads these inboxes over IMAP and sends replies over SMTP. Nothing sends without your
				approval.
			</p>
		</div>
		{#if loaded && accounts.length > 0}
			<Button class="shrink-0 self-start" onclick={() => (adding = true)}>
				<PlusIcon data-icon="inline-start" />Add account
			</Button>
		{/if}
	</header>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>That action did not finish</Alert.Title>
			<Alert.Description>{error} Try again, or re-auth the account with a fresh app password.</Alert.Description>
			<Alert.Action>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="Dismiss error"
					onclick={() => (error = null)}
				>
					<XIcon />
				</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	{#if !loaded}
		<div class="flex flex-col gap-3" aria-busy="true">
			<span class="sr-only">Loading mail accounts</span>
			{#each [1, 2] as row (row)}
				<div class="flex flex-col gap-3 rounded-xl p-4 ring-1 ring-foreground/10">
					<Skeleton class="h-4 w-48 max-w-full" />
					<Skeleton class="h-3 w-64 max-w-full" />
					<Skeleton class="h-7 w-44 max-w-full" />
				</div>
			{/each}
		</div>
	{:else if loadError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Could not load your mail accounts</Alert.Title>
			<Alert.Description>{loadError}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" onclick={() => void load()}>Retry</Button>
			</Alert.Action>
		</Alert.Root>
	{:else if accounts.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><PlugsIcon /></Empty.Media>
				<Empty.Title>No mail account connected</Empty.Title>
				<Empty.Description>
					Connect Gmail or Infomaniak with an app password and Atlas starts mirroring the inbox.
				</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				<Button onclick={() => (adding = true)}><PlusIcon data-icon="inline-start" />Add account</Button>
			</Empty.Content>
		</Empty.Root>
	{/if}

	{#each accounts as account (account.id)}
		{@const status = statuses[account.status]}
		<Card.Root>
			<Card.Header>
				<Card.Title class="break-all">{account.email}</Card.Title>
				<Card.Description class="flex flex-wrap items-center gap-2">
					<span>{providerLabel(account.provider)}</span>
					<Badge variant={status.variant}>{status.label}</Badge>
					{#if !account.enabled}<Badge variant="outline">Sync paused</Badge>{/if}
				</Card.Description>
				<Card.Action>
					<Switch
						aria-label={account.enabled
							? `Pause syncing ${account.email}`
							: `Resume syncing ${account.email}`}
						checked={account.enabled}
						disabled={isBusy(account.id)}
						onCheckedChange={(enabled) => setEnabled(account, enabled)}
					/>
				</Card.Action>
			</Card.Header>
			<Card.Content class="flex flex-col gap-2 text-sm">
				<p class="text-muted-foreground">
					{#if account.lastSuccessAt}
						Last synced {when(account.lastSuccessAt)}
					{:else}
						Never synced
					{/if}
					{#if account.nextRetryAt}
						<span class="block">
							Next attempt after {when(account.nextRetryAt)}
							({account.failureCount}
							{account.failureCount === 1 ? 'failure' : 'failures'})
						</span>
					{/if}
				</p>
				{#if account.lastError}
					<div class="flex flex-col gap-1">
						<p class="flex items-start gap-1.5 text-destructive">
							<WarningCircleIcon class="mt-0.5 size-4 shrink-0" />
							<span>{account.lastError}</span>
						</p>
						{#if account.status === 'auth_failed'}
							<p class="pl-5.5 text-muted-foreground">
								Re-auth with a new app password to fix this.
							</p>
						{/if}
					</div>
				{/if}
				{#if synced[account.id]}
					<p
						class="flex items-start gap-1.5"
						class:text-destructive={synced[account.id].failed}
						class:text-muted-foreground={!synced[account.id].failed}
						aria-live="polite"
					>
						{#if synced[account.id].failed}
							<WarningCircleIcon class="mt-0.5 size-4 shrink-0" />
						{:else}
							<CheckCircleIcon class="mt-0.5 size-4 shrink-0" />
						{/if}
						<span>{synced[account.id].text}</span>
					</p>
				{/if}
			</Card.Content>
			<Card.Footer class="flex-wrap gap-2">
				<Button
					size="sm"
					variant="outline"
					disabled={isBusy(account.id) || !account.enabled}
					onclick={() => check(account)}
				>
					{#if busy === `${account.id}:check`}<Spinner data-icon="inline-start" />{:else}<CheckCircleIcon data-icon="inline-start" />{/if}
					Test connection
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={isBusy(account.id) || !account.enabled}
					onclick={() => syncNow(account)}
				>
					{#if busy === `${account.id}:sync`}<Spinner data-icon="inline-start" />{:else}<ArrowsClockwiseIcon data-icon="inline-start" />{/if}
					Sync now
				</Button>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<Button
								size="icon-sm"
								variant="ghost"
								class="ml-auto"
								aria-label="More actions for {account.email}"
								disabled={isBusy(account.id)}
								{...props}
							>
								<DotsThreeIcon />
							</Button>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content align="end">
						<DropdownMenu.Item onSelect={() => openReauth(account)}>
							<KeyIcon />Re-auth
						</DropdownMenu.Item>
						<DropdownMenu.Item
							variant="destructive"
							onSelect={() => {
								removing = account;
								confirmOpen = true;
							}}
						>
							<TrashIcon />Remove account
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			</Card.Footer>
		</Card.Root>
	{/each}
</div>

<Dialog.Root bind:open={adding}>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title>Connect a mail account</Dialog.Title>
			<Dialog.Description>
				Atlas connects over IMAP and SMTP with an app password. The password is encrypted at rest and
				never shown again.
			</Dialog.Description>
		</Dialog.Header>
		<form id="add-account" class="flex flex-col gap-4" onsubmit={add}>
			{#if dialogError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon />
					<Alert.Title>Account not added</Alert.Title>
					<Alert.Description>{dialogError}</Alert.Description>
				</Alert.Root>
			{/if}
			<Field.Group>
				<Field.Field>
					<Field.Label for="add-provider">Provider</Field.Label>
					<Select.Root
						type="single"
						value={form.provider}
						onValueChange={(value) => {
							if (value) form.provider = value as Provider;
						}}
					>
						<Select.Trigger id="add-provider" class="w-full" disabled={busy === 'add'}>
							{providerLabel(form.provider)}
						</Select.Trigger>
						<Select.Content>
							{#each providers as provider (provider.value)}
								<Select.Item value={provider.value} label={provider.label} />
							{/each}
						</Select.Content>
					</Select.Root>
					<Field.Description>{providerHint}</Field.Description>
				</Field.Field>
				<Field.Field data-invalid={showEmailError ? 'true' : undefined}>
					<Field.Label for="add-email">Email address</Field.Label>
					<Input
						id="add-email"
						type="email"
						autocomplete="email"
						placeholder="you@gmail.com"
						aria-required="true"
						aria-invalid={showEmailError}
						disabled={busy === 'add'}
						bind:value={form.email}
					/>
					{#if showEmailError}
						<Field.Error>{emailError}</Field.Error>
					{/if}
				</Field.Field>
				<Field.Field data-invalid={showPasswordError ? 'true' : undefined}>
					<Field.Label for="add-password">App password</Field.Label>
					<Input
						id="add-password"
						type="password"
						autocomplete="off"
						spellcheck={false}
						aria-required="true"
						aria-invalid={showPasswordError}
						disabled={busy === 'add'}
						bind:value={form.password}
					/>
					<Field.Description>
						Apps show this as four groups of four characters. Paste it as shown; spaces are removed.
					</Field.Description>
					{#if showPasswordError}
						<Field.Error>{passwordError}</Field.Error>
					{/if}
				</Field.Field>
			</Field.Group>
		</form>
		<Dialog.Footer>
			<Button variant="outline" onclick={() => (adding = false)} disabled={busy === 'add'}>
				Cancel
			</Button>
			<Button type="submit" form="add-account" disabled={busy === 'add'}>
				{#if busy === 'add'}<Spinner data-icon="inline-start" />{/if}
				Connect account
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<Dialog.Root
	bind:open={reauthOpen}
	onOpenChange={(isOpen) => {
		if (!isOpen) reauthAccount = null;
	}}
>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Header>
			<Dialog.Title>Re-authenticate</Dialog.Title>
			<Dialog.Description>
				Enter a new app password for {reauthAccount?.email ?? 'this account'}.
			</Dialog.Description>
		</Dialog.Header>
		<form id="reauth-account" class="flex flex-col gap-4" onsubmit={saveReauth}>
			{#if dialogError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon />
					<Alert.Title>New password not saved</Alert.Title>
					<Alert.Description>{dialogError}</Alert.Description>
				</Alert.Root>
			{/if}
			<Field.Field data-invalid={showReauthError ? 'true' : undefined}>
				<Field.Label for="reauth-password">New app password</Field.Label>
				<Input
					id="reauth-password"
					type="password"
					autocomplete="off"
					spellcheck={false}
					aria-required="true"
					aria-invalid={showReauthError}
					disabled={busy === `${reauthAccount?.id}:reauth`}
					bind:value={reauthPassword}
				/>
				<Field.Description>Spaces are removed, so paste the grouped password as shown.</Field.Description>
				{#if showReauthError}
					<Field.Error>Enter the app password.</Field.Error>
				{/if}
			</Field.Field>
		</form>
		<Dialog.Footer>
			<Button
				variant="outline"
				onclick={() => (reauthOpen = false)}
				disabled={busy === `${reauthAccount?.id}:reauth`}
			>
				Cancel
			</Button>
			<Button
				type="submit"
				form="reauth-account"
				disabled={busy === `${reauthAccount?.id}:reauth`}
			>
				{#if busy === `${reauthAccount?.id}:reauth`}<Spinner data-icon="inline-start" />{/if}
				Save password
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>

<ConfirmDialog
	bind:open={confirmOpen}
	title={removing ? `Remove ${removing.email}?` : 'Remove account?'}
	description="Atlas stops syncing this account and deletes the stored app password. Mail already mirrored stays."
	confirmLabel="Remove account"
	onconfirm={remove}
/>
