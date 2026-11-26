<script lang="ts">
	import { createQuery } from '@tanstack/svelte-query';
	import ArrowRightIcon from 'phosphor-svelte/lib/ArrowRight';
	import ChatCircleIcon from 'phosphor-svelte/lib/ChatCircle';
	import PlugsIcon from 'phosphor-svelte/lib/Plugs';
	import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
	import TrayIcon from 'phosphor-svelte/lib/Tray';
	import { authClient } from '#lib/auth-client.js';
	import { orpc } from '#lib/orpc.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';

	const sessionQuery = authClient.useSession();

	const healthCheck = createQuery(() => orpc.healthCheck.queryOptions());
	const privateDataQuery = createQuery(() => orpc.privateData.queryOptions());

	const userName = $derived($sessionQuery.data?.user.name || $sessionQuery.data?.user.email || '');

	const nextSteps = [
		{
			title: 'Inbox',
			description: 'Review the mail Atlas has triaged for you.',
			href: '/inbox',
			icon: TrayIcon
		},
		{
			title: 'Approvals',
			description: 'Approve or reject the actions Atlas has proposed.',
			href: '/approvals',
			icon: SealCheckIcon
		},
		{
			title: 'Chat',
			description: 'Ask Atlas to draft, schedule, or search your mail.',
			href: '/chat',
			icon: ChatCircleIcon
		},
		{
			title: 'Connectors',
			description: 'Connect the mail and calendar accounts Atlas works with.',
			href: '/connectors',
			icon: PlugsIcon
		}
	];
</script>

<div class="mx-auto w-full max-w-3xl space-y-6 p-4 md:p-6">
	<div class="space-y-1">
		<h1 class="font-heading text-2xl font-medium">Dashboard</h1>
		<p class="text-sm text-muted-foreground">
			{#if userName}
				Welcome back, {userName}.
			{:else}
				Welcome back.
			{/if}
		</p>
	</div>

	<div class="grid gap-4 sm:grid-cols-2">
		<Card.Root>
			<Card.Header>
				<Card.Description>Atlas API</Card.Description>
				<Card.Title>
					{#if healthCheck.isLoading}
						<Skeleton class="h-5 w-28" />
					{:else if healthCheck.data}
						<Badge>Connected</Badge>
					{:else}
						<Badge variant="destructive">Disconnected</Badge>
					{/if}
				</Card.Title>
			</Card.Header>
		</Card.Root>
		<Card.Root>
			<Card.Header>
				<Card.Description>Your account</Card.Description>
				<Card.Title>
					{#if privateDataQuery.isLoading}
						<Skeleton class="h-5 w-40" />
					{:else if privateDataQuery.data}
						{privateDataQuery.data.message}
					{:else}
						<span class="text-muted-foreground text-sm font-normal">
							Could not load your account details.
						</span>
					{/if}
				</Card.Title>
			</Card.Header>
		</Card.Root>
	</div>

	<Card.Root>
		<Card.Header>
			<Card.Title>Next steps</Card.Title>
			<Card.Description>Where to go from here.</Card.Description>
		</Card.Header>
		<Card.Content class="p-0">
			<ul class="divide-y border-t">
				{#each nextSteps as step (step.href)}
					<li>
						<a
							href={step.href}
							class="hover:bg-muted/50 focus-visible:ring-ring flex min-h-14 items-center gap-3 px-4 py-3 transition-colors focus-visible:ring-2 focus-visible:outline-none"
						>
							<step.icon class="size-5 shrink-0 text-muted-foreground" />
							<span class="grid flex-1 gap-0.5">
								<span class="text-sm font-medium">{step.title}</span>
								<span class="text-muted-foreground text-xs">{step.description}</span>
							</span>
							<ArrowRightIcon class="size-4 shrink-0 text-muted-foreground" />
						</a>
					</li>
				{/each}
			</ul>
		</Card.Content>
	</Card.Root>
</div>
