<script lang="ts">
	import { createQuery } from '@tanstack/svelte-query';
	import ArrowRightIcon from 'phosphor-svelte/lib/ArrowRight';
	import ChatCircleIcon from 'phosphor-svelte/lib/ChatCircle';
	import PlugsIcon from 'phosphor-svelte/lib/Plugs';
	import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
	import TrayIcon from 'phosphor-svelte/lib/Tray';
	import { authClient } from '#lib/auth-client.js';
	import { orpc } from '#lib/orpc.js';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import BarChart from '#lib/components/bar-chart.svelte';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';

	const sessionQuery = authClient.useSession();

	const stats = createQuery(() => orpc.dashboard.queryOptions());

	const userName = $derived($sessionQuery.data?.user.name || $sessionQuery.data?.user.email || '');

	const number = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
	const categoryLabels = {
		actionable: 'Needs action',
		fyi: 'For your information',
		newsletter: 'Newsletters',
		noise: 'Noise'
	};
	const featureLabels = { chat: 'Chat', triage: 'Mail triage', draft: 'Reply drafts' };

	const mail = $derived(stats.data?.mail);
	const ai = $derived(stats.data?.ai);
	const inboxFigures = $derived(
		mail && [
			{ label: 'Threads in inbox', value: mail.threads },
			{ label: 'Unread', value: mail.unread },
			{ label: 'Awaiting approval', value: mail.pendingApprovals }
		]
	);
	const aiFigures = $derived.by(() => {
		if (!ai) return;
		const total = (key: 'calls' | 'inputTokens' | 'outputTokens') =>
			ai.features.reduce((n, row) => n + row[key], 0);
		return [
			{ label: 'Model calls', value: total('calls') },
			{ label: 'Input tokens', value: total('inputTokens') },
			{ label: 'Output tokens', value: total('outputTokens') }
		];
	});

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

<div class="w-full space-y-6 p-4 md:p-6">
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

	{#snippet figures(items: { label: string; value: number }[])}
		<dl class="grid grid-cols-3 gap-4">
			{#each items as item (item.label)}
				<div class="flex flex-col-reverse justify-end gap-1">
					<dt class="text-xs text-muted-foreground">{item.label}</dt>
					<dd class="font-heading text-3xl tabular-nums">{number.format(item.value)}</dd>
				</div>
			{/each}
		</dl>
	{/snippet}

	<div class="grid gap-4 xl:grid-cols-2">
		{#if stats.isError}
			<Alert.Root variant="destructive" class="xl:col-span-2">
				<Alert.Title>Could not load your stats</Alert.Title>
				<Alert.Description>Check that the Atlas API is running, then reload.</Alert.Description>
			</Alert.Root>
		{:else if !mail || !ai || !inboxFigures || !aiFigures}
			<Skeleton class="h-72 w-full" />
			<Skeleton class="h-72 w-full" />
		{:else}
			<Card.Root>
				<Card.Header>
					<Card.Title>Mail</Card.Title>
					<Card.Description>Your inbox now, and mail received over 14 days.</Card.Description>
				</Card.Header>
				<Card.Content class="flex flex-col gap-6">
					{@render figures(inboxFigures)}
					<BarChart label="Messages received per day" data={mail.received} />
					<dl class="flex flex-col divide-y border-t text-sm">
						{#each mail.categories as row (row.category)}
							<div class="flex justify-between py-2">
								<dt>{row.category ? categoryLabels[row.category] : 'Not triaged yet'}</dt>
								<dd class="tabular-nums">{number.format(row.threads)}</dd>
							</div>
						{/each}
					</dl>
				</Card.Content>
			</Card.Root>

			<Card.Root>
				<Card.Header>
					<Card.Title>AI usage</Card.Title>
					<Card.Description>Model calls and tokens over 14 days.</Card.Description>
				</Card.Header>
				<Card.Content class="flex flex-col gap-6">
					{@render figures(aiFigures)}
					<BarChart label="Tokens per day" data={ai.tokens} />
					<table class="w-full border-t text-sm">
						<thead class="text-left text-xs text-muted-foreground">
							<tr>
								<th class="py-2 font-normal">Used by</th>
								<th class="py-2 text-right font-normal">Calls</th>
								<th class="py-2 text-right font-normal">Input</th>
								<th class="py-2 text-right font-normal">Output</th>
							</tr>
						</thead>
						<tbody class="divide-y border-t tabular-nums">
							{#each ai.features as row (row.feature)}
								<tr>
									<th class="py-2 text-left font-normal">{featureLabels[row.feature]}</th>
									<td class="py-2 text-right">{number.format(row.calls)}</td>
									<td class="py-2 text-right">{number.format(row.inputTokens)}</td>
									<td class="py-2 text-right">{number.format(row.outputTokens)}</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</Card.Content>
			</Card.Root>
		{/if}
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
