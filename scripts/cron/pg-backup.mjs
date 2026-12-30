// Railway cron, 0 8 * * * (UTC). pg_dump to the storage bucket, with a SHA-256 beside it.
// pg_dump must be at least as new as the server: railway/pg-backup.Dockerfile installs it.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3';
import { databaseSsl } from '../../packages/school/src/db.ts';
import { createS3Client, getS3Config } from '../../packages/school/src/flyers.ts';
import { runCron } from './lib.mjs';

const PREFIX = 'backups/pg/';
// Only this script's own files are ever pruned.
const BACKUP_KEY = /^backups\/pg\/tca-\d{8}-\d{6}\.dump(\.sha256)?$/;

export function backupKey(now = new Date()) {
	const [date, time] = now.toISOString().slice(0, 19).replace(/[-:]/g, '').split('T');
	return `${PREFIX}tca-${date}-${time}.dump`;
}

/** Days to keep. Unset is 30; 0 keeps everything. A typo stops the run instead of deleting too much. */
export function retentionDays(value = process.env.BACKUP_RETENTION_DAYS) {
	if (!value?.trim()) return 30;
	if (!/^\d+$/.test(value.trim())) throw new Error('BACKUP_RETENTION_DAYS must be a whole number of days.');
	return Number(value);
}

/** libpq settings for the URL. In the environment, not in arguments: those show in the process list. */
export function pgEnv(databaseUrl) {
	const url = new URL(databaseUrl);
	const mode = url.searchParams.get('sslmode');
	return {
		PGHOST: url.hostname.replace(/^\[|\]$/g, ''),
		PGPORT: url.port || '5432',
		PGUSER: decodeURIComponent(url.username),
		PGPASSWORD: decodeURIComponent(url.password),
		PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
		PGSSLMODE: databaseSsl(databaseUrl) ? (mode?.startsWith('verify-') ? mode : 'require') : 'disable',
	};
}

function pgDump(databaseUrl, file) {
	return new Promise((resolve, reject) => {
		const child = spawn('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${file}`], {
			env: { ...process.env, ...pgEnv(databaseUrl) },
			stdio: ['ignore', 'inherit', 'inherit'],
		});
		child.on('error', (error) => reject(new Error(error.code === 'ENOENT' ? 'pg_dump is not installed.' : `pg_dump could not start: ${error.code}`)));
		child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`pg_dump exited with ${code}`)));
	});
}

async function prune(client, bucket, days, now) {
	const cutoff = now.getTime() - days * 86400000;
	let pruned = 0;
	let ContinuationToken;
	do {
		const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: PREFIX, ContinuationToken }));
		for (const { Key, LastModified } of page.Contents ?? []) {
			if (!BACKUP_KEY.test(Key) || !LastModified || LastModified.getTime() >= cutoff) continue;
			await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }));
			pruned++;
		}
		ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
	} while (ContinuationToken);
	return pruned;
}

export async function run() {
	const databaseUrl = process.env.DATABASE_URL;
	if (!databaseUrl) throw new Error('DATABASE_URL is not set.');
	const config = getS3Config();
	if (!config) throw new Error('The storage bucket is not configured: set BUCKET, ENDPOINT, ACCESS_KEY_ID and SECRET_ACCESS_KEY.');
	const days = retentionDays();
	const now = new Date();
	const key = backupKey(now);
	const directory = await mkdtemp(join(tmpdir(), 'tca-backup-'));
	try {
		const file = join(directory, 'tca.dump');
		await pgDump(databaseUrl, file);
		const bytes = await readFile(file);
		if (!bytes.length) throw new Error('pg_dump wrote an empty file.');
		const sha256 = createHash('sha256').update(bytes).digest('hex');
		const client = await createS3Client(config);
		await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: bytes, ContentType: 'application/octet-stream' }));
		await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: `${key}.sha256`, Body: `${sha256}  ${key.slice(PREFIX.length)}\n`, ContentType: 'text/plain' }));
		// Only after the new backup is stored.
		const pruned = days ? await prune(client, config.bucket, days, now) : 0;
		return { key, bytes: bytes.length, sha256, pruned };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

await runCron(import.meta.url, 'pg-backup', run);
