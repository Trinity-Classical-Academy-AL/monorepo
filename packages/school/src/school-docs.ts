import { randomUUID } from 'node:crypto';
import { db, dbReady, type Sql } from './db.ts';
import type { Result } from './result.ts';
import { docPlainText, docRevision, findQuote, headingLocator, normalizeSpace, quoteIndexes, renderMarkdown, renumberMarkdown, slugify } from './doc-text.ts';
import { pageAudience, type PageAudience } from './document-access.ts';

/**
 * School documents with one lifecycle (the Family Handbook, Field Trip Policy, staff
 * procedures…): numbered versions (v1, v2…), each one Markdown body, drafted and
 * published as often as needed (no school-year coupling; an optional free-text label
 * like "2026–27 School Year" is just metadata). Families read the published version of
 * family documents. Staff comment on passages; admins edit the draft and publish it,
 * which archives the previous version. Nothing here emails (an admin's opt-in email at
 * publish is document-notify.ts, called by the page after publishing).
 */
export type DocAudience = PageAudience;
export type DocStatus = 'draft' | 'published' | 'archived';
export type SchoolDoc = { id: string; slug: string; title: string; description: string; audience: DocAudience; createdAt: string; updatedAt: string };
export type DocSummary = SchoolDoc & { published: DocVersion | null; draft: DocVersion | null; openComments: number };
/** `body`: the whole document as Markdown (a heading written with a number, `# 1. Purpose`, is numbered). */
export type DocVersion = {
	id: string; documentId: string; number: number; label: string; status: DocStatus; createdFromId: string;
	publishedAt: string; publishedBy: string; createdAt: string; updatedAt: string; body: string;
};
export type DocComment = {
	id: string; versionId: string; parentId: string; authorName: string; authorEmail: string; body: string;
	quote: string; quoteOccurrence: number | null;
	status: 'open' | 'resolved'; resolvedBy: string; resolvedAt: string; source: string; createdAt: string;
	/** When its author last edited it ('' = never). */
	editedAt: string;
	/** The heading the thread's passage sat under (threads only; '' when unknown). */
	anchorHeading: string;
};
/** A thread with its replies. `anchored`: its quote is still found in the document's text. */
export type DocThread = DocComment & { replies: DocComment[]; anchored: boolean };
export type DocAuthor = { name: string; email: string };

const iso = (value: unknown) => value instanceof Date ? value.toISOString() : value ? String(value) : '';
const clip = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const doc = (row: Record<string, unknown>): SchoolDoc => ({
	id: String(row.id), slug: String(row.slug), title: String(row.title), description: String(row.description ?? ''),
	audience: pageAudience(row.audience), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
});
const version = (row: Record<string, unknown>): DocVersion => ({
	id: String(row.id), documentId: String(row.document_id), number: Number(row.version_number ?? 0), label: String(row.label ?? ''),
	status: String(row.status) as DocStatus, createdFromId: row.created_from_version_id ? String(row.created_from_version_id) : '',
	publishedAt: iso(row.published_at), publishedBy: String(row.published_by ?? ''), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
	body: String(row.body_markdown ?? ''),
});
const comment = (row: Record<string, unknown>): DocComment => ({
	id: String(row.id), versionId: String(row.version_id ?? ''), parentId: row.parent_id ? String(row.parent_id) : '',
	authorName: String(row.author_name ?? ''), authorEmail: String(row.author_email ?? ''), body: String(row.body ?? ''),
	quote: String(row.quote ?? ''), quoteOccurrence: row.quote_occurrence == null ? null : Number(row.quote_occurrence),
	status: row.status === 'resolved' ? 'resolved' : 'open', resolvedBy: String(row.resolved_by ?? ''), resolvedAt: iso(row.resolved_at),
	source: String(row.source ?? 'portal'), createdAt: iso(row.created_at), editedAt: iso(row.edited_at),
	anchorHeading: String(row.anchor_heading ?? ''),
});

/** "v3": how a version is named everywhere. */
export const versionName = (item: Pick<DocVersion, 'number'>) => `v${item.number}`;

// ---- From sections to one body (once, automatically) ----

