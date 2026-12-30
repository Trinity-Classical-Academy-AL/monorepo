type NetlifyLocals = { netlify?: { context?: { waitUntil?: (work: Promise<unknown>) => void } } };

/**
 * Let work finish without holding up the answer. On Netlify a function can be frozen as soon as it
 * responds, so a promise nobody waits for may never finish. The @astrojs/netlify adapter hands over
 * the function's context (locals.netlify.context), and its waitUntil keeps the function alive until
 * the work settles. Without that (local dev, tests), wait here instead, but never longer than `limitMs`.
 * Never throws, whatever the work does; `onError` hears about a failure.
 */
export async function finishAfterResponse(locals: object, work: Promise<unknown>, onError: (error: unknown) => void, limitMs = 4000): Promise<void> {
	const settled = work.then(() => undefined, onError).catch(() => undefined);
	const context = (locals as NetlifyLocals).netlify?.context;
	if (typeof context?.waitUntil === 'function') {
		try { context.waitUntil(settled); return; } catch { /* wait for it here */ }
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([settled, new Promise<void>((done) => { timer = setTimeout(done, limitMs); })]);
	clearTimeout(timer);
}
