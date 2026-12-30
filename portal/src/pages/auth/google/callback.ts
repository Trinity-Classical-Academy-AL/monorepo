import type { APIRoute } from 'astro';
import { FAMILY_COOKIE, FAMILY_SESSION_DAYS, issueFamilySession, linkGoogleAccount, readFamilyId, signInWithGoogle } from '@tca/school';
import { consumeGoogleState, rememberNext } from '../../../lib/security.ts';
import { signInLanding } from '../../../lib/landing.ts';

export const prerender = false;

export const GET: APIRoute = async ({ url, cookies, redirect, request }) => {
	const code = url.searchParams.get('code') || '';
	const clientId = process.env.GOOGLE_CLIENT_ID || '';
	const clientSecret = process.env.GOOGLE_CLIENT_SECRET || '';
	if (!code || !clientId || !clientSecret) return redirect('/?error=google');
	const state = consumeGoogleState(cookies, url.searchParams.get('state') || '');
	if (!state) return redirect('/?error=google');
	const callback = new URL('/auth/google/callback', url.origin).toString();
	const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
		method: 'POST',
		headers: { 'content-type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: callback, grant_type: 'authorization_code' }),
	});
	if (!tokenResponse.ok) return redirect('/?error=google');
	const token = (await tokenResponse.json()) as { access_token?: string };
	if (!token.access_token) return redirect('/?error=google');
	const profileResponse = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
		headers: { authorization: `Bearer ${token.access_token}` },
	});
	if (!profileResponse.ok) return redirect('/?error=google');
	const profile = (await profileResponse.json()) as { sub?: string; email?: string; given_name?: string; family_name?: string; email_verified?: boolean };
	if (!profile.sub || !profile.email || profile.email_verified === false) return redirect('/?error=google');
	const link = state.link;
	const signedIn = readFamilyId(request);
	if (link && signedIn) {
		const linked = await linkGoogleAccount({ familyId: signedIn, emailId: link, sub: profile.sub, email: profile.email });
		return redirect(linked.ok ? '/account' : `/account?error=${encodeURIComponent(linked.error)}`);
	}
	const family = await signInWithGoogle({
		sub: profile.sub,
		email: profile.email,
		givenName: profile.given_name || '',
		familyName: profile.family_name || '',
	});
	cookies.set(FAMILY_COOKIE, issueFamilySession(family.id, family.sessionEmail), {
		httpOnly: true,
		path: '/',
		sameSite: 'lax',
		secure: url.protocol === 'https:',
		maxAge: FAMILY_SESSION_DAYS * 86400,
	});
	rememberNext(cookies, url.protocol === 'https:', state.next || '');
	// The person's own access picks the page (lib/landing.ts). Keep the OAuth code/state query out of the destination on Netlify.
	return redirect(new URL(await signInLanding(cookies, family.id, family.sessionEmail), url.origin).href, 303);
};