const shiftHeadings = (markdown: string) => markdown.replace(/^(#{1,3})(?=[ \t]+\S)/gm, '#$1');

/**
 * Versions written before documents were one body (body_markdown null) get one, built from their
 * sections in order: `# {title}`, the section's text with its headings one level down, sections
 * joined by `---` (so they read as before: numbered, with dividers between). Every comment moves to
 * the version; a thread's quote_occurrence is recounted over the whole text, picking the match its
 * section's occurrence pointed to (null when that can't be told). document_sections is left as is.
 * Idempotent: only null bodies are touched. Returns how many versions it converted.
 */
export async function convertSectionDocs(sql: Sql): Promise<number> {
	const versions = await sql`select id from document_versions where body_markdown is null for update`;
	for (const { id } of versions) {
		const versionId = String(id);
		const sections = await sql`select id, title, body_markdown from document_sections where version_id = ${versionId} order by sort_order, title`;
		let body = '';
		const spans = new Map<string, { start: number; end: number }>();
		for (const section of sections) {
			const own = shiftHeadings(String(section.body_markdown ?? '').replace(/\r\n?/g, '\n')).trim();
			body += `${body ? '\n\n---\n\n' : ''}# ${String(section.title).trim()}${own ? `\n\n${own}` : ''}`;
			// The section's own text is the tail of the document's text so far.
			const end = docPlainText(body).length;
			spans.set(String(section.id), { start: end - docPlainText(own).length, end });
		}
		const whole = docPlainText(body);
		await sql`update document_comments set version_id = ${versionId} where section_id in (select id from document_sections where version_id = ${versionId})`;
		const threads = await sql`select c.id, c.section_id, c.quote, c.quote_occurrence from document_comments c join document_sections s on s.id = c.section_id
			where s.version_id = ${versionId} and c.parent_id is null and c.quote <> ''`;
		for (const thread of threads) {
			const span = spans.get(String(thread.section_id));
			const quote = String(thread.quote);
			const length = normalizeSpace(quote).trim().length;
			const found = quoteIndexes(whole, quote);
			const inside = span ? found.filter((at) => at >= span.start && at + length <= span.end) : [];
			const asked = thread.quote_occurrence == null ? null : Number(thread.quote_occurrence);
			const pick = asked != null && asked >= 0 && asked < inside.length ? inside[asked] : inside.length === 1 ? inside[0] : -1;
			await sql`update document_comments set quote_occurrence = ${pick >= 0 ? found.indexOf(pick) : null} where id = ${String(thread.id)}`;
		}
		await sql`update document_versions set body_markdown = ${body}, numbered = true where id = ${versionId}`;
	}
	return versions.length;
}

/**
 * Numbering moved from the version (`numbered`, every Heading 1 or none) to each heading (a written
 * number, `# 1. Purpose`). A version still marked numbered gets a number on each Heading 1, then
 * numbered = false, so it reads as before. Comments stay put: numbers aren't part of the text.
 * Idempotent; nothing else reads `numbered` (the column stays: schema changes are additive).
 */
export async function convertNumberedDocs(sql: Sql): Promise<number> {
	const versions = await sql`select id, body_markdown from document_versions where numbered and body_markdown is not null for update`;
	for (const row of versions) {
		await sql`update document_versions set body_markdown = ${renumberMarkdown(String(row.body_markdown), true)}, numbered = false where id = ${String(row.id)}`;
	}
	return versions.length;
}

let converted: Promise<void> | null = null;
/** dbReady, then (once per process, one process at a time) convertSectionDocs and convertNumberedDocs. Every docs function starts here. */
export function docsReady(): Promise<void> {
	converted ??= (async () => {
		await dbReady();
		await db().begin(async (tx) => {
			const sql = tx as unknown as Sql;
			await sql`select pg_advisory_xact_lock(hashtext('school-docs-body'))`;
			await convertSectionDocs(sql);
			await convertNumberedDocs(sql);
		});
	})().catch((error) => { converted = null; throw error; });
	return converted;
}

// ---- Documents ----

/** Every document with its published and draft versions and open thread count (staff list). */
export async function listDocs(): Promise<DocSummary[]> {
	await docsReady();
	const sql = db();
	const [docs, versions, counts] = await Promise.all([
		sql`select * from documents order by audience, title`,
		sql`select * from document_versions where status in ('published', 'draft')`,
		sql`select e.document_id, count(*)::int as n from document_comments c join document_versions e on e.id = c.version_id
			where c.parent_id is null and c.status = 'open' and e.status = 'draft' group by e.document_id`,
	]);
	return docs.map((row) => {
		const id = String(row.id);
		const mine = versions.filter((item) => String(item.document_id) === id).map(version);
		return { ...doc(row), published: mine.find((item) => item.status === 'published') ?? null, draft: mine.find((item) => item.status === 'draft') ?? null, openComments: Number(counts.find((item) => String(item.document_id) === id)?.n ?? 0) };
	});
}

/** Published documents a reader may see: family documents, plus staff documents for staff. */
export async function listPublishedDocs(audiences: DocAudience[] = ['families']): Promise<(SchoolDoc & { version: DocVersion })[]> {
	await docsReady();
	const rows = await db()`
		select d.*, row_to_json(e) as version from documents d join document_versions e on e.document_id = d.id and e.status = 'published'
		where d.audience in ${db()(audiences)} order by d.title`;
	return rows.map((row) => ({ ...doc(row), version: version(row.version as Record<string, unknown>) }));
}

export async function docBySlug(slug: string): Promise<SchoolDoc | null> {
	await docsReady();
	const [row] = await db()`select * from documents where slug = ${String(slug ?? '').slice(0, 80)}`;
	return row ? doc(row) : null;
}

/** A new document starts as an empty draft, v1. */
export async function createDoc(input: { title: string; description?: string; audience: string; by: string }): Promise<Result<{ id: string; slug: string; versionId: string }>> {
	await docsReady();
	const title = clip(input.title, 160);
	if (!title) return { ok: false, error: 'Give the document a title.', fields: { title: 'Required' } };
	const audience: DocAudience = pageAudience(input.audience);
	return db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		const taken = new Set((await sql`select slug from documents`).map((row) => String(row.slug)));
		const base = slugify(title);
		let slug = base;
		for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`;
		const id = randomUUID(), versionId = randomUUID();
		await sql`insert into documents (id, slug, title, description, audience) values (${id}, ${slug}, ${title}, ${clip(input.description, 500)}, ${audience})`;
		await sql`insert into document_versions (id, document_id, version_number, status, body_markdown, numbered) values (${versionId}, ${id}, 1, 'draft', '', false)`;
		return { ok: true as const, id, slug, versionId };
	});
}

/** Rename a document or change who it's for (admins). */
export async function saveDocDetails(id: string, input: { title: string; description: string; audience: string }): Promise<Result> {
	await docsReady();
	const title = clip(input.title, 160);
	if (!title) return { ok: false, error: 'Give the document a title.', fields: { title: 'Required' } };
	const rows = await db()`update documents set title = ${title}, description = ${clip(input.description, 500)}, audience = ${pageAudience(input.audience)}, updated_at = now() where id = ${id} returning id`;
	return rows.length ? { ok: true } : { ok: false, error: 'That document is gone.' };
}

/** Change who can see a document (admins). A standing property: it never emails. */
export async function setDocAudience(id: string, audience: string): Promise<Result> {
	await docsReady();
	if (!UUID.test(id)) return { ok: false, error: 'That document is gone.' };
	const rows = await db()`update documents set audience = ${pageAudience(audience)}, updated_at = now() where id = ${id} returning id`;
	return rows.length ? { ok: true } : { ok: false, error: 'That document is gone.' };
}

// ---- Versions ----

export async function docVersions(documentId: string): Promise<DocVersion[]> {
	await docsReady();
	const rows = await db()`select * from document_versions where document_id = ${documentId}
		order by case status when 'draft' then 0 when 'published' then 1 else 2 end, version_number desc`;
	return rows.map(version);
}

/**
 * What readers see: a document's published version (its body is the text). Readers (signed out,
 * families, everyone on /documents) never get comments: this doesn't touch document_comments
 * at all, not even to count them.
 */
export async function publishedDoc(slug: string): Promise<{ doc: SchoolDoc; version: DocVersion } | null> {
	const found = await docBySlug(slug);
	if (!found) return null;
	const [row] = await db()`select * from document_versions where document_id = ${found.id} and status = 'published'`;
	return row ? { doc: found, version: version(row) } : null;
}

/** Is this slug a published Public document? (Signed-out readers: nothing else gets through.) */
export async function publicDocExists(slug: string): Promise<boolean> {
	await docsReady();
	const [row] = await db()`select 1 from documents d join document_versions e on e.document_id = d.id and e.status = 'published'
		where d.slug = ${String(slug ?? '').slice(0, 80)} and d.audience = 'public'`;
	return Boolean(row);
}

// ---- Previous years ----
//
// Every publish archives the version it replaces, so a document's history is its archived
// versions that were once published (published_at set). Readers see the last one published per
// label ("2025–26 School Year"), newest first, read-only at /documents/<slug>/v/<number>, to the
// same audience as the document today. Drafts never show; nothing here reads comments.

const labelKey = (item: Pick<DocVersion, 'label' | 'number'>) => item.label.trim().toLowerCase() || `#${item.number}`;
const wasPublished = (item: Pick<DocVersion, 'status' | 'publishedAt'>) => item.status === 'archived' && Boolean(item.publishedAt);

/**
 * "Previous years": the last published version per label, newest first, leaving out the current
 * one's label (its latest is the current version). An unlabeled version stands on its own.
 */
export function previousYears(versions: DocVersion[], current: Pick<DocVersion, 'id' | 'label' | 'number'> | null): DocVersion[] {
	const seen = new Set(current ? [labelKey(current)] : []);
	const past = versions.filter((item) => wasPublished(item) && item.id !== current?.id)
		.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt) || b.number - a.number);
	return past.filter((item) => {
		const key = labelKey(item);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** "2025–26" from "2025–26 School Year"; otherwise the label itself. */
export function versionYear(label: string): string {
	const match = /\b(\d{4}\s*[–-]\s*\d{2}(?:\d{2})?)\b/.exec(label);
	return match ? match[1].replace(/\s*[–-]\s*/, '–') : label.trim();
}

/** The banner on a previous version: "This is the 2025–26 handbook." (a handbook), "This is the 2025–26 Visitor Policy." */
export function pastVersionNote(title: string, item: Pick<DocVersion, 'label' | 'number'>): string {
	const name = /handbook/i.test(title) ? 'handbook' : title.trim();
	const year = versionYear(item.label);
	return year ? `This is the ${year} ${name}.` : `This is version ${item.number} of the ${name}.`;
}

/** A document's previous years for its reader (see previousYears). Empty without a published version. */
export async function docPreviousYears(documentId: string): Promise<DocVersion[]> {
	await docsReady();
	if (!UUID.test(documentId)) return [];
	const rows = await db()`select * from document_versions where document_id = ${documentId} and status in ('published', 'archived') and published_at is not null`;
	const all = rows.map(version);
	const current = all.find((item) => item.status === 'published');
	return current ? previousYears(all, current) : [];
}

/**
 * A previous version as readers see it (/documents/<slug>/v/<number>): an archived version that was
 * once published, while the document still has a published version to point back to. Never a
 * draft; never comments (same columns as publishedDoc).
 */
export async function pastDoc(slug: string, number: number): Promise<{ doc: SchoolDoc; version: DocVersion; current: DocVersion } | null> {
	if (!Number.isInteger(number) || number < 1) return null;
	const found = await docBySlug(slug);
	if (!found) return null;
	const rows = await db()`select * from document_versions where document_id = ${found.id}
		and ((status = 'archived' and published_at is not null and version_number = ${number}) or status = 'published')`;
	const current = rows.map(version).find((item) => item.status === 'published');
	const past = rows.map(version).find((item) => wasPublished(item) && item.number === number);
	return current && past ? { doc: found, version: past, current } : null;
}

/** Is this a previous version of a published Public document? (Signed-out readers only.) */
export async function publicPastDocExists(slug: string, number: number): Promise<boolean> {
	await docsReady();
	if (!Number.isInteger(number) || number < 1) return false;
	const [row] = await db()`select 1 from documents d
		join document_versions e on e.document_id = d.id and e.status = 'published'
		join document_versions p on p.document_id = d.id and p.status = 'archived' and p.published_at is not null and p.version_number = ${number}
		where d.slug = ${String(slug ?? '').slice(0, 80)} and d.audience = 'public'`;
	return Boolean(row);
}

const lockDoc = (sql: Sql, documentId: string) => sql`select id from documents where id = ${documentId} for update`;

/**
 * Start a new draft of a document (the next version number): a copy of its published
 * version's body, or empty when nothing is published. Any cadence: as often as needed.
 */
export async function startDocDraft(documentId: string, _by: string): Promise<Result<{ id: string }>> {
	await docsReady();
	return db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		if (!(await lockDoc(sql, documentId)).length) return { ok: false as const, error: 'That document is gone.' };
		const [draft] = await sql`select id from document_versions where document_id = ${documentId} and status = 'draft'`;
		if (draft) return { ok: false as const, error: 'There’s already a draft. Publish or delete it first.' };
		const [live] = await sql`select * from document_versions where document_id = ${documentId} and status = 'published'`;
		const [next] = await sql`select coalesce(max(version_number), 0) + 1 as n from document_versions where document_id = ${documentId}`;
		const id = randomUUID();
		await sql`insert into document_versions (id, document_id, version_number, status, created_from_version_id, body_markdown, numbered)
			values (${id}, ${documentId}, ${Number(next.n)}, 'draft', ${live ? String(live.id) : null}, ${live ? String(live.body_markdown ?? '') : ''}, false)`;
		return { ok: true as const, id };
	});
}

/** Throw away a draft version (and its comments). Only drafts can be deleted. */
export async function deleteDocDraft(versionId: string): Promise<Result> {
	await docsReady();
	if (!UUID.test(versionId)) return { ok: false, error: 'Only a draft can be deleted.' };
	const rows = await db()`delete from document_versions where id = ${versionId} and status = 'draft' returning id`;
	return rows.length ? { ok: true } : { ok: false, error: 'Only a draft can be deleted.' };
}

/** Set or clear a version's optional label (any status; e.g. "2026–27 School Year"). */
export async function setDocVersionLabel(versionId: string, label: string): Promise<Result> {
	await docsReady();
	if (!UUID.test(versionId)) return { ok: false, error: 'That version is gone.' };
	const rows = await db()`update document_versions set label = ${clip(label, 80)}, updated_at = now() where id = ${versionId} returning id`;
	return rows.length ? { ok: true } : { ok: false, error: 'That version is gone.' };
}

/**
 * Publish a draft: the document's published version is archived and the draft goes
 * live, in one transaction. No emails or notifications. Open comments don't block it.
 */
export async function publishDocVersion(versionId: string, by: string): Promise<Result<{ archivedId: string }>> {
	await docsReady();
	if (!UUID.test(versionId)) return { ok: false, error: 'Only a draft can be published.' };
	return db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		const [target] = await sql`select document_id from document_versions where id = ${versionId}`;
		if (!target) return { ok: false as const, error: 'Only a draft can be published.' };
		await lockDoc(sql, String(target.document_id));
		const [draft] = await sql`select body_markdown from document_versions where id = ${versionId} and status = 'draft'`;
		if (!draft) return { ok: false as const, error: 'Only a draft can be published.' };
		if (!String(draft.body_markdown ?? '').trim()) return { ok: false as const, error: 'Write something before publishing.' };
		const archived = await sql`update document_versions set status = 'archived', updated_at = now() where document_id = ${String(target.document_id)} and status = 'published' returning id`;
		await sql`update document_versions set status = 'published', published_at = now(), published_by = ${by}, updated_at = now() where id = ${versionId}`;
		await sql`update documents set updated_at = now() where id = ${String(target.document_id)}`;
		return { ok: true as const, archivedId: archived[0] ? String(archived[0].id) : '' };
	});
}

