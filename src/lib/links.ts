// Single source of truth for external URLs that appear in multiple
// components/pages. If any of these change, update them here only.

/**
 * "Request an Interview", used by every interview CTA. Formaloo until the school
 * moves admissions into the portal; then change it to
 * 'https://portal.trinityclassical.academy/interview' (and set INTERVIEW_FORM=portal
 * on the portal site so its own links match). See docs/releases/2026-11-classroom.md.
 */
export const INTERVIEW_URL =
	'https://trinity-classicalalabama.formaloo.me/tqo8fo';

/** GivingFuel donation page. Used by the nav and footer "Give" links. */
export const GIVE_URL =
	'https://trinityclassical.givingfuel.com/trinity-classical-academy-general-giving';

/** ClassReach parent/student portal. */
export const CLASSREACH_URL =
	'https://trinityclassicalacademy.classreach.com/Login';

/** TCA Portal. Email links use PORTAL_ORIGIN and should match this host. */
export const PORTAL_URL = 'https://portal.trinityclassical.academy';

/** Public RSVP for the current Information & Enrollment Night (same event and
 *  URL the website banner uses; id is packages/school INFO_NIGHT_ID). */
export const INFO_NIGHT_RSVP_URL =
	`${PORTAL_URL}/rsvp/ec99c6a0-30da-4b66-8ccb-777c05360f4b`;

/** Create an account, then land on Request a tour. */
export const PORTAL_TOUR_SIGNUP = `${PORTAL_URL}/signup?next=tour`;

/** Sign in, then land on Request a tour. */
export const PORTAL_TOUR_SIGNIN = `${PORTAL_URL}/?next=tour`;

/** Formaloo teacher application form. Used by Careers and Hero CTAs. */
export const TEACHER_APP_URL =
	'https://trinity-classicalalabama.formaloo.me/8tozru';
