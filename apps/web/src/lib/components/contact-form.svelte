<script lang="ts">
	import PlusIcon from 'phosphor-svelte/lib/Plus';
	import TrashIcon from 'phosphor-svelte/lib/Trash';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { untrack } from 'svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';

	type FieldValue = { value: string; type?: string };
	type Row = { id: string; value: string; type: string };
	type ContactDraft = {
		displayName: string;
		firstName: string;
		lastName: string;
		organization: string;
		emails: FieldValue[];
		phones: FieldValue[];
		notes: string;
	};
	type Initial = {
		displayName?: string | null;
		firstName?: string | null;
		lastName?: string | null;
		organization?: string | null;
		emails?: FieldValue[];
		phones?: FieldValue[];
		notes?: string | null;
	};

	let {
		initial,
		submitLabel = 'Send for approval',
		busy = false,
		error = null,
		oncancel,
		onsubmit
	}: {
		initial?: Initial | null;
		submitLabel?: string;
		busy?: boolean;
		error?: string | null;
		oncancel: () => void;
		onsubmit: (draft: ContactDraft) => void;
	} = $props();

	let rowId = 0;
	const newRow = (value = '', type = ''): Row => ({ id: `row-${++rowId}`, value, type });
	const rows = (fields: FieldValue[] | undefined): Row[] => {
		const list = (fields ?? [])
			.filter((field) => field.value.trim())
			.map((field) => newRow(field.value, field.type ?? ''));
		return list.length ? list : [newRow()];
	};

	const seed = untrack(() => initial);
	let displayName = $state(seed?.displayName ?? '');
	let firstName = $state(seed?.firstName ?? '');
	let lastName = $state(seed?.lastName ?? '');
	let organization = $state(seed?.organization ?? '');
	let notes = $state(seed?.notes ?? '');
	let emails = $state<Row[]>(rows(seed?.emails));
	let phones = $state<Row[]>(rows(seed?.phones));
	let submitted = $state(false);

	const emailPattern = /^[^\s@]+@[^\s@]+$/;
	const typePattern = /^[A-Za-z0-9-]+$/;
	const typeMessage = 'Use letters, numbers and hyphens for the type.';
	const clean = (value: string) => value.trim();
	const validType = (value: string) =>
		value
			.split(',')
			.map((token) => token.trim())
			.filter(Boolean)
			.every((token) => typePattern.test(token));
	const invalidType = (row: Row) => Boolean(clean(row.value) && clean(row.type) && !validType(clean(row.type)));
	const filledEmails = $derived(emails.filter((row) => clean(row.value)));
	const filledPhones = $derived(phones.filter((row) => clean(row.value)));
	const hasName = $derived(Boolean(clean(displayName) || clean(firstName) || clean(lastName)));
	const nameError = $derived(!hasName && filledEmails.length === 0 ? 'Add a name or an email address.' : null);
	const emailError = $derived(
		filledEmails.some((row) => !emailPattern.test(clean(row.value)))
			? 'Enter each email as name@example.com.'
			: null
	);
	const emailTypeError = $derived(filledEmails.some(invalidType) ? typeMessage : null);
	const phoneTypeError = $derived(filledPhones.some(invalidType) ? typeMessage : null);
	const showNameError = $derived(submitted && nameError !== null);
	const showEmailError = $derived(submitted && emailError !== null);
	const showEmailTypeError = $derived(submitted && emailTypeError !== null);
	const showPhoneTypeError = $derived(submitted && phoneTypeError !== null);

	function addRow(list: Row[], type: 'emails' | 'phones') {
		const next = [...list, newRow()];
		if (type === 'emails') emails = next;
		else phones = next;
	}

	function removeRow(id: string, type: 'emails' | 'phones') {
		const list = type === 'emails' ? emails : phones;
		const next = list.filter((row) => row.id !== id);
		const safe = next.length ? next : [newRow()];
		if (type === 'emails') emails = safe;
		else phones = safe;
	}

	function fieldsOf(list: Row[]): FieldValue[] {
		return list
			.map((row) => ({
				value: clean(row.value),
				type: clean(row.type)
			}))
			.filter((field) => field.value)
			.map((field) => (field.type ? { value: field.value, type: field.type } : { value: field.value }));
	}

	function submit(event: SubmitEvent) {
		event.preventDefault();
		submitted = true;
		if (nameError || emailError || emailTypeError || phoneTypeError) return;
		onsubmit({
			displayName: clean(displayName),
			firstName: clean(firstName),
			lastName: clean(lastName),
			organization: clean(organization),
			emails: fieldsOf(emails),
			phones: fieldsOf(phones),
			notes: clean(notes)
		});
	}
</script>