/** The most a draft's body can hold. */
export const DOC_BODY_MAX = 300_000;

/**
 * Save a draft's whole body (the editor's page as Markdown). Drafts only. Text that renders the same
 * as what's stored keeps the stored Markdown (the editor spells Markdown its own way), so opening and
 * saving a document never changes it; only its headings' written numbers are put right.
 * `base`: the revisions (docRevision) the writer last knew the draft at. When the draft has moved on
 * since (another tab or admin saved), the save is refused with `conflict` rather than overwriting it.
 * A save of what's already stored always goes through. Answers with the draft's revision.
 */
/** A comment's passage as the editor last saw it: its quote and which occurrence of it, in the body being saved. */
export type DocAnchor = { id: string; quote: string; occurrence: number };
/**
 * `anchors`: the editor's comment passages as of this body. Editing a passage (or adding text that repeats
 * it earlier) moves the comment along in the editor; saving them with the body keeps the comment found after
 * a reload, resolved ones included. Each is checked against the saved text: one that doesn't match is left as is.
 */
export async function saveDocDraft(input: { versionId: string; body: string; by: string; base?: string[]; anchors?: DocAnchor[] }): Promise<Result<{ revision: string }, { conflict?: true }>> {
	await docsReady();
	if (!UUID.test(input.versionId)) return { ok: false, error: 'Only a draft can be edited.' };
	let body = String(input.body ?? '').replace(/\r\n?/g, '\n');
	if (body.length > DOC_BODY_MAX) return { ok: false, error: 'That’s too long to save. Split it into two documents.' };
	return db().begin(async (tx) => {
		const sql = tx as unknown as Sql;
		const [draft] = await sql`select body_markdown from document_versions where id = ${input.versionId} and status = 'draft' for update`;
		if (!draft) return { ok: false as const, error: 'Only a draft can be edited. It may have just been published.' };
		const stored = String(draft.body_markdown ?? '');
		const revision = docRevision(body);
		if (input.base && !input.base.includes(docRevision(stored)) && revision !== docRevision(stored)) {
			return { ok: false as const, conflict: true as const, error: 'Changed elsewhere' };
		}
		const kept = renumberMarkdown(stored);
		if (body !== kept && renderMarkdown(body) === renderMarkdown(kept)) body = kept;
		if (body !== stored) {
			await sql`update document_versions set body_markdown = ${body}, updated_at = now() where id = ${input.versionId}`;
		}
		const anchors = (input.anchors ?? []).filter((anchor) => UUID.test(String(anchor?.id ?? ''))).slice(0, 1000);
		if (anchors.length) {
			const text = docPlainText(body);
			for (const anchor of anchors) {
				const quote = clip(String(anchor.quote ?? ''), 1000).replace(/\s+/g, ' ');
				const occurrence = Math.trunc(Number(anchor.occurrence));
				if (!quote || !(occurrence >= 0) || occurrence >= quoteIndexes(text, quote).length) continue;
				await sql`update document_comments set quote = ${quote}, quote_occurrence = ${occurrence}
					where id = ${anchor.id} and version_id = ${input.versionId} and parent_id is null and (quote is distinct from ${quote} or quote_occurrence is distinct from ${occurrence})`;
			}
		}
		return { ok: true as const, revision };
	});
}

