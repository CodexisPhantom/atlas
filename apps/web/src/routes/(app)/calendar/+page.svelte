<script lang="ts">
	import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
	import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
	import CaretLeftIcon from 'phosphor-svelte/lib/CaretLeft';
	import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';
	import MapPinIcon from 'phosphor-svelte/lib/MapPin';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { untrack } from 'svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Item from '#lib/components/ui/item/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { client } from '#lib/orpc.js';

	type EventItem = Awaited<ReturnType<typeof client.calendar.events>>['events'][number];
	type Mode = 'day' | 'week' | 'month';
	type DayGroup = { key: string; date: Date; events: EventItem[] };

	const modes: { value: Mode; label: string }[] = [
		{ value: 'day', label: 'Day' },
		{ value: 'week', label: 'Week' },
		{ value: 'month', label: 'Month' }
	];

	const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
	const month = new Intl.DateTimeFormat(undefined, { month: 'short' });
	const monthYear = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
	const dayNumber = new Intl.DateTimeFormat(undefined, { day: 'numeric' });
	const monthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
	const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
	const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
	const dateTime = new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit'
	});

	let mode = $state<Mode>('week');
	let anchor = $state(startOfDay(new Date()));
	let events = $state<EventItem[]>([]);
	let truncated = $state(false);
	let loadedKey = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);
	let requestId = 0;

	const range = $derived(periodRange(anchor, mode));
	const rangeKey = $derived(`${range.start.toISOString()}|${range.end.toISOString()}`);
	const title = $derived(periodLabel(range, mode));
	const groups = $derived(groupByDay(events, range));
	const current = $derived(loadedKey === rangeKey);
	const showSkeleton = $derived(!current && error === null);

	function pad(value: number) {
		return String(value).padStart(2, '0');
	}

	function startOfDay(date: Date) {
		return new Date(date.getFullYear(), date.getMonth(), date.getDate());
	}

	function addDays(date: Date, days: number) {
		return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
	}

	function startOfWeek(date: Date) {
		const offset = (date.getDay() + 6) % 7;
		return addDays(startOfDay(date), -offset);
	}

	function periodRange(anchorDate: Date, selectedMode: Mode) {
		if (selectedMode === 'day') {
			return { start: startOfDay(anchorDate), end: addDays(anchorDate, 1) };
		}
		if (selectedMode === 'week') {
			const start = startOfWeek(anchorDate);
			return { start, end: addDays(start, 7) };
		}
		const start = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
		const end = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + 1, 1);
		return { start, end };
	}

	function periodLabel(period: { start: Date; end: Date }, selectedMode: Mode) {
		if (selectedMode === 'day') return fullDate.format(period.start);
		if (selectedMode === 'month') return monthYear.format(period.start);
		const last = addDays(period.end, -1);
		const sameYear = period.start.getFullYear() === last.getFullYear();
		if (sameYear && period.start.getMonth() === last.getMonth()) {
			return `${monthDay.format(period.start)} – ${dayNumber.format(last)}, ${last.getFullYear()}`;
		}
		if (sameYear) {
			return `${monthDay.format(period.start)} – ${monthDay.format(last)}, ${last.getFullYear()}`;
		}
		return `${monthDay.format(period.start)}, ${period.start.getFullYear()} – ${monthDay.format(last)}, ${last.getFullYear()}`;
	}

	function eventDayRange(event: EventItem) {
		if (event.allDay) {
			const [year, monthIndex, day] = event.start.slice(0, 10).split('-').map(Number);
			const first = new Date(year!, monthIndex! - 1, day!);
			const [endYear, endMonthIndex, endDay] = event.end.slice(0, 10).split('-').map(Number);
			const endDate = new Date(endYear!, endMonthIndex! - 1, endDay!);
			const last = endDate.getTime() > first.getTime() ? addDays(endDate, -1) : first;
			return { first, last };
		}
		const start = new Date(event.start);
		const end = new Date(event.end);
		const first = startOfDay(start);
		const last =
			end.getTime() > start.getTime() ? startOfDay(new Date(end.getTime() - 1)) : first;
		return { first, last };
	}

	function groupByDay(items: EventItem[], period: { start: Date; end: Date }): DayGroup[] {
		const byDay = new Map<string, DayGroup>();
		for (const event of items) {
			const { first, last } = eventDayRange(event);
			if (first.getTime() >= period.end.getTime() || last.getTime() < period.start.getTime()) {
				continue;
			}
			let day = first.getTime() < period.start.getTime() ? startOfDay(period.start) : first;
			const limit =
				last.getTime() >= period.end.getTime() ? addDays(startOfDay(period.end), -1) : last;
			while (day.getTime() <= limit.getTime()) {
				const key = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
				const existing = byDay.get(key);
				if (existing) existing.events.push(event);
				else byDay.set(key, { key, date: day, events: [event] });
				day = addDays(day, 1);
			}
		}
		return [...byDay.values()]
			.sort((a, b) => a.date.getTime() - b.date.getTime())
			.map((group) => ({
				...group,
				events: group.events.sort(
					(a, b) =>
						Number(b.allDay) - Number(a.allDay) ||
						a.start.localeCompare(b.start) ||
						(a.summary ?? '').localeCompare(b.summary ?? '') ||
						a.id.localeCompare(b.id)
				)
			}));
	}

	function isSameLocalDay(a: Date, b: Date) {
		return (
			a.getFullYear() === b.getFullYear() &&
			a.getMonth() === b.getMonth() &&
			a.getDate() === b.getDate()
		);
	}

	function setMode(value: string) {
		if (value !== 'day' && value !== 'week' && value !== 'month') return;
		mode = value;
	}

	function shiftPeriod(direction: -1 | 1) {
		if (mode === 'day') anchor = addDays(anchor, direction);
		else if (mode === 'week') anchor = addDays(anchor, direction * 7);
		else anchor = new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1);
	}

	function goToday() {
		anchor = startOfDay(new Date());
	}

	async function load(start: string, end: string) {
		const id = ++requestId;
		busy = true;
		error = null;
		try {
			const result = await client.calendar.events({ start, end });
			if (id !== requestId) return;
			events = result.events;
			truncated = result.truncated;
			loadedKey = `${start}|${end}`;
		} catch (err) {
			if (id !== requestId) return;
			error = err instanceof Error ? err.message : 'Something went wrong.';
		} finally {
			if (id === requestId) busy = false;
		}
	}

	function reload() {
		return load(range.start.toISOString(), range.end.toISOString());
	}

	$effect(() => {
		const start = range.start.toISOString();
		const end = range.end.toISOString();
		untrack(() => load(start, end));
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
				Events from your mirrored calendars, grouped by day.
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
				<section class="grid gap-3 sm:grid-cols-[5rem_1fr] sm:gap-5" aria-labelledby={dayId}>
					<div class="flex items-baseline gap-2 sm:flex-col sm:gap-0">
						<time id={dayId} datetime={group.key} class="contents sm:flex sm:flex-col">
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
							<Item.Root variant="outline">
								<Item.Media class="self-start pt-0.5">
									<div class="flex w-16 shrink-0 flex-col items-start gap-0.5 text-xs tabular-nums">
										{#if event.allDay}
											<Badge variant="secondary">All day</Badge>
										{:else}
											<span class="font-medium">{time.format(start)}</span>
											<span class="text-muted-foreground">
												{isSameLocalDay(start, end) ? time.format(end) : dateTime.format(end)}
											</span>
										{/if}
									</div>
								</Item.Media>
								<Item.Content class="min-w-0">
									<Item.Title class="w-full justify-between gap-2">
										<span class="min-w-0 truncate">{event.summary || '(no title)'}</span>
										{#if event.recurring}
											<Badge variant="outline">Repeats</Badge>
										{/if}
									</Item.Title>
									{#if event.location || event.status === 'TENTATIVE'}
										<Item.Description class="flex flex-wrap items-center gap-x-2 gap-y-1">
											{#if event.location}
												<span class="flex min-w-0 items-center gap-1">
													<MapPinIcon class="size-3.5 shrink-0" />
													<span class="truncate">{event.location}</span>
												</span>
											{/if}
											{#if event.status === 'TENTATIVE'}
												<Badge variant="outline">Tentative</Badge>
											{/if}
										</Item.Description>
									{/if}
									<div class="flex items-center gap-1.5 text-xs text-muted-foreground">
										<span
											class="size-2 shrink-0 rounded-full"
											style:background-color={event.calendar.color ?? 'var(--primary)'}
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
					Showing the first {events.length} events. Narrow the period to see the rest.
				</p>
			{/if}
		</div>
	{/if}
</div>
