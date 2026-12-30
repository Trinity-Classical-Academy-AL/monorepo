import { randomUUID } from 'node:crypto';
import { db, dbReady } from './db.ts';
import { cleanFeedbackText, redactFeedbackText, sanitizeFeedbackMetadata, sanitizeFeedbackUrl } from './feedback-sanitize.ts';

export { cleanFeedbackText, redactFeedbackText, sanitizeFeedbackMetadata, sanitizeFeedbackUrl } from './feedback-sanitize.ts';

/** Portal feedback: what someone sent from the feedback button. The pipeline is in docs/feedback-pipeline.md. */
export const FEEDBACK_STATUSES = ['new', 'in_progress', 'shipped', 'needs_review', 'wont_fix'] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export const FEEDBACK_STATUS_LABELS: Record<FeedbackStatus, string> = { new: 'New', in_progress: 'In progress', needs_review: 'Needs review', shipped: 'Shipped', wont_fix: 'Won’t fix' };
export type FeedbackScreenshotStatus = 'captured' | 'failed' | 'skipped';
export const FEEDBACK_MESSAGE_MAX = 5000;
export const FEEDBACK_SCREENSHOT_MAX = 2 * 1024 * 1024;

export const isFeedbackStatus = (value: unknown): value is FeedbackStatus => FEEDBACK_STATUSES.includes(value as FeedbackStatus);
const isUuid = (value: string) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

export type PortalFeedback = {
	id: string; createdAt: string; updatedAt: string; status: FeedbackStatus;
	message: string; voiceTranscript: string | null;
	pageUrl: string; pagePath: string; pageTitle: string;
	screenshotStatus: FeedbackScreenshotStatus; screenshotMime: string; screenshotBytes: number; screenshotError: string;
	familyId: string | null; submitterEmail: string; submitterName: string; submitterRoles: string[];
	metadata: Record<string, unknown>; triageNotes: string;
};

export type NewPortalFeedback = {
	message: string;
	voiceTranscript?: string | null;
	pageUrl: string;
	pageTitle?: string;
	screenshot?: { data: Buffer; mime: string } | null;
	screenshotStatus?: FeedbackScreenshotStatus;
	screenshotError?: string;
	/** Who sent it: always from the signed-in session, never from the request body. */
	familyId?: string | null;
	submitterEmail?: string;
	submitterName?: string;
	submitterRoles?: readonly string[];
	metadata?: unknown;
};

/** What they were using, from the browser's own (unverified) details: "Safari on iOS, touch · 390 × 844". */
export function feedbackDevice(metadata: Record<string, unknown>): string {
	const viewport = metadata.viewport as { width?: unknown; height?: unknown } | null | undefined;
	const size = typeof viewport?.width === 'number' && typeof viewport.height === 'number' ? `${viewport.width} × ${viewport.height}` : '';
	return [typeof metadata.device === 'string' ? metadata.device : '', size].filter(Boolean).join(' · ');
}

/** `migrate: false` reads the database as it is (scripts/feedback-queue.mjs): a checkout must never apply its schema to production. */
export type FeedbackDbOptions = { migrate?: boolean };
async function connect({ migrate = true }: FeedbackDbOptions) {
	if (migrate) await dbReady();
	return db();
}

const SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
	'image/png': (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
	'image/jpeg': (bytes) => bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
	'image/webp': (bytes) => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
};

/** A data: URL as image bytes. The bytes must be the type it claims, and no more than 2 MB. */
export function readFeedbackScreenshot(dataUrl: unknown): { data: Buffer; mime: string } | { error: string } {
	if (typeof dataUrl !== 'string') return { error: 'The screenshot was not an image.' };
	const comma = dataUrl.indexOf(',');
	const mime = /^data:(image\/(?:png|jpeg|webp));base64$/.exec(dataUrl.slice(0, Math.max(0, Math.min(comma, 60))))?.[1];
	if (!mime) return { error: 'The screenshot was not a PNG, JPEG or WebP image.' };
	const encoded = dataUrl.length - comma - 1;
	if (encoded > Math.ceil(FEEDBACK_SCREENSHOT_MAX / 3) * 4) return { error: 'The screenshot was larger than 2 MB.' };
	const data = Buffer.from(dataUrl.slice(comma + 1), 'base64');
	if (data.length > FEEDBACK_SCREENSHOT_MAX) return { error: 'The screenshot was larger than 2 MB.' };
	if (!SIGNATURES[mime](data)) return { error: 'The screenshot data was not a valid image.' };
	return { data, mime };
}

// Everything except screenshot_data: lists and details never carry the image bytes.
const COLUMNS = ['id', 'created_at', 'updated_at', 'status', 'message', 'voice_transcript', 'page_url', 'page_path', 'page_title', 'screenshot_mime', 'screenshot_bytes', 'screenshot_status', 'screenshot_error',
	'family_id', 'submitter_email', 'submitter_name', 'submitter_roles', 'metadata', 'triage_notes'];

