import type { APIRoute } from 'astro';
import { portalTokenLive, recordAttempt, tooManyAttempts } from '@tca/school';
import { clientKey } from '../lib/security.ts';
import { leaveSetup } from '../lib/leave-setup.ts';

export const prerender = false;

export const GET: APIRoute = async ({ url, redirect, request }) => {
	const token = url.searchParams.get('token') || '';
	const ip = clientKey(request);
	if (await tooManyAttempts('verify', ip, 20)) return leaveSetup(new URL('/reset-expired', url));
	await recordAttempt('verify', ip);
	const live = token ? await portalTokenLive(token) : null;
	if (!live) return leaveSetup(new URL('/reset-expired', url));
	return redirect(`/setup?token=${encodeURIComponent(token)}`);
};
