<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import AddressBookIcon from 'phosphor-svelte/lib/AddressBook';
	import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
	import CaretUpDownIcon from 'phosphor-svelte/lib/CaretUpDown';
	import ChatCircleIcon from 'phosphor-svelte/lib/ChatCircle';
	import CompassIcon from 'phosphor-svelte/lib/Compass';
	import ListChecksIcon from 'phosphor-svelte/lib/ListChecks';
	import PlugsIcon from 'phosphor-svelte/lib/Plugs';
	import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
	import SignOutIcon from 'phosphor-svelte/lib/SignOut';
	import SquaresFourIcon from 'phosphor-svelte/lib/SquaresFour';
	import TrayIcon from 'phosphor-svelte/lib/Tray';
	import { toast } from 'svelte-sonner';
	import { authClient } from '#lib/auth-client.js';
	import * as Avatar from '#lib/components/ui/avatar/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Sidebar from '#lib/components/ui/sidebar/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';

	let {
		user
	}: { user: { name: string; email: string; image?: string | null } } = $props();

	const items = [
		{ title: 'Dashboard', href: '/dashboard', icon: SquaresFourIcon },
		{ title: 'Inbox', href: '/inbox', icon: TrayIcon },
		{ title: 'Contacts', href: '/contacts', icon: AddressBookIcon },
		{ title: 'Calendar', href: '/calendar', icon: CalendarBlankIcon },
		{ title: 'Tasks', href: '/tasks', icon: ListChecksIcon },
		{ title: 'Chat', href: '/chat', icon: ChatCircleIcon },
		{ title: 'Approvals', href: '/approvals', icon: SealCheckIcon },
		{ title: 'Connectors', href: '/connectors', icon: PlugsIcon }
	];

	const displayName = $derived(user.name || user.email.split('@')[0] || 'User');
	const initials = $derived(displayName.slice(0, 2).toUpperCase());

	function isActive(href: string) {
		const path = page.url.pathname;
		return path === href || path.startsWith(`${href}/`);
	}

	let signingOut = $state(false);

	async function signOut() {
		if (signingOut) return;
		signingOut = true;
		await authClient
			.signOut({
				fetchOptions: {
					onSuccess: () => {
						toast.success('Signed out');
						goto('/login');
					},
					onError: (error) => {
						toast.error(error.error?.message || 'Could not sign out. Try again.');
					}
				}
			})
			.finally(() => {
				signingOut = false;
			});
	}
</script>

{#snippet avatar()}
	<Avatar.Root class="size-8">
		{#if user.image}<Avatar.Image src={user.image} alt={displayName} />{/if}
		<Avatar.Fallback>{initials}</Avatar.Fallback>
	</Avatar.Root>
	<div class="grid flex-1 text-left text-sm leading-tight">
		<span class="truncate font-medium">{displayName}</span>
		<span class="truncate text-xs text-muted-foreground">{user.email}</span>
	</div>
{/snippet}

<Sidebar.Root collapsible="icon">
	<Sidebar.Header>
		<Sidebar.Menu>
			<Sidebar.MenuItem>
				<Sidebar.MenuButton size="lg">
					{#snippet child({ props })}
						<a href="/dashboard" {...props}>
							<div
								class="flex aspect-square size-8 items-center justify-center bg-primary text-primary-foreground"
							>
								<CompassIcon />
							</div>
							<span class="font-heading text-base font-medium">Atlas</span>
						</a>
					{/snippet}
				</Sidebar.MenuButton>
			</Sidebar.MenuItem>
		</Sidebar.Menu>
	</Sidebar.Header>

	<Sidebar.Content>
		<nav aria-label="Main">
			<Sidebar.Group>
				<Sidebar.GroupContent>
					<Sidebar.Menu>
						{#each items as item (item.href)}
							{@const active = isActive(item.href)}
							<Sidebar.MenuItem>
								<Sidebar.MenuButton
									isActive={active}
									tooltipContent={item.title}
									class="max-md:h-11"
								>
									{#snippet child({ props })}
										<a
											href={item.href}
											aria-current={active ? 'page' : undefined}
											{...props}
										>
											<item.icon />
											<span>{item.title}</span>
										</a>
									{/snippet}
								</Sidebar.MenuButton>
							</Sidebar.MenuItem>
						{/each}
					</Sidebar.Menu>
				</Sidebar.GroupContent>
			</Sidebar.Group>
		</nav>
	</Sidebar.Content>

	<Sidebar.Footer>
		<Sidebar.Menu>
			<Sidebar.MenuItem>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger>
						{#snippet child({ props })}
							<Sidebar.MenuButton size="lg" class="max-md:h-14" {...props}>
								{@render avatar()}
								<CaretUpDownIcon class="ml-auto" />
							</Sidebar.MenuButton>
						{/snippet}
					</DropdownMenu.Trigger>
					<DropdownMenu.Content
						side="top"
						align="start"
						class="w-(--bits-dropdown-menu-anchor-width) min-w-56"
					>
						<DropdownMenu.Label class="flex items-center gap-2 font-normal">
							{@render avatar()}
						</DropdownMenu.Label>
						<DropdownMenu.Separator />
						<DropdownMenu.Item onSelect={signOut} disabled={signingOut}>
							{#if signingOut}
								<Spinner class="size-4" />
								Signing out…
							{:else}
								<SignOutIcon />
								Sign out
							{/if}
						</DropdownMenu.Item>
					</DropdownMenu.Content>
				</DropdownMenu.Root>
			</Sidebar.MenuItem>
		</Sidebar.Menu>
	</Sidebar.Footer>
	<Sidebar.Rail />
</Sidebar.Root>