function fromRow(row: Record<string, any>): PortalFeedback {
	return {
		id: String(row.id), createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(), status: row.status,
		message: row.message, voiceTranscript: row.voice_transcript ?? null,
		pageUrl: row.page_url, pagePath: row.page_path, pageTitle: row.page_title,
		screenshotStatus: row.screenshot_status, screenshotMime: row.screenshot_mime, screenshotBytes: Number(row.screenshot_bytes), screenshotError: row.screenshot_error,
		familyId: row.family_id ? String(row.family_id) : null, submitterEmail: row.submitter_email, submitterName: row.submitter_name, submitterRoles: row.submitter_roles ?? [],
		metadata: row.metadata ?? {}, triageNotes: row.triage_notes,
	};
}

export async function createPortalFeedback(input: NewPortalFeedback, options: FeedbackDbOptions = {}): Promise<{ id: string; createdAt: string; status: FeedbackStatus; screenshotStatus: FeedbackScreenshotStatus }> {
	const message = cleanFeedbackText(input.message, FEEDBACK_MESSAGE_MAX).trim();
	if (!message) throw new Error('Feedback needs a message.');
	const sql = await connect(options);
	const pageUrl = sanitizeFeedbackUrl(input.pageUrl) || '/';
	const shot = input.screenshot ?? null;
	// 'captured' always means there is a picture to open.
	const screenshotStatus: FeedbackScreenshotStatus = shot ? 'captured' : input.screenshotStatus === 'skipped' ? 'skipped' : 'failed';
	const [row] = await sql`
		insert into portal_feedback (id, message, voice_transcript, page_url, page_path, page_title,
			screenshot_data, screenshot_mime, screenshot_bytes, screenshot_status, screenshot_error,
			family_id, submitter_email, submitter_name, submitter_roles, metadata)
		values (${randomUUID()}, ${message}, ${cleanFeedbackText(input.voiceTranscript, FEEDBACK_MESSAGE_MAX).trim() || null},
			${pageUrl}, ${new URL(pageUrl, 'http://relative.invalid').pathname}, ${redactFeedbackText(input.pageTitle, 300)},
			${shot?.data ?? null}, ${shot?.mime ?? ''}, ${shot?.data.length ?? 0}, ${screenshotStatus}, ${shot ? '' : redactFeedbackText(input.screenshotError, 300)},
			${input.familyId || null}, ${(input.submitterEmail ?? '').toLowerCase()}, ${input.submitterName ?? ''}, ${[...(input.submitterRoles ?? [])]}, ${sql.json(sanitizeFeedbackMetadata(input.metadata) as any)})
		returning id, created_at, status, screenshot_status
	`;
	return { id: String(row.id), createdAt: new Date(row.created_at).toISOString(), status: row.status, screenshotStatus: row.screenshot_status };
}

/** Newest first, without the image bytes. */
export async function listPortalFeedback({ status, limit = 50 }: { status?: FeedbackStatus; limit?: number } = {}, options: FeedbackDbOptions = {}): Promise<PortalFeedback[]> {
	const sql = await connect(options);
	const count = Math.min(200, Math.max(1, Math.trunc(limit) || 50));
	const rows = await sql`select ${sql(COLUMNS)} from portal_feedback ${status ? sql`where status = ${status}` : sql``} order by created_at desc, id limit ${count}`;
	return rows.map(fromRow);
}

/** How many reports have each status. */
export async function countPortalFeedback(options: FeedbackDbOptions = {}): Promise<Record<FeedbackStatus, number>> {
	const sql = await connect(options);
	const rows = await sql`select status, count(*)::int as n from portal_feedback group by status`;
	return Object.fromEntries(FEEDBACK_STATUSES.map((status) => [status, Number(rows.find((row) => row.status === status)?.n ?? 0)])) as Record<FeedbackStatus, number>;
}

export async function getPortalFeedback(id: string, options: FeedbackDbOptions = {}): Promise<PortalFeedback | null> {
	if (!isUuid(id)) return null;
	const sql = await connect(options);
	const [row] = await sql`select ${sql(COLUMNS)} from portal_feedback where id = ${id}`;
	return row ? fromRow(row) : null;
}

export async function getPortalFeedbackScreenshot(id: string, options: FeedbackDbOptions = {}): Promise<{ data: Buffer; mime: string } | null> {
	if (!isUuid(id)) return null;
	const sql = await connect(options);
	const [row] = await sql`select screenshot_data, screenshot_mime from portal_feedback where id = ${id}`;
	return row?.screenshot_data ? { data: Buffer.from(row.screenshot_data), mime: row.screenshot_mime } : null;
}

/** Moves a report along. Leaving triageNotes out keeps the notes it has. */
export async function updatePortalFeedbackStatus(id: string, { status, triageNotes }: { status: FeedbackStatus; triageNotes?: string }, options: FeedbackDbOptions = {}): Promise<PortalFeedback | null> {
	if (!isFeedbackStatus(status)) throw new Error(`Unknown feedback status. Use one of: ${FEEDBACK_STATUSES.join(', ')}.`);
	if (!isUuid(id)) return null;
	const sql = await connect(options);
	const notes = triageNotes === undefined ? null : cleanFeedbackText(triageNotes, 10_000);
	const [row] = await sql`
		update portal_feedback set status = ${status}, triage_notes = coalesce(${notes}::text, triage_notes), updated_at = now()
		where id = ${id} returning ${sql(COLUMNS)}
	`;
	return row ? fromRow(row) : null;
}
