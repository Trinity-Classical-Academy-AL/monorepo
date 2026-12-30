/**
 * A light brake on the feedback button: 12 reports per address every 10 minutes. It lives in this
 * server instance's memory (nothing to store or clean up), so it slows a runaway script rather than
 * promising an exact count. FEEDBACK_RATE_LIMIT changes the number; 0 turns it off (tests).
 */
const WINDOW_MS = 10 * 60 * 1000;
const KEYS_MAX = 5000;
const DEFAULT_LIMIT = 12;
const recent = new Map<string, number[]>();

function configured(): number {
	const value = process.env.FEEDBACK_RATE_LIMIT?.trim();
	return value && /^\d+$/.test(value) ? Number(value) : DEFAULT_LIMIT;
}

/** Counts this request. False when the address has used up its allowance. */
export function feedbackAllowed(key: string, now = Date.now(), limit = configured()): boolean {
	if (limit === 0) return true;
	const times = (recent.get(key) ?? []).filter((time) => now - time < WINDOW_MS);
	if (times.length >= limit) { recent.set(key, times); return false; }
	times.push(now);
	// Re-inserted last, so the oldest address is the one dropped when the map is full.
	recent.delete(key);
	recent.set(key, times);
	if (recent.size > KEYS_MAX) recent.delete(recent.keys().next().value!);
	return true;
}
