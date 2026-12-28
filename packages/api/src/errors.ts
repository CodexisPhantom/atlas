/** An error whose message is safe to return to the model or store in a tool result. */
export class SafeToolError extends Error {}

/**
 * Returns the message of a known safe error, otherwise logs the error type with a reference
 * (never the message, which may carry mail text or SQL parameters) and returns a generic error.
 */
export function toolError(scope: string, error: unknown): { error: string } {
  if (error instanceof SafeToolError) return { error: error.message };
  const ref = crypto.randomUUID();
  console.error("Unexpected tool error", {
    ref,
    scope,
    name: error instanceof Error ? error.name : typeof error,
  });
  return { error: `Something went wrong. Reference: ${ref}` };
}
