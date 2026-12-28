<script lang="ts">
	import { createMutation, createQuery, useQueryClient } from '@tanstack/svelte-query';
	import ArrowCounterClockwiseIcon from 'phosphor-svelte/lib/ArrowCounterClockwise';
	import CalendarBlankIcon from 'phosphor-svelte/lib/CalendarBlank';
	import CheckIcon from 'phosphor-svelte/lib/Check';
	import ListChecksIcon from 'phosphor-svelte/lib/ListChecks';
	import PlusIcon from 'phosphor-svelte/lib/Plus';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import { calendarDateToInstant, resolveTimeZone, toDateKey } from '@atlas/api/time';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Select from '#lib/components/ui/select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import { orpc } from '#lib/orpc.js';
	import { cn } from '#lib/utils.js';

	type View = 'open' | 'completed';
	type Priority = 'low' | 'medium' | 'high';
	const priorities: Priority[] = ['low', 'medium', 'high'];

	const queryClient = useQueryClient();
	const listKey = orpc.tasks.list.key();
	const timeZone = resolveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);

	let view = $state<View>('open');
	let title = $state('');
	let priority = $state<Priority>('medium');
	let dueDate = $state('');

	const tasksQuery = createQuery(() =>
		orpc.tasks.list.queryOptions({ input: { status: view } })
	);
	const tasks = $derived(tasksQuery.data ?? []);

	const invalidate = () => queryClient.invalidateQueries({ queryKey: listKey });
	const addMutation = createMutation(() => ({
		...orpc.tasks.create.mutationOptions(),
		onSuccess: () => {
			title = '';
			priority = 'medium';
			dueDate = '';
		},
		onSettled: invalidate
	}));
	const completeMutation = createMutation(() => ({
		...orpc.tasks.complete.mutationOptions(),
		onSettled: invalidate
	}));
	const reopenMutation = createMutation(() => ({
		...orpc.tasks.reopen.mutationOptions(),
		onSettled: invalidate
	}));

	const addError = $derived(addMutation.error?.message ?? null);
	const listError = $derived(
		completeMutation.error?.message ?? reopenMutation.error?.message ?? null
	);

	function addTask(event: SubmitEvent) {
		event.preventDefault();
		const trimmed = title.trim();
		if (!trimmed) return;
		addMutation.mutate({
			title: trimmed,
			priority,
			dueDate: dueDate || null
		});
	}

	function todayString() {
		return toDateKey(new Date(), timeZone);
	}

	const today = $derived(todayString());

	const priorityLabel = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
	const priorityVariant = (value: string): 'destructive' | 'secondary' | 'outline' =>
		value === 'high' ? 'destructive' : value === 'medium' ? 'secondary' : 'outline';
	const dueLabel = (due: string) =>
		new Intl.DateTimeFormat(undefined, {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			timeZone
		}).format(calendarDateToInstant(due, timeZone));
</script>

