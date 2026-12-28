<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authClient } from '#lib/auth-client.js';
	import AppSidebar from '#lib/components/app-sidebar.svelte';
	import * as Breadcrumb from '#lib/components/ui/breadcrumb/index.js';
	import { Separator } from '#lib/components/ui/separator/index.js';
	import * as Sidebar from '#lib/components/ui/sidebar/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';

	const { children } = $props();
	const session = authClient.useSession();

	// Single auth guard for every page in the app shell.
	$effect(() => {
		if (!$session.isPending && !$session.data) goto('/login');
	});

	const labels: Record<string, string> = {
		dashboard: 'Dashboard',
		inbox: 'Inbox',
		contacts: 'Contacts',
		calendar: 'Calendar',
		tasks: 'Tasks',
		chat: 'Chat',
		approvals: 'Approvals',
		connectors: 'Connectors'
	};

	const segments = $derived(page.url.pathname.split('/').filter(Boolean));
	const sectionLabel = $derived(labels[segments[0]] ?? segments[0] ?? 'Dashboard');
	const nestedLabel = $derived(segments[0] === 'contacts' ? 'Contact' : 'Thread');
</script>

<svelte:head><title>Atlas</title></svelte:head>

{#if !$session.data}
	<div class="flex h-svh items-center justify-center">
		<Spinner class="size-6" />
	</div>
{:else}
	<Sidebar.Provider class="h-svh">
		<AppSidebar user={$session.data.user} />
		<Sidebar.Inset class="min-h-0 overflow-hidden">
			<header class="flex h-12 shrink-0 items-center gap-2 border-b px-4">
				<Sidebar.Trigger class="-ml-1" />
				<Separator orientation="vertical" class="mr-2 data-[orientation=vertical]:h-4" />
				<Breadcrumb.Root class="min-w-0">
					<Breadcrumb.List>
						<Breadcrumb.Item>
							{#if segments.length > 1}
								<Breadcrumb.Link href="/{segments[0]}">{sectionLabel}</Breadcrumb.Link>
							{:else}
								<Breadcrumb.Page>{sectionLabel}</Breadcrumb.Page>
							{/if}
						</Breadcrumb.Item>
						{#if segments.length > 1}
							<Breadcrumb.Separator />
							<Breadcrumb.Item><Breadcrumb.Page>{nestedLabel}</Breadcrumb.Page></Breadcrumb.Item>
						{/if}
					</Breadcrumb.List>
				</Breadcrumb.Root>
			</header>
			<div class="min-h-0 flex-1 overflow-y-auto">
				{@render children()}
			</div>
		</Sidebar.Inset>
	</Sidebar.Provider>
{/if}
