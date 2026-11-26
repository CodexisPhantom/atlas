<script lang="ts">
	import { goto } from "$app/navigation";
	import { createForm } from "@tanstack/svelte-form";
	import CompassIcon from "phosphor-svelte/lib/Compass";
	import WarningCircleIcon from "phosphor-svelte/lib/WarningCircle";
	import type { HTMLAttributes } from "svelte/elements";
	import { z } from "zod";
	import { authClient } from "#lib/auth-client.js";
	import FormField from "#lib/components/form-field.svelte";
	import * as Alert from "#lib/components/ui/alert/index.js";
	import { Button } from "#lib/components/ui/button/index.js";
	import {
		FieldGroup,
		Field,
		FieldDescription,
	} from "#lib/components/ui/field/index.js";
	import { Spinner } from "#lib/components/ui/spinner/index.js";
	import { cn, type WithElementRef } from "#lib/utils.js";

	let {
		ref = $bindable(null),
		class: className,
		...restProps
	}: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();

	const nameSchema = z.string().min(2, "Name must be at least 2 characters");
	const emailSchema = z.email("Invalid email address");
	const passwordSchema = z
		.string()
		.min(8, "Password must be at least 8 characters");
	const confirmPasswordSchema = z.string();

	const validationSchema = z
		.object({
			name: nameSchema,
			email: emailSchema,
			password: passwordSchema,
			confirmPassword: confirmPasswordSchema,
		})
		.refine((value) => value.password === value.confirmPassword, {
			message: "Passwords do not match",
			path: ["confirmPassword"],
		});

	let serverError = $state<string | null>(null);

	const form = createForm(() => ({
		defaultValues: {
			name: "",
			email: "",
			password: "",
			confirmPassword: "",
		},
		onSubmit: async ({ value }) => {
			serverError = null;
			try {
				await authClient.signUp.email(
					{
						email: value.email,
						password: value.password,
						name: value.name,
					},
					{
						onSuccess: () => goto("/dashboard"),
						onError: (error) => {
							serverError =
								error.error.message ||
								"Sign up failed. Please try again.";
						},
					},
				);
			} catch {
				serverError =
					"Cannot reach the Atlas server. Check that it is running, then try again.";
			}
		},
		validators: { onSubmit: validationSchema },
	}));
</script>

<div class={cn("flex flex-col gap-6", className)} bind:this={ref} {...restProps}>
	<form
		novalidate
		onsubmit={(e) => {
			e.preventDefault();
			form.handleSubmit();
		}}
	>
		<FieldGroup>
			<div class="flex flex-col items-center gap-2 text-center">
				<a href="/" class="flex flex-col items-center gap-2 font-medium">
					<div class="flex size-8 items-center justify-center rounded-md">
						<CompassIcon class="size-6" aria-hidden="true" />
					</div>
					<span class="sr-only">Atlas</span>
				</a>
				<h1 class="text-xl font-bold">Create your Atlas account</h1>
				<FieldDescription>
					Already have an account? <a href="/login">Sign in</a>
				</FieldDescription>
			</div>
			{#if serverError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon aria-hidden="true" />
					<Alert.Title>{serverError}</Alert.Title>
				</Alert.Root>
			{/if}
			<form.Field name="name" validators={{ onBlur: nameSchema }}>
				{#snippet children(field)}
					<FormField
						{field}
						label="Name"
						autocomplete="name"
						placeholder="Ada Lovelace"
					/>
				{/snippet}
			</form.Field>
			<form.Field name="email" validators={{ onBlur: emailSchema }}>
				{#snippet children(field)}
					<FormField
						{field}
						label="Email"
						type="email"
						autocomplete="email"
						placeholder="m@example.com"
					/>
				{/snippet}
			</form.Field>
			<form.Field name="password" validators={{ onBlur: passwordSchema }}>
				{#snippet children(field)}
					<FormField
						{field}
						label="Password"
						type="password"
						autocomplete="new-password"
						description="At least 8 characters."
					/>
				{/snippet}
			</form.Field>
			<form.Field
				name="confirmPassword"
				validators={{
					onBlur: ({ value, fieldApi }) =>
						value === fieldApi.form.getFieldValue("password")
							? undefined
							: { message: "Passwords do not match" },
				}}
			>
				{#snippet children(field)}
					<FormField
						{field}
						label="Confirm Password"
						type="password"
						autocomplete="new-password"
					/>
				{/snippet}
			</form.Field>
			<form.Subscribe selector={(state) => state.isSubmitting}>
				{#snippet children(isSubmitting)}
					<Field>
						<Button type="submit" disabled={isSubmitting}>
							{#if isSubmitting}<Spinner />{/if}
							Create account
						</Button>
					</Field>
				{/snippet}
			</form.Subscribe>
		</FieldGroup>
	</form>
	<FieldDescription class="px-6 text-center">
		Atlas is single-user. The first account owns this instance.
	</FieldDescription>
</div>
