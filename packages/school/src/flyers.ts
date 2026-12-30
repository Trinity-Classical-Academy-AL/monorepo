import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { getStore } from '@netlify/blobs';
import type { S3Client } from '@aws-sdk/client-s3';

/**
 * Flyer and document bytes stay in object storage, not Postgres. The first of these that applies:
 * 1. ADMISSIONS_STORE=file: local files in .data/admissions.
 * 2. An S3-compatible bucket (Railway Storage Bucket), when its variables are set.
 * 3. Netlify Blobs. On the website site, the function's own blob store is used; the portal site must set
 *    FLYER_SITE_ID and FLYER_BLOB_TOKEN to that same website store.
 * 4. Otherwise local files, as in 1.
 * Keys and metadata are the same in all of them, so objects can be copied across unchanged.
 */

/**
 * Largest file an upload form may send. On Netlify, uploads are posted through a function,
 * which takes 6 MB per request after Base64 (about 4.5 MB of file), with the other fields.
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;

const FLYER_KEY = /^(flyer|doc)\/[0-9a-f-]{36}$/i;

function storeName(): string {
	const context = process.env.CONTEXT ?? '';
	if (context === 'production' || context === '') return 'admissions';
	return `admissions-${context}`;
}

function fileRoot(): string {
	return process.env.ADMISSIONS_DATA_DIR || join(process.cwd(), '.data', 'admissions');
}

type Env = Record<string, string | undefined>;
export type S3Config = { bucket: string; endpoint: string; accessKeyId: string; secretAccessKey: string; region: string; forcePathStyle: boolean };

/** The bucket's settings, or null unless all of bucket, endpoint and both keys are set. */
export function getS3Config(env: Env = process.env): S3Config | null {
	const bucket = env.BUCKET || env.S3_BUCKET;
	const endpoint = env.ENDPOINT || env.S3_ENDPOINT;
	const accessKeyId = env.ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID;
	const secretAccessKey = env.SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY;
	if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) return null;
	const local = URL.canParse(endpoint) && ['127.0.0.1', 'localhost'].includes(new URL(endpoint).hostname);
	return {
		bucket, endpoint, accessKeyId, secretAccessKey,
		region: env.REGION || env.AWS_REGION || 'auto',
		forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true' || local,
	};
}

export type StorageBackend = 'file' | 's3' | 'netlify-blobs';
export function storageBackend(env: Env = process.env): StorageBackend {
	if (env.ADMISSIONS_STORE === 'file') return 'file';
	if (getS3Config(env)) return 's3';
	if (env.NETLIFY || env.FLYER_SITE_ID) return 'netlify-blobs';
	return 'file';
}

// Loaded only when a bucket is configured, so Netlify functions don't pay for the SDK at cold start.
const s3Sdk = () => import('@aws-sdk/client-s3');

export async function createS3Client(config: S3Config): Promise<S3Client> {
	const { S3Client } = await s3Sdk();
	return new S3Client({
		endpoint: config.endpoint,
		region: config.region,
		forcePathStyle: config.forcePathStyle,
		credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
		// The SDK's newer default checksums aren't accepted by every S3-compatible store.
		requestChecksumCalculation: 'WHEN_REQUIRED',
		responseChecksumValidation: 'WHEN_REQUIRED',
	});
}

let cached: { id: string; client: Promise<S3Client> } | null = null;
async function s3(): Promise<{ client: S3Client; bucket: string }> {
	const config = getS3Config();
	if (!config) throw new Error('The storage bucket is not configured.');
	const id = JSON.stringify(config);
	if (cached?.id !== id) cached = { id, client: createS3Client(config) };
	return { client: await cached.client, bucket: config.bucket };
}

/** An object's bytes and metadata; null when there is no such object. Other failures throw. */
async function readS3(key: string): Promise<{ data: Uint8Array; contentType?: string; metadata: Record<string, string> } | null> {
	const [{ GetObjectCommand }, { client, bucket }] = await Promise.all([s3Sdk(), s3()]);
	try {
		const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
		if (!result.Body) return null;
		return { data: await result.Body.transformToByteArray(), contentType: result.ContentType, metadata: result.Metadata ?? {} };
	} catch (error) {
		const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
		// A missing bucket is also a 404, but it is a broken setup, not a missing file.
		if (name === 'NoSuchKey' || (name !== 'NoSuchBucket' && $metadata?.httpStatusCode === 404)) return null;
		throw error;
	}
}

function decodeName(value: string | undefined): string {
	try {
		return decodeURIComponent(value ?? '');
	} catch {
		return value ?? '';
	}
}