// ---- Comments ----

/** Threads with their replies, for one version, in document order; threads whose passage isn't found come first. */
export async function docThreads(versionId: string, status: 'open' | 'resolved' | 'all' = 'all'): Promise<DocThread[]> {
	await docsReady();
	if (!UUID.test(versionId)) return [];
	const [target] = await db()`select body_markdown from document_versions where id = ${versionId}`;
	if (!target) return [];
	const rows = await db()`select * from document_comments where version_id = ${versionId} order by created_at`;
	const body = String(target.body_markdown ?? '');
	const text = docPlainText(body);
	const threads = new Map<string, DocThread & { at: number }>();
	for (const row of rows) {
		if (row.parent_id) continue;
		const item = comment(row);
		const at = item.quote ? findQuote(text, item.quote, item.quoteOccurrence) : -1;
		threads.set(item.id, { ...item, replies: [], anchored: at >= 0, at });
	}
	for (const row of rows) if (row.parent_id) threads.get(String(row.parent_id))?.replies.push(comment(row));
	await fillAnchorHeadings(body, [...threads.values()], rows);
	return [...threads.values()]
		.filter((thread) => status === 'all' || thread.status === status)
		.sort((a, b) => a.at - b.at || a.createdAt.localeCompare(b.createdAt))
		.map(({ at, ...thread }) => thread);
}

