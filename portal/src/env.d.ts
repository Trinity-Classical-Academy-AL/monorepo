/// <reference types="astro/client" />

declare namespace App {
	interface Locals {
		familyId: string;
		family: import('@tca/school').FamilyRow | null;
		sessionEmail: string;
		roles: Array<'prospect' | 'guardian' | 'admin' | 'staff' | 'finance' | 'super_admin' | 'developer' | 'board' | 'student'>;
		/** Set by the middleware when it shows /no-access for a refused page (Board): the page answers 403. */
		denied?: boolean;
		access: import('@tca/school').SessionAccess | null;
		/** Local dev only (dev/login.ts): the role switcher's markup, shown in the account menu. */
		devMenu?: string;
	}
}

interface ImportMetaEnv {
	readonly PORTAL_CSS_VERSION: string;
}