{#snippet listSkeleton()}
	<div class="flex flex-col gap-2" aria-busy="true" aria-label="Loading tasks">
		{#each [0, 1, 2] as placeholder (placeholder)}
			<div class="flex items-center gap-3 border px-4 py-3">
				<Skeleton class="size-7 shrink-0 rounded-full" />
				<div class="flex flex-1 flex-col gap-2">
					<Skeleton class="h-4 w-1/2" />
					<Skeleton class="h-3 w-1/4" />
				</div>
				<Skeleton class="h-5 w-16 rounded-4xl" />
			</div>
		{/each}
	</div>
{/snippet}

<div class="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 md:p-6">
	<header class="flex flex-wrap items-start justify-between gap-3">
		<div class="flex flex-col gap-1">
			<h1 class="font-heading text-2xl font-medium">Tasks</h1>
			<p class="text-sm text-muted-foreground">
				{view === 'open'
					? 'Open tasks, earliest due date first.'
					: 'Tasks you have finished.'}
			</p>
		</div>
		<ToggleGroup.Root
			type="single"
			variant="outline"
			size="sm"
			value={view}
			onValueChange={(value) => {
				if (value === 'open' || value === 'completed') view = value;
			}}
			aria-label="Task status"
		>
			<ToggleGroup.Item value="open">Open</ToggleGroup.Item>
			<ToggleGroup.Item value="completed">Completed</ToggleGroup.Item>
		</ToggleGroup.Root>
	</header>

	<Card.Root>
		<Card.Header>
			<Card.Title>Add a task</Card.Title>
			<Card.Description>It appears in the open list right away.</Card.Description>
		</Card.Header>
		<Card.Content class="flex flex-col gap-4">
			{#if addError}
				<Alert.Root variant="destructive">
					<WarningCircleIcon />
					<Alert.Title>Task not saved</Alert.Title>
					<Alert.Description>{addError}</Alert.Description>
				</Alert.Root>
			{/if}
			<form onsubmit={addTask}>
				<Field.Group class="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem_10rem_auto] sm:items-end">
					<Field.Field>
						<Field.Label for="task-title">Title</Field.Label>
						<Input
							id="task-title"
							placeholder="Call Paul"
							autocomplete="off"
							disabled={addMutation.isPending}
							bind:value={title}
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="task-priority">Priority</Field.Label>
						<Select.Root
							type="single"
							value={priority}
							onValueChange={(value) => {
								if (value === 'low' || value === 'medium' || value === 'high') priority = value;
							}}
						>
							<Select.Trigger
								id="task-priority"
								class="w-full"
								disabled={addMutation.isPending}
							>
								{priorityLabel(priority)}
							</Select.Trigger>
							<Select.Content>
								<Select.Group>
									{#each priorities as option (option)}
										<Select.Item value={option} label={priorityLabel(option)} />
									{/each}
								</Select.Group>
							</Select.Content>
						</Select.Root>
					</Field.Field>
					<Field.Field>
						<Field.Label for="task-due">Due date</Field.Label>
						<Input
							id="task-due"
							type="date"
							disabled={addMutation.isPending}
							bind:value={dueDate}
						/>
					</Field.Field>
					<Button
						type="submit"
						class="h-10 sm:h-8"
						disabled={addMutation.isPending || !title.trim()}
					>
						{#if addMutation.isPending}
							<Spinner data-icon="inline-start" />
						{:else}
							<PlusIcon data-icon="inline-start" />
						{/if}
						Add task
					</Button>
				</Field.Group>
			</form>
		</Card.Content>
	</Card.Root>

	{#if listError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Could not update task</Alert.Title>
			<Alert.Description>{listError}</Alert.Description>
		</Alert.Root>
	{/if}

	{#if tasksQuery.isError}
		<Alert.Root variant="destructive">
			<WarningCircleIcon />
			<Alert.Title>Could not load tasks</Alert.Title>
			<Alert.Description>{tasksQuery.error.message}</Alert.Description>
			<Alert.Action>
				<Button variant="outline" size="sm" onclick={() => tasksQuery.refetch()}>Retry</Button>
			</Alert.Action>
		</Alert.Root>
	{:else if tasksQuery.isPending}
		{@render listSkeleton()}
	{:else if tasks.length === 0}
		<Empty.Root class="border">
			<Empty.Header>
				<Empty.Media variant="icon"><ListChecksIcon /></Empty.Media>
				<Empty.Title>{view === 'open' ? 'No open tasks' : 'No completed tasks'}</Empty.Title>
				<Empty.Description>
					{view === 'open'
						? 'Add one above, or ask Atlas in chat: remind me to call Paul Friday, high priority.'
						: 'Finished tasks show up here.'}
				</Empty.Description>
			</Empty.Header>
		</Empty.Root>
	{:else}
		<Card.Root>
			<Card.Content class="p-0">
				<ul class="flex flex-col divide-y">
					{#each tasks as task (task.id)}
						{@const busy =
							(completeMutation.isPending && completeMutation.variables?.id === task.id) ||
							(reopenMutation.isPending && reopenMutation.variables?.id === task.id)}
						<li class="flex items-start gap-3 px-4 py-3">
							{#if task.status === 'open'}
								<Button
									variant="outline"
									size="icon-sm"
									class="mt-0.5"
									aria-label={`Complete ${task.title}`}
									title="Complete task"
									disabled={busy}
									onclick={() => completeMutation.mutate({ id: task.id })}
								>
									{#if busy}<Spinner />{:else}<CheckIcon />{/if}
								</Button>
							{:else}
								<Button
									variant="ghost"
									size="icon-sm"
									class="mt-0.5"
									aria-label={`Reopen ${task.title}`}
									title="Reopen task"
									disabled={busy}
									onclick={() => reopenMutation.mutate({ id: task.id })}
								>
									{#if busy}<Spinner />{:else}<ArrowCounterClockwiseIcon />{/if}
								</Button>
							{/if}
							<div class="flex min-w-0 flex-1 flex-col gap-1">
								<span
									class={cn(
										'wrap-break-word',
										task.status === 'completed'
											? 'text-sm text-muted-foreground line-through'
											: 'text-sm font-medium'
									)}
								>
									{task.title}
								</span>
								<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
									{#if task.dueDate}
										<span
											class={task.status === 'open' && task.dueDate < today
												? 'flex items-center gap-1 text-destructive'
												: 'flex items-center gap-1'}
										>
											<CalendarBlankIcon />
											{task.status === 'open' && task.dueDate < today ? 'Overdue' : 'Due'}
											{dueLabel(task.dueDate)}
										</span>
									{/if}
									{#if task.source === 'chat'}
										<span>From chat</span>
									{/if}
								</div>
							</div>
							<Badge variant={priorityVariant(task.priority)}>
								{priorityLabel(task.priority)}
							</Badge>
						</li>
					{/each}
				</ul>
			</Card.Content>
		</Card.Root>
	{/if}
</div>
