import type { AstroGlobal } from 'astro';
import { runActions, toastFrom } from '../actions.ts';
import { csrfToken } from '../security.ts';
import {
	addDocComment, currentGuardian, deleteDocComment, deleteDocDraft, editDocComment, docBySlug, docVersions, docThreads,
	commentLock, publishDocVersion, setDocVersionLabel, saveDocDraft, setDocThreadStatus, startDocDraft,
	documentRecipientCounts, notifyDocument, portalOrigin, setDocAudience, VISIBILITY_OPTIONS,
} from '@tca/school';
import { emailedParam, emailedToast } from './documents.ts';

/**
 * The review workspace for one document (/staff/documents/<slug>): staff and admins
 * read any version and comment on passages; admins also edit the draft in place,
 * start a new draft and publish. State lives in the query string:
 *   ?version=<id>              which version (default: the draft, else the published one)
 *   &filter=open|resolved|all  which threads the rail shows (and highlights)
 *   &confirm=publish|delete-draft|visibility|label   (the last three from the header's ⋯ menu, admins)
 * Publishing emails no one unless the admin ticks "Email families that it's available" (or "Email
 * staff") in the publish confirm, right then; changing who can see it never emails.
 * Every version is the same page (DocPage): one Markdown body. On a draft, admins write in place:
 * it autosaves the whole body and the numbering choice (`save-doc`, JSON).
 * Every change below is checked on the server; staff get 403 for admin actions. Comments
 * (new, reply, resolve, reopen, edit, delete) work on the draft only; a comment's author edits or deletes
 * it (from the card's ⋯ menu), and admins may delete any; published and archived versions are
 * a clean read-only view with no comments loaded.
 */
