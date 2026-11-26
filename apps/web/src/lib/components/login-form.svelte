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

	const emailSchema = z.email("Invalid email address");
	const passwordSchema = z.string().min(1, "Password is required");

	const validationSchema = z.object({
		email: emailSchema,
		password: passwordSchema,
	});

	let serverError = $state<string | null>(null);

	const form = createForm(() => ({
		defaultValues: { email: "", password: "" },
		onSubmit: async ({ value }) => {
			serverError = null;
			try {
				await authClient.signIn.email(
					{ email: value.email, password: value.password },
					{
						onSuccess: () => goto("/dashboard"),
						onError: (error) => {
							serverError =
								error.error.message ||
								"Sign in failed. Please try again.";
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
				<h1 class="text-xl font-bold">Welcome back to Atlas</h1>
				<FieldDescription>
					Don't have an account? <a href="/register">Sign up</a>
				</FieldDescription>
			</div>
			{#if serverError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon aria-hidden="true" />
					<Alert.Title>{serverError}</Alert.Title>
				</Alert.Root>
			{/if}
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
						autocomplete="current-password"
					/>
				{/snippet}
			</form.Field>
			<form.Subscribe selector={(state) => state.isSubmitting}>
				{#snippet children(isSubmitting)}
					<Field>
						<Button type="submit" disabled={isSubmitting}>
							{#if isSubmitting}<Spinner />{/if}
							Login
						</Button>
					</Field>
				{/snippet}
			</form.Subscribe>
		</FieldGroup>
	</form>
	<FieldDescription class="px-6 text-center">
		Nothing sends without your approval.
	</FieldDescription>
</div>
