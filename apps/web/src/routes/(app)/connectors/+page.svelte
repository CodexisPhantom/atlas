<script lang="ts">
	import CalendarConnectors from '#lib/components/connectors/calendar-connectors.svelte';
	import MailConnectors from '#lib/components/connectors/mail-connectors.svelte';
	import * as Tabs from '#lib/components/ui/tabs/index.js';

	let tab = $state('mail');
</script>

<div class="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 md:p-6">
	<header class="flex flex-col gap-1">
		<h1 class="font-heading text-2xl font-medium">Connectors</h1>
		<p class="text-sm text-muted-foreground">
			Mail and calendar accounts Atlas reads and writes, with their connection status and app
			passwords.
		</p>
	</header>
	<Tabs.Root bind:value={tab} class="gap-4">
		<Tabs.List aria-label="Connector type">
			<Tabs.Trigger value="mail">Mail</Tabs.Trigger>
			<Tabs.Trigger value="calendar">Calendar</Tabs.Trigger>
		</Tabs.List>
		<Tabs.Content value="mail">
			<MailConnectors />
		</Tabs.Content>
		<Tabs.Content value="calendar">
			<CalendarConnectors />
		</Tabs.Content>
	</Tabs.Root>
</div>