/**
 * Threads made before anchor_heading existed (or whose heading couldn't be told) get one, once: the
 * heading above their passage in the body, else the title of the section the comment was first made on
 * (section_id, from before documents were one body). Only empty ones are worked out and written, so
 * after the first read this costs nothing. `threads` are changed in place.
 */
async function fillAnchorHeadings(body: string, threads: (DocThread & { at: number })[], rows: Record<string, unknown>[]): Promise<void> {
	const missing = threads.filter((thread) => !thread.anchorHeading);
	if (!missing.length) return;
	const sql = db();
	const locator = missing.some((thread) => thread.at >= 0) ? headingLocator(body) : null;
	const sectionOf = new Map(rows.filter((row) => !row.parent_id && row.section_id).map((row) => [String(row.id), String(row.section_id)]));
	const sectionIds = [...new Set(missing.map((thread) => sectionOf.get(thread.id)).filter((id): id is string => Boolean(id)))];
	const titles = new Map(sectionIds.length
		? (await sql`select id, title from document_sections where id in ${sql(sectionIds)}`).map((row) => [String(row.id), String(row.title ?? '').trim()])
		: []);
	for (const thread of missing) {
		const heading = (thread.at >= 0 && locator ? locator.at(thread.at) : '') || titles.get(sectionOf.get(thread.id) ?? '') || '';
		if (!heading) continue;
		thread.anchorHeading = heading.slice(0, 200);
		await sql`update document_comments set anchor_heading = ${thread.anchorHeading} where id = ${thread.id} and anchor_heading = ''`;
	}
}

