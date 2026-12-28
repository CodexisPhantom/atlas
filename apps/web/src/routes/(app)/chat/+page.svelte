<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUp';
	import ChatCircleIcon from 'phosphor-svelte/lib/ChatCircle';
	import FileTextIcon from 'phosphor-svelte/lib/FileText';
	import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
	import WrenchIcon from 'phosphor-svelte/lib/Wrench';
	import { resolveTimeZone } from '@atlas/api/time';
	import * as Attachment from '#lib/components/ui/attachment/index.js';
	import * as Bubble from '#lib/components/ui/bubble/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as CodeBlock from '#lib/components/ui/code-block/index.js';
	import * as Empty from '#lib/components/ui/empty/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import * as Marker from '#lib/components/ui/marker/index.js';
	import * as Message from '#lib/components/ui/message/index.js';
	import * as MessageScroller from '#lib/components/ui/message-scroller/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import * as Trace from '#lib/components/ui/trace/index.js';
	import { client } from '#lib/orpc.js';

	type ToolCallView = { name: string; arguments: unknown; result: unknown };
	type MessageView = { id: number; role: 'user' | 'assistant'; content: string; toolCalls: ToolCallView[] };
	type ProposalView = { id: string; actionType: string; summary: string; status: string };

	const suggestions = [
		'What needs my attention in my inbox?',
		'Summarize my unread mail',
		'Which approvals are waiting?'
	];

	const proposalTools = new Set(['create_proposal', 'edit_proposal', 'draft_mail_reply']);
	const timeZone = resolveTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);

	let sessionId = $state<string | null>(page.url.searchParams.get('session'));
	let messages = $state<MessageView[]>([]);
	let input = $state('');
	let busy = $state(false);
	let error = $state<string | null>(null);
	let failedInput = $state<string | null>(null);
	let textarea = $state<HTMLTextAreaElement | null>(null);
	let nextId = 0;

	const thinking = $derived(
		busy &&
			messages.length > 0 &&
			messages[messages.length - 1]!.role === 'assistant' &&
			!messages[messages.length - 1]!.content
	);

	$effect(() => {
		if (!sessionId || messages.length || busy) return;
		client.chat
			.listMessages({ sessionId })
			.then((rows) => {
				messages = rows.map((row) => ({
					id: nextId++,
					role: row.role,
					content: row.content,
					toolCalls: row.toolCalls.map(({ name, arguments: args, result }) => ({
						name,
						arguments: args,
						result
					}))
				}));
			})
			.catch((err: Error) => (error = err.message));
	});

	function proposalOf(call: ToolCallView): ProposalView | null {
		if (!proposalTools.has(call.name)) return null;
		const result = call.result;
		if (!result || typeof result !== 'object') return null;
		const row = result as Record<string, unknown>;
		if (typeof row.id !== 'string' || typeof row.summary !== 'string') return null;
		return {
			id: row.id,
			summary: row.summary,
			actionType: typeof row.actionType === 'string' ? row.actionType : 'action',
			status: typeof row.status === 'string' ? row.status : 'pending'
		};
	}

	/** Sends one turn. `appendUser` is false only when the user turn is already on screen. */
	async function send(text: string, appendUser = true) {
		const content = text.trim();
		if (!content || busy) return;
		busy = true;
		error = null;
		failedInput = null;
		input = '';
		try {
			if (!sessionId) {
				sessionId = (await client.chat.createSession()).id;
				goto(`?session=${sessionId}`, { replaceState: true });
			}
			if (appendUser) messages.push({ id: nextId++, role: 'user', content, toolCalls: [] });
			messages.push({ id: nextId++, role: 'assistant', content: '', toolCalls: [] });
			const reply = messages[messages.length - 1]!;
			for await (const chunk of await client.chat.stream({ sessionId, content, timeZone })) {
				if (chunk.type === 'text') reply.content += chunk.delta;
				else if (chunk.type === 'tool_call')
					reply.toolCalls.push({
						name: chunk.call.name,
						arguments: chunk.call.arguments,
						result: chunk.result
					});
				else error = chunk.message;
			}
			if (error) failedInput = content;
		} catch (err) {
			error = err instanceof Error ? err.message : 'The message could not be sent.';
			failedInput = content;
		} finally {
			const last = messages[messages.length - 1];
			if (last?.role === 'assistant' && !last.content && !last.toolCalls.length) messages.pop();
			busy = false;
		}
	}

	function restoreInput() {
		if (!failedInput) return;
		input = failedInput;
		failedInput = null;
		error = null;
		textarea?.focus();
	}
</script>

