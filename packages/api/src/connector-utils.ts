const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60_000;

/** 1, 2, 4, 8 ... minutes after consecutive failures, capped at one hour. */
export function backoffDelay(failureCount: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(failureCount - 1, 0), BACKOFF_MAX_MS);
}

/**
 * Google and Infomaniak display app passwords as four groups of four ("abcd efgh ijkl mnop").
 * The spaces are not part of the password, so a pasted grouped value loses them.
 */
export function normalizeAppPassword(password: string): string {
  const trimmed = password.trim();
  return /^(\S{4} ){3}\S{4}$/.test(trimmed) ? trimmed.replaceAll(" ", "") : password;
}