/**
 * Comments live on drafts only. Published and archived versions are read-only: nothing
 * creates, replies to, resolves or reopens a comment on them. `null` when the version is a draft.
 */
export function commentLock(status: string | null | undefined): string | null {
	if (status === 'draft') return null;
	if (status === 'published') return 'Published versions are read-only. Comment on the open draft, or start a new draft.';
	if (status === 'archived') return 'Archived versions are read-only. Comment on the open draft, or start a new draft.';
	return 'That version is gone.';
}

/**
 * Start a thread on a version (anchored to a quoted passage and which occurrence of it in the
 * whole text), or reply to one. Replying to a resolved thread reopens it. Drafts only (`commentLock`).
 */
export async function addDocComment(input: { versionId: string; parentId?: string; body: string; quote?: string; occurrence?: number | null; author: DocAuthor }): Promise<Result<{ id: string; threadId: string }>> {
	await docsReady();
	const body = clip(input.body, 5000);
	if (!body) return { ok: false, error: 'Write a comment first.', fields: { body: 'Required' } };
	if (!UUID.test(input.versionId)) return { ok: false, error: 'That version is gone.' };
	const sql = db();
	const [target] = await sql`select id, body_markdown, status from document_versions where id = ${input.versionId}`;
	if (!target) return { ok: false, error: 'That version is gone.' };
	const locked = commentLock(String(target.status));
	if (locked) return { ok: false, error: locked };
	let parentId: string | null = null;
	if (input.parentId) {
		const [parent] = UUID.test(input.parentId) ? await sql`select id from document_comments where id = ${input.parentId} and version_id = ${input.versionId} and parent_id is null` : [];
		if (!parent) return { ok: false, error: 'That thread is gone.' };
		parentId = String(parent.id);
	}
	const quote = parentId ? '' : clip(input.quote, 1000).replace(/\s+/g, ' ');
	let occurrence: number | null = null;
	let heading = '';
	if (quote) {
		const locator = headingLocator(String(target.body_markdown ?? ''));
		const found = quoteIndexes(locator.text, quote);
		if (!found.length) return { ok: false, error: 'That passage has changed. Select it again.' };
		const asked = input.occurrence == null ? NaN : Math.trunc(Number(input.occurrence));
		occurrence = asked >= 0 && asked < found.length ? asked : found.length === 1 ? 0 : null;
		heading = locator.at(found[occurrence ?? 0]).slice(0, 200);
	}
	const id = randomUUID();
	await sql`insert into document_comments (id, version_id, parent_id, author_name, author_email, body, quote, quote_occurrence, anchor_heading)
		values (${id}, ${input.versionId}, ${parentId}, ${clip(input.author.name, 120)}, ${clip(input.author.email, 200).toLowerCase()}, ${body}, ${quote}, ${occurrence}, ${heading})`;
	if (parentId) await sql`update document_comments set status = 'open', resolved_by = '', resolved_at = null where id = ${parentId} and status = 'resolved'`;
	return { ok: true, id, threadId: parentId ?? id };
}

