<script lang="ts">
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
	import CaretLeftIcon from 'phosphor-svelte/lib/CaretLeft';
	import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';
	import MapPinIcon from 'phosphor-svelte/lib/MapPin';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { untrack } from 'svelte';
	import {
		calendarColor,
		groupByDay,
		isTentative,
		periodLabel,
		periodRange,
		type CalendarMode
	} from '@atlas/api/calendar/day';
	import { conflictingEventIds } from '@atlas/api/calendar/overlaps';
	import {
		addDaysToKey,
		addMonthsToKey,
		calendarDateToInstant,
		isSameCalendarDay,
		resolveTimeZone
	} from '@atlas/api/time';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Item from '#lib/components/ui/item/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import { client } from '#lib/orpc.js';

	type EventItem = Awaited<ReturnType<typeof client.calendar.events>>['events'][number];

	const modes: { value: CalendarMode; label: string }[] = [
		{ value: 'day', label: 'Day' },
		{ value: 'week', label: 'Week' },
		{ value: 'month', label: 'Month' }
	];

	const timeZone = resolveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
	const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone });
	const month = new Intl.DateTimeFormat(undefined, { month: 'short', timeZone });
	const dayNumber = new Intl.DateTimeFormat(undefined, { day: 'numeric', timeZone });
	const time = new Intl.DateTimeFormat(undefined, {
		hour: '2-digit',
		minute: '2-digit',
		timeZone
	});
	const dateTime = new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		timeZone
	});

	let mode = $state<CalendarMode>('week');
	let anchor = $state(new Date());
	let events = $state.raw<EventItem[]>([]);
	let truncated = $state(false);
	let loadedKey = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);
	let requestId = 0;

	const range = $derived(periodRange(anchor, mode, timeZone));
	const rangeKey = $derived(`${range.startDate}|${range.endDate}|${range.timeZone}`);
	const title = $derived(periodLabel(range, mode));
	const groups = $derived(groupByDay(events, range));
	const current = $derived(loadedKey === rangeKey);
	const showSkeleton = $derived(!current && error === null);

	function isSameLocalDay(a: Date, b: Date) {
		return isSameCalendarDay(a, b, timeZone);
	}

	function setMode(value: string) {
		if (value !== 'day' && value !== 'week' && value !== 'month') return;
		mode = value;
	}

	function shiftPeriod(direction: -1 | 1) {
		const current = periodRange(anchor, mode, timeZone);
		const next =
			mode === 'month'
				? addMonthsToKey(current.startDate, direction)
				: addDaysToKey(current.startDate, direction * (mode === 'week' ? 7 : 1));
		anchor = calendarDateToInstant(next, timeZone);
	}

	function goToday() {
		anchor = new Date();
	}

	async function load(start: string, end: string, zone: string) {
		const id = ++requestId;
		busy = true;
		error = null;
		try {
			const result = await client.calendar.events({ start, end, timeZone: zone });
			if (id !== requestId) return;
			events = result.events;
			truncated = result.truncated;
			loadedKey = `${start}|${end}|${zone}`;
		} catch (err) {
			if (id !== requestId) return;
			error = err instanceof Error ? err.message : 'Something went wrong.';
		} finally {
			if (id === requestId) busy = false;
		}
	}

	function reload() {
		return load(range.startDate, range.endDate, range.timeZone);
	}

	$effect(() => {
		const start = range.startDate;
		const end = range.endDate;
		const zone = range.timeZone;
		untrack(() => load(start, end, zone));
	});
</script>