export async function loadDocReview(Astro: AstroGlobal, family: NonNullable<AstroGlobal['locals']['family']>) {
	const secure = Astro.url.protocol === 'https:';
	const csrf = csrfToken(Astro.cookies, secure);
	const roles = (Astro.locals.roles ?? family.roles) as string[];
	const admin = roles.includes('admin');
	const email = Astro.locals.sessionEmail || family.email;
	const params = Astro.url.searchParams;
	const doc = await docBySlug(String(Astro.params.slug ?? ''));
	if (!doc) return new Response(null, { status: 404 });
	const root = `/staff/documents/${doc.slug}`;
	const at = (versionId: string) => `${root}?version=${versionId}`;
	const needAdmin = () => ({ error: 'Only admins can change documents.', status: 403 });
	const author = async () => ({ name: (await currentGuardian(family.id, email))?.name || family.name || email, email });
	// Actions name a version; it must belong to this document.
	const versions0 = await docVersions(doc.id);
	const own = (form: FormData) => { const id = String(form.get('version') ?? ''); return versions0.some((item) => item.id === id) ? id : ''; };
	// Comments are for drafts only: a comment action naming a published or archived version is refused
	// here, and again in school-docs (addDocComment, setDocThreadStatus) for anything that gets past this.
	// Where a comment action returns to: the rail's filter as it was (`back`), on this document only.
	const back = (form: FormData) => { const value = String(form.get('back') ?? ''); return value.startsWith(`${root}?`) ? value : at(own(form)); };
	const draftOnly = (form: FormData) => { const lock = commentLock(versions0.find((item) => item.id === own(form))?.status); return lock ? { error: lock, status: 409 } : null; };

	// The editor's autosave answers with JSON instead of a redirect.
	let saved: Response | null = null;
	const result = await runActions(Astro, {
		'start-draft': async () => {
			if (!admin) return needAdmin();
			const outcome = await startDocDraft(doc.id, email);
			return outcome.ok ? { redirect: `${at(outcome.id)}&started=1` } : { error: outcome.error };
		},
		label: async (form) => {
			if (!admin) return needAdmin();
			const id = own(form);
			const outcome = await setDocVersionLabel(id, String(form.get('label') ?? ''));
			return outcome.ok ? { redirect: `${at(id)}&labeled=1` } : { error: outcome.error };
		},
		publish: async (form) => {
			if (!admin) return needAdmin();
			const id = own(form);
			const outcome = await publishDocVersion(id, email);
			if (!outcome.ok) return { error: outcome.error };
			// Only when ticked in this confirm, and only after the publish went through.
			const emailed = form.get('email') === 'on'
				? await notifyDocument({ kind: 'page', audience: doc.audience, title: doc.title, link: `${portalOrigin()}/documents/${doc.slug}` })
				: null;
			return { redirect: `${at(id)}&published=1${emailed ? `&emailed=${emailedParam(emailed)}` : ''}` };
		},
		visibility: async (form) => {
			if (!admin) return needAdmin();
			const outcome = await setDocAudience(doc.id, String(form.get('audience') ?? ''));
			const versionId = own(form);
			return outcome.ok ? { redirect: `${versionId ? `${at(versionId)}&` : `${root}?`}visible=1` } : { error: outcome.error };
		},
		'delete-draft': async (form) => {
			if (!admin) return needAdmin();
			const outcome = await deleteDocDraft(own(form));
			return outcome.ok ? { redirect: `${root}?discarded=1` } : { error: outcome.error };
		},
		'save-doc': async (form) => {
			const json = (body: unknown, status = 200) => { saved = new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }); return {}; };
			if (!admin) return json({ ok: false, error: 'Only admins can change documents.' }, 403);
			const body = form.get('body');
			if (typeof body !== 'string') return json({ ok: false, error: 'That save didn’t come through. Try again.' }, 400);
			// The revisions this editor last knew the draft at (a tab whose last save's answer was lost knows two).
			const base = form.has('base') ? String(form.get('base')).split(',').filter(Boolean).slice(0, 8) : undefined;
			// Where each comment's passage is now (doc-editor.ts): kept with the body so comments stay found.
			let anchors: { id: string; quote: string; occurrence: number }[] = [];
			try { const parsed = JSON.parse(String(form.get('anchors') ?? '[]')); if (Array.isArray(parsed)) anchors = parsed; } catch { /* none */ }
			const outcome = await saveDocDraft({ versionId: own(form), body, by: email, base, anchors });
			return outcome.ok ? json({ ok: true, revision: outcome.revision }) : json({ ok: false, error: outcome.error, conflict: outcome.conflict }, 409);
		},
		comment: async (form) => {
			const locked = draftOnly(form);
			if (locked) return locked;
			const occurrence = String(form.get('occurrence') ?? '');
			const outcome = await addDocComment({
				versionId: own(form), parentId: String(form.get('parent') ?? '') || undefined, body: String(form.get('body') ?? ''),
				quote: String(form.get('quote') ?? ''), occurrence: occurrence === '' ? null : Number(occurrence), author: await author(),
			});
			return outcome.ok ? { redirect: `${at(own(form))}&commented=1&thread=${outcome.threadId}` } : { error: outcome.error, fields: outcome.fields };
		},
		'edit-comment': async (form) => {
			const locked = draftOnly(form);
			if (locked) return locked;
			const outcome = await editDocComment({ id: String(form.get('id') ?? ''), versionId: own(form), body: String(form.get('body') ?? ''), by: email });
			return outcome.ok ? { redirect: `${back(form)}&edited=1&thread=${outcome.threadId}` } : { error: outcome.error, fields: outcome.fields, status: outcome.fields ? 400 : 403 };
		},
		'delete-comment': async (form) => {
			const locked = draftOnly(form);
			if (locked) return locked;
			const outcome = await deleteDocComment({ id: String(form.get('id') ?? ''), versionId: own(form), by: email, admin });
			return outcome.ok ? { redirect: `${back(form)}&deleted=1${outcome.threadId ? `&thread=${outcome.threadId}` : ''}` } : { error: outcome.error, status: 403 };
		},
		'thread-status': async (form) => {
			const locked = draftOnly(form);
			if (locked) return locked;
			const status = form.get('status') === 'resolved' ? 'resolved' : 'open';
			const outcome = await setDocThreadStatus(String(form.get('id') ?? ''), status, email);
			return outcome.ok ? { redirect: `${back(form)}&${status === 'resolved' ? 'resolved' : 'reopened'}=1` } : { error: outcome.error };
		},
	});
	if (saved) return saved as Response;
	// A save-doc whose CSRF token expired never reaches its handler: answer the editor in JSON too.
	if (Astro.request.method === 'POST' && 'error' in result && result.error && Astro.request.headers.get('accept')?.includes('application/json')) {
		return new Response(JSON.stringify({ ok: false, error: result.error }), { status: 403, headers: { 'content-type': 'application/json' } });
	}
	if ('redirect' in result) return Astro.redirect(result.redirect, 303);
	if (result.status) Astro.response.status = result.status;

	const versions = Astro.request.method === 'POST' ? await docVersions(doc.id) : versions0;
	const version = versions.find((item) => item.id === params.get('version'))
		?? versions.find((item) => item.status === 'draft') ?? versions.find((item) => item.status === 'published') ?? versions[0] ?? null;
	const draft = versions.find((item) => item.status === 'draft') ?? null;
	const published = versions.find((item) => item.status === 'published') ?? null;
	const filter = (['open', 'resolved', 'all'] as const).find((value) => value === params.get('filter')) ?? 'open';
	// Published and archived versions are read-only: their comments aren't loaded or shown.
	const commenting = version?.status === 'draft';
	const allThreads = version && commenting ? await docThreads(version.id) : [];
	const threads = allThreads.filter((thread) => filter === 'all' || thread.status === filter);
	const counts = { open: allThreads.filter((thread) => thread.status === 'open').length, resolved: allThreads.filter((thread) => thread.status === 'resolved').length };
	const editable = admin && version?.status === 'draft';
	const href = (extra: Record<string, string> = {}) => {
		const query = new URLSearchParams({ ...(version ? { version: version.id } : {}), ...extra });
		return `${root}${query.size ? `?${query}` : ''}`;
	};
	const toast = toastFrom(Astro.url, {
		started: 'New draft started.', labeled: 'Label saved.', visible: 'Saved. No one is emailed.',
		published: (_value, url) => `Published. Readers now see this version.${url.searchParams.has('emailed') ? emailedToast(url.searchParams.get('emailed')) : ''}`, discarded: 'Draft deleted.',
		commented: 'Comment added.', edited: 'Comment edited.', deleted: 'Comment deleted.', resolved: 'Comment resolved.', reopened: 'Comment reopened.',
	});
	const confirmParam = params.get('confirm') ?? '';
	// The publish confirm's opt-in email shows its exact reach. The confirm is rendered (hidden) on every
	// editable draft so it opens without a request, so the counts load with it.
	const recipients = editable ? await documentRecipientCounts('page') : null;
	return {
		recipients, visibilityOptions: VISIBILITY_OPTIONS.page,
		family, csrf, admin, me: email, editable, commenting, doc, versions, version, draft, published, threads, counts, filter,
		// Every thread's passage, shown or not: the editor follows them all through edits (resolved ones too).
		anchors: allThreads.map((thread) => ({ id: thread.id, quote: thread.quote, occurrence: thread.quoteOccurrence, done: thread.status === 'resolved' })),
		href, confirm: confirmParam, toast, error: result.error, active: params.get('thread') ?? '', focus: params.get('at') ?? '',
	};
}

export type DocReviewView = Exclude<Awaited<ReturnType<typeof loadDocReview>>, Response>;