/** Resolve or reopen a thread. Drafts only (`commentLock`). */
export async function setDocThreadStatus(id: string, status: 'open' | 'resolved', by: string): Promise<Result> {
	await docsReady();
	if (!UUID.test(id)) return { ok: false, error: 'That thread can’t be changed.' };
	const [found] = await db()`select e.status from document_comments c join document_versions e on e.id = c.version_id where c.id = ${id} and c.parent_id is null`;
	if (!found) return { ok: false, error: 'That thread can’t be changed.' };
	const locked = commentLock(String(found.status));
	if (locked) return { ok: false, error: locked };
	const resolved = status === 'resolved';
	const rows = await db()`update document_comments c set status = ${status}, resolved_by = ${resolved ? by : ''}, resolved_at = ${resolved ? new Date() : null}
		from document_versions e
		where c.id = ${id} and c.parent_id is null and e.id = c.version_id and e.status = 'draft' returning c.id`;
	return rows.length ? { ok: true } : { ok: false, error: 'That thread can’t be changed.' };
}

/** The comment, its version's status and its thread, for edit and delete. Null when it isn't on that version. */
async function commentFor(id: string, versionId: string) {
	if (!UUID.test(id) || !UUID.test(versionId)) return null;
	const [row] = await db()`select c.id, c.parent_id, c.author_email, c.body, e.status from document_comments c join document_versions e on e.id = c.version_id
		where c.id = ${id} and c.version_id = ${versionId}`;
	return row ? { id: String(row.id), parentId: row.parent_id ? String(row.parent_id) : '', authorEmail: String(row.author_email ?? ''), body: String(row.body ?? ''), status: String(row.status) } : null;
}
const sameEmail = (a: string, b: string) => Boolean(a.trim()) && a.trim().toLowerCase() === b.trim().toLowerCase();

/** May this person edit the comment? Its author only. */
export const canEditDocComment = (item: Pick<DocComment, 'authorEmail'>, by: string) => sameEmail(item.authorEmail, by);
/** May this person delete the comment? Its author, or an admin. */
export const canDeleteDocComment = (item: Pick<DocComment, 'authorEmail'>, by: string, admin: boolean) => admin || sameEmail(item.authorEmail, by);

/**
 * Change a comment's (or reply's) text: its author only, on a draft only (`commentLock`), checked
 * like a new comment (not empty, at most 5000 characters). Marks it edited; the same text changes nothing.
 */