<div class="mx-auto flex h-full w-full max-w-3xl flex-col gap-3 p-4 md:p-6">
	{#if messages.length === 0}
		<Empty.Root class="min-h-0 flex-1">
			<Empty.Header>
				<Empty.Media variant="icon"><ChatCircleIcon /></Empty.Media>
				<Empty.Title>Ask Atlas</Empty.Title>
				<Empty.Description>
					Atlas reads your mail and proposes actions. Nothing sends without your approval.
				</Empty.Description>
			</Empty.Header>
			<Empty.Content class="flex-row flex-wrap justify-center">
				{#each suggestions as suggestion (suggestion)}
					<Button variant="outline" disabled={busy} onclick={() => send(suggestion)}>
						{suggestion}
					</Button>
				{/each}
			</Empty.Content>
		</Empty.Root>
	{:else}
		<MessageScroller.Provider autoScroll>
			<MessageScroller.Root class="min-h-0 flex-1">
				<MessageScroller.Viewport class="pr-1">
					<MessageScroller.Content class="gap-4 pb-2">
						{#each messages as message, index (message.id)}
							{@const proposals = message.toolCalls
								.map(proposalOf)
								.filter((proposal): proposal is ProposalView => proposal !== null)}
							<MessageScroller.Item
								messageId={String(message.id)}
								scrollAnchor={message.role === 'user'}
							>
								{#if message.role === 'user'}
									<Message.Root align="end">
										<Message.Content>
											<Bubble.Root align="end" variant="muted">
												<Bubble.Content class="whitespace-pre-wrap">{message.content}</Bubble.Content>
											</Bubble.Root>
										</Message.Content>
									</Message.Root>
								{:else}
									<Message.Root>
										<Message.Content class="gap-3">
											{#if message.content}
												<p class="leading-relaxed whitespace-pre-wrap">{message.content}</p>
											{/if}
											{#each proposals as proposal (proposal.id)}
												<Attachment.Root>
													<Attachment.Media><FileTextIcon /></Attachment.Media>
													<Attachment.Content>
														<Attachment.Title>{proposal.summary}</Attachment.Title>
														<Attachment.Description>
															{proposal.actionType.replaceAll('_', ' ')} · {proposal.status}
														</Attachment.Description>
													</Attachment.Content>
													<Attachment.Actions>
														<Button href="/approvals" variant="outline" size="sm">Review</Button>
													</Attachment.Actions>
												</Attachment.Root>
											{/each}
											{#if message.toolCalls.length}
												<Trace.Root>
													{#each message.toolCalls as call, callIndex (callIndex)}
														<Trace.Collapsible>
															<Trace.CollapsibleTrigger>
																<Trace.Line>
																	<Trace.Icon><WrenchIcon /></Trace.Icon>
																	<Trace.Title>Used {call.name}</Trace.Title>
																</Trace.Line>
															</Trace.CollapsibleTrigger>
															<Trace.CollapsibleContent class="space-y-2">
																{#each [['Arguments', call.arguments], ['Result', call.result]] as [title, value] (title)}
																	{@const json = JSON.stringify(value, null, 2) ?? ''}
																	<CodeBlock.Root size="sm">
																		<CodeBlock.Header>
																			<CodeBlock.Title>{title}</CodeBlock.Title>
																			<CodeBlock.Actions>
																				<CodeBlock.CopyButton value={json} />
																			</CodeBlock.Actions>
																		</CodeBlock.Header>
																		<CodeBlock.Content class="max-h-64" code={json} />
																	</CodeBlock.Root>
																{/each}
															</Trace.CollapsibleContent>
														</Trace.Collapsible>
													{/each}
												</Trace.Root>
											{/if}
											{#if thinking && index === messages.length - 1}
												<Trace.Line status="running"><Trace.Title>Thinking…</Trace.Title></Trace.Line>
											{/if}
										</Message.Content>
									</Message.Root>
								{/if}
							</MessageScroller.Item>
						{/each}
						{#if error}
							<MessageScroller.Item messageId="error">
								<Marker.Root class="items-start text-destructive">
									<Marker.Icon><WarningCircleIcon /></Marker.Icon>
									<Marker.Content>{error}</Marker.Content>
									{#if failedInput}
										<Button variant="ghost" size="sm" class="shrink-0" onclick={restoreInput}>
											Retry
										</Button>
									{/if}
								</Marker.Root>
							</MessageScroller.Item>
						{/if}
					</MessageScroller.Content>
				</MessageScroller.Viewport>
				<MessageScroller.Button />
			</MessageScroller.Root>
		</MessageScroller.Provider>
	{/if}

	{#if error && messages.length === 0}
		<Marker.Root class="items-start text-destructive">
			<Marker.Icon><WarningCircleIcon /></Marker.Icon>
			<Marker.Content>{error}</Marker.Content>
			{#if failedInput}
				<Button variant="ghost" size="sm" class="shrink-0" onclick={restoreInput}>Retry</Button>
			{/if}
		</Marker.Root>
	{/if}

	<form
		class="shrink-0"
		onsubmit={(event) => {
			event.preventDefault();
			send(input);
		}}
	>
		<InputGroup.Root>
			<InputGroup.Textarea
				bind:ref={textarea}
				bind:value={input}
				rows={1}
				placeholder="Ask Atlas…"
				aria-label="Message Atlas"
				class="max-h-40 min-h-11 px-3 py-3 md:min-h-9"
				onkeydown={(event) => {
					if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
						event.preventDefault();
						send(input);
					}
				}}
			/>
			<InputGroup.Addon align="block-end">
				<span class="pl-1 text-xs text-muted-foreground max-sm:hidden">
					Enter to send · Shift+Enter for a new line
				</span>
				<InputGroup.Button
					type="submit"
					size="icon-sm"
					variant="default"
					class="ml-auto size-9 sm:size-8"
					aria-label="Send message"
					disabled={busy || !input.trim()}
				>
					{#if busy}<Spinner />{:else}<ArrowUpIcon />{/if}
				</InputGroup.Button>
			</InputGroup.Addon>
		</InputGroup.Root>
	</form>
</div>