{#snippet listSkeleton()}
	<div class="flex flex-col gap-6" role="status" aria-busy="true">
		<span class="sr-only">Loading calendar events</span>
		{#each [1, 2, 3] as section (section)}
			<div class="grid gap-3 sm:grid-cols-[5rem_1fr] sm:gap-5" aria-hidden="true">
				<div class="flex items-baseline gap-2 sm:flex-col sm:gap-1">
					<Skeleton class="h-3 w-8" />
					<Skeleton class="h-7 w-9" />
				</div>
				<div class="flex flex-col gap-2">
					<Skeleton class="h-16 w-full" />
					<Skeleton class="h-16 w-full" />
				</div>
			</div>
		{/each}
	</div>
{/snippet}

<div class="mx-auto flex w-full max-w-3xl flex-col gap-5 p-4 md:p-6">
	<header class="flex items-start justify-between gap-3">
		<div class="flex flex-col gap-1">
			<h1 class="font-heading text-2xl font-medium">Calendar</h1>
			<p class="text-sm text-muted-foreground">
				Events from your synced calendars, grouped by day, with overlapping events marked.
			</p>
		</div>
		<Button
			variant="outline"
			size="icon"
			aria-label="Refresh events"
			title="Refresh events"
			disabled={busy}
			onclick={reload}
		>
			{#if busy}<Spinner />{:else}<ArrowsClockwiseIcon />{/if}
		</Button>
	</header>

	<section
		class="flex flex-col gap-3 border-y py-3 sm:flex-row sm:items-center sm:justify-between"
		aria-label="Choose a period"
	>
		<div class="flex flex-wrap items-center gap-2">
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="Previous period"
				title="Previous period"
				onclick={() => shiftPeriod(-1)}
			>
				<CaretLeftIcon />
			</Button>
			<Button variant="outline" size="sm" onclick={goToday}>Today</Button>
			<Button
				variant="ghost"
				size="icon-sm"
				aria-label="Next period"
				title="Next period"
				onclick={() => shiftPeriod(1)}
			>
				<CaretRightIcon />
			</Button>
			<p class="ml-1 font-heading text-lg font-medium" aria-live="polite">{title}</p>
		</div>
		<ToggleGroup.Root
			type="single"
			variant="outline"
			size="sm"
			aria-label="Period length"
			value={mode}
			onValueChange={setMode}
		>
			{#each modes as option (option.value)}
				<ToggleGroup.Item value={option.value}>{option.label}</ToggleGroup.Item>
			{/each}
		</ToggleGroup.Root>
	</section>

	{#if error}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Couldn't load events</Alert.Title>
			<Alert.Description>{error}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" disabled={busy} onclick={reload}>Retry</Button>
			</Alert.Action>
		</Alert.Root>
	{/if}

	{#if showSkeleton}
		{@render listSkeleton()}
	{:else if current && groups.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><CalendarBlankIcon /></Empty.Media>
				<Empty.Title>No events in this period</Empty.Title>
				<Empty.Description>
					Nothing is scheduled here. Pick another period or sync a calendar account.
				</Empty.Description>
			</Empty.Header>
			<Empty.Content>
				<Button variant="outline" href="/connectors?tab=calendar">Open Connectors</Button>
			</Empty.Content>
		</Empty.Root>
	{:else if current}
		<div class="flex flex-col gap-6">
			{#each groups as group (group.key)}
				{@const dayId = `day-${group.key}`}
				{@const dayConflictIds = conflictingEventIds(group.events, timeZone)}
				<section class="grid gap-3 sm:grid-cols-[5rem_1fr] sm:gap-5" aria-labelledby={dayId}>
					<div class="flex items-baseline gap-2 sm:flex-col sm:gap-0">
						<time
							id={dayId}
							datetime={group.key}
							class="flex items-baseline gap-2 sm:flex-col sm:gap-0"
						>
							<span class="text-xs font-medium text-muted-foreground">
								{weekday.format(group.date)}
							</span>
							<span class="font-heading text-3xl leading-none font-medium tabular-nums">
								{dayNumber.format(group.date)}
							</span>
							<span class="text-xs text-muted-foreground">{month.format(group.date)}</span>
						</time>
					</div>
					<Item.Group class="gap-2">
						{#each group.events as event (event.id)}
							{@const start = new Date(event.start)}
							{@const end = new Date(event.end)}
							{@const tentative = isTentative(event.status)}
							<Item.Root variant="outline">
								<Item.Media class="self-start pt-0.5">
									<div class="flex w-16 shrink-0 flex-col items-start gap-0.5 text-xs tabular-nums">
										{#if event.allDay}
											<Badge variant="secondary">All day</Badge>
										{:else}
											<span class="font-medium">
												{isSameLocalDay(start, group.date)
													? time.format(start)
													: dateTime.format(start)}
											</span>
											<span class="text-muted-foreground">
												{isSameLocalDay(start, end) ? time.format(end) : dateTime.format(end)}
											</span>
										{/if}
									</div>
								</Item.Media>
								<Item.Content class="min-w-0">
									<Item.Title class="w-full justify-between gap-2">
										<span class="min-w-0 truncate">{event.summary || '(no title)'}</span>
										<span class="flex shrink-0 items-center gap-1">
											{#if dayConflictIds.has(event.id)}
												<Tooltip.Root>
													<Tooltip.Trigger>
														<Badge variant="destructive">Conflict</Badge>
													</Tooltip.Trigger>
													<Tooltip.Content>Overlaps another event</Tooltip.Content>
												</Tooltip.Root>
											{/if}
											{#if event.recurring}
												<Badge variant="outline">Repeats</Badge>
											{/if}
										</span>
									</Item.Title>
									{#if event.location || tentative}
										<Item.Description class="flex flex-wrap items-center gap-x-2 gap-y-1">
											{#if event.location}
												<span class="flex min-w-0 items-center gap-1">
													<MapPinIcon class="size-3.5 shrink-0" />
													<span class="truncate">{event.location}</span>
												</span>
											{/if}
											{#if tentative}
												<Badge variant="outline">Tentative</Badge>
											{/if}
										</Item.Description>
									{/if}
									<div class="flex items-center gap-1.5 text-xs text-muted-foreground">
										<span
											class="size-2 shrink-0 rounded-full"
											style:background-color={calendarColor(event.calendar.color)}
											aria-hidden="true"
										></span>
										<span class="truncate">{event.calendar.name}</span>
									</div>
									{#if event.notes.length}
										<ul class="flex flex-col gap-1 border-l-2 pl-2 text-sm text-muted-foreground">
											{#each event.notes as note (note.id)}
												<li class="wrap-break-word whitespace-pre-wrap">{note.content}</li>
											{/each}
										</ul>
									{/if}
								</Item.Content>
							</Item.Root>
						{/each}
					</Item.Group>
				</section>
			{/each}
			{#if truncated}
				<p class="text-xs text-muted-foreground">
					Showing the first {events.length} events. Conflicts cover only the events shown.
					Narrow the period to see the rest.
				</p>
			{/if}
		</div>
	{/if}
</div>
