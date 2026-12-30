import { db } from './db.ts';

/** What beginPortalEmail writes to the activity log when someone starts their own account. */
export const STARTED_ACCOUNT = ' started a portal account';

/** SQL, for a query over `families f`: someone has finished signing up, or signed in. */
export const claimedSql = () => db()`(f.password_hash <> '' or f.google_sub is not null or f.email_verified_at is not null or f.last_sign_in_at is not null
	or exists (select 1 from family_emails e where e.family_id = f.id and (e.verified_at is not null or e.password_hash is not null or e.google_sub is not null)))`;

/**
 * SQL, for a query over `families f`: the family began at the public sign-in form, not with staff.
 * The log line is written right after the family is, so an older one (a sign-up since deleted,
 * then the same email added by staff) doesn't count. A setup email or link can't tell the two apart: a
 * family staff added gets those too when it first signs in.
 */
export const selfStartedSql = () => db()`f.id in (
	select own.id from activity a join (
		select id, created_at, lower(email) as email from families
		union select owner.id, owner.created_at, e.email from family_emails e join families owner on owner.id = e.family_id
	) own on a.summary = own.email || ${STARTED_ACCOUNT}::text
	where a.kind = 'family' and a.created_at >= own.created_at and a.created_at < own.created_at + interval '10 minutes')`;
