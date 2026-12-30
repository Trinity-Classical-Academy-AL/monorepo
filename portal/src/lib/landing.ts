import { sessionAccess } from '@tca/school';
import { landingAfterAuth } from './security.ts';

/**
 * Where someone goes right after signing in (password, account setup, Google, the dev login): the page
 * that asked for sign-in, else the home of the person's OWN access (sessionAccess, as the middleware
 * uses for every request), never the household's legacy families.roles. So Board-only lands on
 * Families, Admin (with or without Board) on Admin, a teacher on Teacher, and a family on their home.
 */
export async function signInLanding(cookies: import('astro').AstroCookies, familyId: string, email: string): Promise<string> {
	const { roles } = await sessionAccess(familyId, email);
	return landingAfterAuth(cookies, roles, email);
}