export async function editDocComment(input: { id: string; versionId: string; body: string; by: string }): Promise<Result<{ threadId: string }>> {
	await docsReady();
	const body = clip(input.body, 5000);
	if (!body) return { ok: false, error: 'Write a comment first.', fields: { body: 'Required' } };
	const found = await commentFor(input.id, input.versionId);
	if (!found) return { ok: false, error: 'That comment is gone.' };
	const locked = commentLock(found.status);
	if (locked) return { ok: false, error: locked };
	if (!canEditDocComment(found, input.by)) return { ok: false, error: 'Only the person who wrote a comment can edit it.' };
	const threadId = found.parentId || found.id;
	if (body === found.body) return { ok: true, threadId };
	const rows = await db()`update document_comments c set body = ${body}, edited_at = now() from document_versions e
		where c.id = ${found.id} and lower(c.author_email) = ${input.by.trim().toLowerCase()} and e.id = c.version_id and e.status = 'draft' returning c.id`;
	return rows.length ? { ok: true, threadId } : { ok: false, error: 'That comment can’t be changed.' };
}

/**
 * Delete a comment: its author, or an admin; on a draft only (`commentLock`). A thread goes with its
 * replies (on delete cascade); a reply goes alone. `threadId`: the thread a deleted reply was in ('' for a thread).
 */
export async function deleteDocComment(input: { id: string; versionId: string; by: string; admin: boolean }): Promise<Result<{ threadId: string }>> {
	await docsReady();
	const found = await commentFor(input.id, input.versionId);
	if (!found) return { ok: false, error: 'That comment is gone.' };
	const locked = commentLock(found.status);
	if (locked) return { ok: false, error: locked };
	if (!canDeleteDocComment(found, input.by, input.admin)) return { ok: false, error: 'Only the person who wrote a comment, or an admin, can delete it.' };
	const rows = await db()`delete from document_comments c using document_versions e
		where c.id = ${found.id} and e.id = c.version_id and e.status = 'draft' returning c.id`;
	return rows.length ? { ok: true, threadId: found.parentId } : { ok: false, error: 'That comment can’t be deleted.' };
}

/**
 * For import scripts (e.g. Google Doc comments): add a thread or reply keyed by an
 * external id, so running an import twice doesn't duplicate anything. It goes on the given
 * version, or the document's draft. Drafts only, like every comment.
 */
export async function importDocComment(input: {
	documentSlug?: string; versionId?: string; externalId: string; source?: string; parentExternalId?: string;
	authorName: string; authorEmail?: string; body: string; quote?: string; occurrence?: number | null; createdAt?: string; resolved?: boolean; resolvedBy?: string;
}): Promise<Result<{ id: string; created: boolean }>> {
	await docsReady();
	const sql = db();
	const source = input.source || 'import';
	const [target] = input.versionId
		? (UUID.test(input.versionId) ? await sql`select id, status from document_versions where id = ${input.versionId}` : [])
		: await sql`select e.id, e.status from document_versions e join documents d on d.id = e.document_id where d.slug = ${input.documentSlug ?? ''} and e.status = 'draft'`;
	if (!target) return { ok: false, error: input.versionId ? 'That version is gone.' : 'That document has no draft. Start a draft to import comments.' };
	const locked = commentLock(String(target.status));
	if (locked) return { ok: false, error: locked };
	const [existing] = await sql`select id from document_comments where source = ${source} and external_id = ${input.externalId}`;
	if (existing) return { ok: true, id: String(existing.id), created: false };
	let parentId: string | null = null;
	if (input.parentExternalId) {
		const [parent] = await sql`select id from document_comments where source = ${source} and external_id = ${input.parentExternalId}`;
		if (!parent) return { ok: false, error: 'Import the thread before its replies.' };
		parentId = String(parent.id);
	}
	const id = randomUUID();
	const resolved = !parentId && Boolean(input.resolved);
	const at = input.createdAt ?? new Date().toISOString();
	await sql`insert into document_comments (id, version_id, parent_id, author_name, author_email, body, quote, quote_occurrence, status, resolved_by, resolved_at, source, external_id, created_at)
		values (${id}, ${String(target.id)}, ${parentId}, ${clip(input.authorName, 120)}, ${clip(input.authorEmail, 200).toLowerCase()}, ${String(input.body ?? '').trim()},
			${parentId ? '' : clip(input.quote, 1000).replace(/\s+/g, ' ')}, ${parentId || input.occurrence == null ? null : input.occurrence},
			${resolved ? 'resolved' : 'open'}, ${resolved ? clip(input.resolvedBy, 200) : ''}, ${resolved ? at : null}, ${source}, ${input.externalId}, ${at})`;
	return { ok: true, id, created: true };
}
