import { db, dbReady } from './db.ts';
import { UPLOAD_MAX_BYTES, deleteFlyerBytes, readFlyerBytes, saveFlyerBytes } from './flyers.ts';
import type { Result } from './result.ts';

/**
 * One optional flyer per announcement: a PDF, PNG or JPG in the same Blobs store as the
 * banner and event flyers. Postgres holds the key, the sniffed type and the alt text.
 * A PDF may carry a page-1 thumbnail (PNG or JPEG) drawn in the staff browser at upload.
 * Uploads go through a Netlify function (6 MB request, Base64), so the cap is 4 MB.
 */
export const ANNOUNCEMENT_FLYER_MAX = UPLOAD_MAX_BYTES;
export const ANNOUNCEMENT_THUMB_MAX = 1024 * 1024;
export const FLYER_TYPE_ERROR = 'Flyer must be a PDF, PNG or JPG under 4 MB.';

export type FlyerType = 'application/pdf' | 'image/png' | 'image/jpeg';
export type FlyerUpload = { bytes: Uint8Array; name: string; thumb?: Uint8Array | null };
export type AnnouncementFlyer = { name: string; type: FlyerType; size: number; alt: string; thumb: boolean };
export type StoredFlyer = { key: string; name: string; type: FlyerType; size: number; thumbKey: string | null };

const EXT: Record<FlyerType, string> = { 'application/pdf': '.pdf', 'image/png': '.png', 'image/jpeg': '.jpg' };

/** The file's real type from its first bytes; the name and the browser's type are never trusted. */
export function sniffAnnouncementFlyer(bytes: Uint8Array): FlyerType | null {
	const starts = (...sig: number[]) => bytes.length > sig.length && sig.every((byte, index) => bytes[index] === byte);
	if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
	if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
	if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return 'application/pdf';
	return null;
}

/** A safe display/download name: no path, no odd characters, and the extension of the real type. */
export function flyerFileName(name: string, type: FlyerType): string {
	const base = (name.split(/[\\/]/).pop() ?? '').replace(/\.[^.]*$/, '').replace(/[^\w.\- ]+/g, '').replace(/\s+/g, ' ').replace(/^[.\s]+/, '').trim().slice(0, 170);
	return `${base || 'flyer'}${EXT[type]}`;
}

export function flyerFromRow(row: Record<string, unknown>): AnnouncementFlyer | null {
	if (!row.flyer_key) return null;
	return { name: String(row.flyer_name || 'flyer'), type: String(row.flyer_type) as FlyerType, size: Number(row.flyer_size || 0), alt: String(row.flyer_alt ?? ''), thumb: Boolean(row.flyer_thumb_key) };
}

/** Check and store an upload. A bad thumbnail is dropped (families get a link row), never an error. */
export async function storeFlyerUpload(upload: FlyerUpload): Promise<Result<StoredFlyer>> {
	const type = sniffAnnouncementFlyer(upload.bytes);
	if (!type || upload.bytes.byteLength > ANNOUNCEMENT_FLYER_MAX) return { ok: false, error: FLYER_TYPE_ERROR };
	const name = flyerFileName(upload.name, type);
	let thumbKey: string | null = null;
	const saved = await saveFlyerBytes(upload.bytes, { name, contentType: type });
	const thumb = upload.thumb;
	if (type === 'application/pdf' && thumb?.byteLength) {
		const thumbType = sniffAnnouncementFlyer(thumb);
		if (thumbType?.startsWith('image/') && thumb.byteLength <= ANNOUNCEMENT_THUMB_MAX) {
			try { thumbKey = (await saveFlyerBytes(thumb, { name: `${name}.thumb`, contentType: thumbType })).key; }
			catch (error) { console.error(JSON.stringify({ event: 'flyer_thumb_store_failed', message: String((error as Error)?.message ?? error).slice(0, 300) })); }
		}
	}
	return { ok: true, key: saved.key, name, type, size: upload.bytes.byteLength, thumbKey };
}

/** Delete blobs after the database no longer points at them. Failures are logged, not thrown. */
export async function dropFlyerBlobs(keys: (string | null | undefined)[]): Promise<void> {
	for (const key of keys) {
		if (!key) continue;
		try { await deleteFlyerBytes(key); }
		catch (error) { console.error(JSON.stringify({ event: 'flyer_delete_failed', key, message: String((error as Error)?.message ?? error).slice(0, 300) })); }
	}
}

/**
 * The flyer (or its thumbnail) for one announcement. Families: only what the family
 * Announcements page lists (the same rule as listAnnouncements: sent, in the portal, not
 * prospective). Staff preview: any announcement, drafts included.
 */
export async function announcementFlyerFile(id: string, options: { thumb?: boolean; staff?: boolean; ifNoneMatch?: string | null } = {}): Promise<{ data: Uint8Array; type: string; name: string; etag: string } | { notModified: true; etag: string } | null> {
	await dbReady();
	const rows = options.staff
		? await db()`select flyer_key, flyer_name, flyer_type, flyer_thumb_key from announcements where id::text = ${id} and flyer_key is not null`
		: await db()`select flyer_key, flyer_name, flyer_type, flyer_thumb_key from announcements
			where id::text = ${id} and flyer_key is not null and status = 'sent' and in_portal and audience not in ('prospective')`;
	const row = rows[0];
	if (!row) return null;
	const key = options.thumb ? row.flyer_thumb_key : row.flyer_key;
	if (!key) return null;
	// A stored file never changes (a new upload gets a new key), so its key is its tag.
	const etag = `"${String(key).slice(String(key).indexOf('/') + 1)}"`;
	if (options.ifNoneMatch && options.ifNoneMatch.split(',').map((tag) => tag.trim().replace(/^W\//, '')).includes(etag)) return { notModified: true, etag };
	const file = await readFlyerBytes(String(key));
	if (!file) return null;
	// The type stored at upload was sniffed; check the bytes again before serving them.
	const type = sniffAnnouncementFlyer(file.data);
	if (!type || (options.thumb ? !type.startsWith('image/') : type !== row.flyer_type)) return null;
	return { etag, data: file.data, type, name: options.thumb ? `${String(row.flyer_name).replace(/\.[^.]*$/, '')}-preview${EXT[type]}` : String(row.flyer_name) };
}

/**
 * The HTTP answer for a flyer route. No signed-in person, or nothing they may see: 404.
 * Inline, with the sniffed type and a sanitized name; private and never sniffed by the browser.
 */
export async function announcementFlyerResponse(id: string, viewer: { signedIn: boolean; staff?: boolean; thumb?: boolean; ifNoneMatch?: string | null }): Promise<Response> {
	// Never in a shared cache: who may see a flyer can change (the middleware does this for pages).
	const shared = { 'cache-control': 'private, no-cache', 'cdn-cache-control': 'no-store', 'netlify-cdn-cache-control': 'no-store' };
	const missing = () => new Response('Not found', { status: 404, headers: shared });
	if (!viewer.signedIn || !id) return missing();
	const file = await announcementFlyerFile(id, viewer);
	if (!file) return missing();
	// Checked again on every view (access can change), but an unchanged file isn't sent twice.
	if ('notModified' in file) return new Response(null, { status: 304, headers: { ...shared, etag: file.etag } });
	const name = file.name.replace(/[^\w.\- ]+/g, '') || 'flyer';
	return new Response(file.data as BodyInit, { headers: {
		'content-type': file.type,
		'content-length': String(file.data.byteLength),
		'content-disposition': `inline; filename="${name}"`,
		...shared,
		etag: file.etag,
		'x-content-type-options': 'nosniff',
	} });
}
