<script lang="ts">
	import { goto } from "$app/navigation";
	import { authClient } from "#lib/auth-client.js";
	import type { LayoutProps } from "./$types";

	let { children }: LayoutProps = $props();

	const session = authClient.useSession();

	$effect(() => {
		if ($session.data) goto("/dashboard");
	});
</script>

<div
	class="flex min-h-svh flex-col items-center justify-center bg-background p-6 md:p-10"
>
	<div class="w-full max-w-sm">
		{@render children()}
	</div>
</div>