type FileEntry = { etag?: string; metadata?: Record<string, string>; base64?: string; json?: unknown };

async function readFileEntry(key: string): Promise<FileEntry | null> {
	try {
		return JSON.parse(await readFile(join(fileRoot(), `${key.replaceAll('/', '__')}.json`), 'utf8')) as FileEntry;
	} catch {
		return null;
	}
}

async function writeFileEntry(key: string, entry: FileEntry) {
	const path = join(fileRoot(), `${key.replaceAll('/', '__')}.json`);
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	await writeFile(temporary, JSON.stringify(entry));
	await rename(temporary, path);
}

function blobStore() {
	const siteID = process.env.FLYER_SITE_ID;
	const token = process.env.FLYER_BLOB_TOKEN;
	if (siteID && token) return getStore({ name: storeName(), siteID, token, consistency: 'strong' });
	return getStore({ name: storeName(), consistency: 'strong' });
}

export async function saveFlyerBytes(bytes: Uint8Array, metadata: { name: string; contentType: string }, prefix: 'flyer' | 'doc' = 'flyer'): Promise<{ key: string; name: string; contentType: string; size: number }> {
	const key = `${prefix}/${randomUUID()}`;
	const backend = storageBackend();
	if (backend === 'file') {
		await writeFileEntry(key, {
			etag: createHash('sha256').update(Buffer.from(bytes)).digest('hex').slice(0, 16),
			base64: Buffer.from(bytes).toString('base64'),
			metadata: { name: metadata.name, contentType: metadata.contentType },
		});
	} else if (backend === 's3') {
		const [{ PutObjectCommand }, { client, bucket }] = await Promise.all([s3Sdk(), s3()]);
		await client.send(new PutObjectCommand({
			Bucket: bucket,
			Key: key,
			Body: bytes,
			ContentType: metadata.contentType,
			// S3 metadata travels as HTTP headers: lower-case names, ASCII values.
			Metadata: { name: encodeURIComponent(metadata.name), contenttype: metadata.contentType },
		}));
	} else {
		const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
		await blobStore().set(key, arrayBuffer, { metadata: { name: metadata.name, contentType: metadata.contentType } });
	}
	return { key, name: metadata.name, contentType: metadata.contentType, size: bytes.byteLength };
}

export async function readFlyerBytes(key: string): Promise<{ data: Uint8Array; contentType: string; name: string } | null> {
	if (!FLYER_KEY.test(key)) return null;
	const backend = storageBackend();
	if (backend === 'file') {
		const entry = await readFileEntry(key);
		if (!entry?.base64) return null;
		return {
			data: Buffer.from(entry.base64, 'base64'),
			contentType: entry.metadata?.contentType || 'application/octet-stream',
			name: entry.metadata?.name || 'flyer',
		};
	}
	if (backend === 's3') {
		const object = await readS3(key);
		if (!object) return null;
		return {
			data: object.data,
			contentType: object.metadata.contenttype || object.contentType || 'application/octet-stream',
			name: decodeName(object.metadata.name) || 'flyer',
		};
	}
	const result = await blobStore().getWithMetadata(key, { type: 'arrayBuffer', consistency: 'strong' });
	if (!result?.data) return null;
	const metadata = result.metadata ?? {};
	return {
		data: new Uint8Array(result.data),
		contentType: typeof metadata.contentType === 'string' ? metadata.contentType : 'application/octet-stream',
		name: typeof metadata.name === 'string' ? metadata.name : 'flyer',
	};
}

/** Remove stored bytes (best effort for callers: they log and move on). Unknown keys are ignored. */
export async function deleteFlyerBytes(key: string): Promise<void> {
	if (!FLYER_KEY.test(key)) return;
	const backend = storageBackend();
	if (backend === 'file') {
		await rm(join(fileRoot(), `${key.replaceAll('/', '__')}.json`), { force: true });
		return;
	}
	if (backend === 's3') {
		const [{ DeleteObjectCommand }, { client, bucket }] = await Promise.all([s3Sdk(), s3()]);
		await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
		return;
	}
	await blobStore().delete(key);
}

export async function readLegacyJson<T>(key: string): Promise<T | null> {
	const backend = storageBackend();
	if (backend === 'file') {
		const entry = await readFileEntry(key);
		return (entry?.json as T | undefined) ?? null;
	}
	try {
		if (backend === 's3') {
			const object = await readS3(key);
			return object ? (JSON.parse(Buffer.from(object.data).toString('utf8')) as T) : null;
		}
		const result = await blobStore().get(key, { type: 'json', consistency: 'strong' });
		return (result as T | null) ?? null;
	} catch {
		return null;
	}
}
