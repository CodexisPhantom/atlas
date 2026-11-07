<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authClient } from '$lib/auth-client';
	import { client } from '$lib/orpc';

	type ToolCallView = { name: string; arguments: unknown; result: unknown };
	type MessageView = { role: 'user' | 'assistant'; content: string; toolCalls: ToolCallView[] };

	const sessionQuery = authClient.useSession();

	let sessionId = $state<string | null>(page.url.searchParams.get('session'));
	let messages = $state<MessageView[]>([]);
	let input = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);

	$effect(() => {
		if (!$sessionQuery.isPending && !$sessionQuery.data) goto('/login');
	});

	$effect(() => {
		if (!$sessionQuery.data || !sessionId || messages.length) return;
		client.chat
			.listMessages({ sessionId })
			.then((rows) => {
				messages = rows.map((row) => ({
					role: row.role,
					content: row.content,
					toolCalls: row.toolCalls.map(({ name, arguments: args, result }) => ({
						name,
						arguments: args,
						result,
					})),
				}));
			})
			.catch((err: Error) => (error = err.message));
	});

	async function send(event: SubmitEvent) {
		event.preventDefault();
		const content = input.trim();
		if (!content || busy) return;
		busy = true;
		error = null;
		input = '';
		try {
			if (!sessionId) {
				sessionId = (await client.chat.createSession()).id;
				goto(`?session=${sessionId}`, { replaceState: true, keepFocus: true });
			}
			messages.push({ role: 'user', content, toolCalls: [] });
			messages.push({ role: 'assistant', content: '', toolCalls: [] });
			const reply = messages[messages.length - 1]!;
			for await (const chunk of await client.chat.stream({ sessionId, content })) {
				if (chunk.type === 'text') reply.content += chunk.delta;
				else if (chunk.type === 'tool_call')
					reply.toolCalls.push({
						name: chunk.call.name,
						arguments: chunk.call.arguments,
						result: chunk.result,
					});
				else error = chunk.message;
			}
		} catch (err) {
			error = (err as Error).message;
		} finally {
			busy = false;
		}
	}
</script>

{#if !$sessionQuery.data}
	<div class="p-4">Loading...</div>
{:else}
	<div class="mx-auto flex h-full max-w-3xl flex-col gap-4 p-4">
		<div class="flex-1 space-y-3 overflow-y-auto">
			{#each messages as message, i (i)}
				<div class={message.role === 'user' ? 'text-right' : ''}>
					<div
						class="inline-block max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-left {message.role ===
						'user'
							? 'bg-neutral-800'
							: 'border border-neutral-800'}"
					>
						{message.content}
						{#each message.toolCalls as call, j (j)}
							<details class="mt-2 text-sm text-neutral-400">
								<summary>Tool: {call.name}</summary>
								<pre class="overflow-x-auto text-xs">{JSON.stringify(
										{ arguments: call.arguments, result: call.result },
										null,
										2
									)}</pre>
							</details>
						{/each}
					</div>
				</div>
			{/each}
		</div>
		{#if error}
			<p class="text-sm text-red-400">{error}</p>
		{/if}
		<form class="flex gap-2" onsubmit={send}>
			<input
				class="flex-1 rounded-md border border-neutral-800 bg-transparent px-3 py-2"
				placeholder="Ask Atlas..."
				bind:value={input}
				disabled={busy}
			/>
			<button class="rounded-md bg-neutral-100 px-4 py-2 text-neutral-900 disabled:opacity-50" disabled={busy}>
				Send
			</button>
		</form>
	</div>
{/if}
