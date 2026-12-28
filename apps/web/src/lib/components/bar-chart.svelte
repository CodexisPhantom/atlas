<script lang="ts">
	let { label, data }: { label: string; data: { day: string; value: number }[] } = $props();

	const peak = $derived(Math.max(0, ...data.map((point) => point.value)));
	const date = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
	const format = (day: string) => date.format(new Date(day));
</script>

<figure class="flex flex-col gap-2">
	<figcaption class="flex justify-between text-xs text-muted-foreground">
		<span>{label}</span>
		<span>Peak {peak.toLocaleString('en')}</span>
	</figcaption>
	<ul class="flex h-24 items-end gap-1 border-b">
		{#each data as point (point.day)}
			{@const text = `${format(point.day)}: ${point.value.toLocaleString('en')}`}
			<li class="flex h-full flex-1 items-end" title={text}>
				<span class="sr-only">{text}</span>
				<span
					class="w-full rounded-t-sm bg-primary"
					style:height="{(point.value / (peak || 1)) * 100}%"
					style:min-height={point.value ? '2px' : '0'}
				></span>
			</li>
		{/each}
	</ul>
	<div class="flex justify-between text-xs text-muted-foreground">
		<span>{format(data[0]!.day)}</span>
		<span>{format(data.at(-1)!.day)}</span>
	</div>
</figure>