<form class="flex flex-col gap-4" novalidate onsubmit={submit}>
	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Contact not saved</Alert.Title>
			<Alert.Description>{error}</Alert.Description>
		</Alert.Root>
	{/if}

	<Field.Group>
		<Field.Field data-invalid={showNameError ? 'true' : undefined}>
			<Field.Label for="contact-display-name">Name</Field.Label>
			<Input
				id="contact-display-name"
				type="text"
				placeholder="Marie Dupont"
				aria-invalid={showNameError}
				disabled={busy}
				bind:value={displayName}
			/>
			<Field.Description>Shown in the contact list and address book.</Field.Description>
			{#if showNameError}
				<Field.Error>{nameError}</Field.Error>
			{/if}
		</Field.Field>

		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="contact-first-name">First name</Field.Label>
				<Input
					id="contact-first-name"
					type="text"
					autocomplete="given-name"
					disabled={busy}
					bind:value={firstName}
				/>
			</Field.Field>
			<Field.Field>
				<Field.Label for="contact-last-name">Last name</Field.Label>
				<Input
					id="contact-last-name"
					type="text"
					autocomplete="family-name"
					disabled={busy}
					bind:value={lastName}
				/>
			</Field.Field>
		</div>

		<Field.Field>
			<Field.Label for="contact-organization">Organization</Field.Label>
			<Input
				id="contact-organization"
				type="text"
				autocomplete="organization"
				disabled={busy}
				bind:value={organization}
			/>
		</Field.Field>

		<Field.Set>
			<div class="flex items-center justify-between gap-2">
				<Field.Legend variant="label">Emails</Field.Legend>
				<Button
					variant="ghost"
					size="xs"
					disabled={busy}
					onclick={() => addRow(emails, 'emails')}
				>
					<PlusIcon data-icon="inline-start" />Add email
				</Button>
			</div>
			<div class="flex flex-col gap-2">
				{#each emails as row, index (row.id)}
					<Field.Field
						data-invalid={(showEmailError && row.value.trim() !== '' && !emailPattern.test(row.value.trim())) ||
						(showEmailTypeError && invalidType(row))
							? 'true'
							: undefined}
					>
						<div class="flex gap-2">
							<Input
								type="email"
								placeholder="marie@example.com"
								aria-label={`Email ${index + 1}`}
								aria-invalid={showEmailError && row.value.trim() !== '' && !emailPattern.test(row.value.trim())}
								disabled={busy}
								bind:value={row.value}
							/>
							<Input
								type="text"
								placeholder="work"
								class="w-24"
								aria-label={`Email ${index + 1} type`}
								aria-invalid={showEmailTypeError && invalidType(row)}
								disabled={busy}
								bind:value={row.type}
							/>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Remove email ${index + 1}`}
								disabled={busy}
								onclick={() => removeRow(row.id, 'emails')}
							>
								<TrashIcon />
							</Button>
						</div>
					</Field.Field>
				{/each}
			</div>
			{#if showEmailError}
				<Field.Error>{emailError}</Field.Error>
			{/if}
			{#if showEmailTypeError}
				<Field.Error>{emailTypeError}</Field.Error>
			{/if}
		</Field.Set>

		<Field.Set>
			<div class="flex items-center justify-between gap-2">
				<Field.Legend variant="label">Phones</Field.Legend>
				<Button
					variant="ghost"
					size="xs"
					disabled={busy}
					onclick={() => addRow(phones, 'phones')}
				>
					<PlusIcon data-icon="inline-start" />Add phone
				</Button>
			</div>
			<div class="flex flex-col gap-2">
				{#each phones as row, index (row.id)}
					<Field.Field data-invalid={showPhoneTypeError && invalidType(row) ? 'true' : undefined}>
						<div class="flex gap-2">
							<Input
								type="tel"
								placeholder="+41 79 555 01 01"
								aria-label={`Phone ${index + 1}`}
								disabled={busy}
								bind:value={row.value}
							/>
							<Input
								type="text"
								placeholder="mobile"
								class="w-24"
								aria-label={`Phone ${index + 1} type`}
								aria-invalid={showPhoneTypeError && invalidType(row)}
								disabled={busy}
								bind:value={row.type}
							/>
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Remove phone ${index + 1}`}
								disabled={busy}
								onclick={() => removeRow(row.id, 'phones')}
							>
								<TrashIcon />
							</Button>
						</div>
					</Field.Field>
				{/each}
			</div>
			{#if showPhoneTypeError}
				<Field.Error>{phoneTypeError}</Field.Error>
			{/if}
		</Field.Set>

		<Field.Field>
			<Field.Label for="contact-notes">Notes</Field.Label>
			<Textarea
				id="contact-notes"
				class="min-h-20"
				placeholder="Address book note"
				disabled={busy}
				bind:value={notes}
			/>
		</Field.Field>
	</Field.Group>

	<div class="flex flex-col gap-2 sm:flex-row sm:justify-end">
		<p class="self-start text-xs text-muted-foreground sm:mr-auto sm:self-center">
			Changes go to Approvals and write to your address book only once you approve them.
		</p>
		<Button type="button" variant="outline" disabled={busy} onclick={oncancel}>Cancel</Button>
		<Button type="submit" disabled={busy}>
			{#if busy}<Spinner data-icon="inline-start" />{/if}
			{busy ? 'Saving…' : submitLabel}
		</Button>
	</div>
</form>
