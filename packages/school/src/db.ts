import postgres from 'postgres';
import { createHash } from 'node:crypto';
import { instrumentSql } from './db-timing.ts';
import { SCHEMA_SQL, MIGRATION_SQL } from './schema.ts';
import { incomingWritesAllowed } from './incoming/model.ts';

let client: ReturnType<typeof postgres> | null = null;
let ready: Promise<void> | null = null;

export function databaseUrl(): string {
	const url = process.env.DATABASE_URL ?? '';
	if (!url) {
		throw new Error('DATABASE_URL is not set. Point the website and the portal at the same Postgres database.');
	}
	// Neon’s dashboard string includes channel_binding=require. node-postgres and postgres.js
	// do not implement that libpq option, and it can fail the handshake. Drop it and keep sslmode.
	return url
		.replace(/([?&])channel_binding=[^&]*&?/g, '$1')
		.replace(/[?&]$/, '');
}

/**
 * TLS for a connection string. An explicit sslmode wins. Otherwise loopback and Railway's private
 * network (already encrypted, no certificate) connect without TLS, and every other host requires it.
 */
export function databaseSsl(url: string): false | 'require' {
	const mode = /[?&]sslmode=([^&]*)/i.exec(url)?.[1].toLowerCase() ?? '';
	if (mode === 'disable') return false;
	if (['require', 'verify-ca', 'verify-full'].includes(mode)) return 'require';
	// Not new URL(): a password with an unescaped character must not change the answer.
	const host = /^[a-z]+:\/\/(?:[^/?]*@)?(\[[^\]]*\]|[^:/?]*)/i.exec(url)?.[1].toLowerCase() ?? '';
	return ['127.0.0.1', 'localhost', '[::1]'].includes(host) || host.endsWith('.railway.internal') ? false : 'require';
}

/** Connections per process. One suits a function; a long-running server can set DB_POOL_MAX higher. */
export function databasePoolMax(value = process.env.DB_POOL_MAX): number {
	return /^[1-9]\d*$/.test(value?.trim() ?? '') ? Number(value) : 1;
}

export function db() {
	if (!client) {
		const url = databaseUrl();
		client = instrumentSql(postgres(url, {
			ssl: databaseSsl(url),
			onnotice: () => undefined,
			max: databasePoolMax(),
			idle_timeout: 20,
			connect_timeout: 10,
			types: {
				date: {
					to: 1082,
					from: [1082],
					serialize: (value: string) => value,
					parse: (value: string) => value,
				},
			},
		}));
	}
	return client;
}

// Include every schema statement, compatibility migration and backfill in the marker.
export const SCHEMA_VERSION = createHash('sha256').update(SCHEMA_SQL).update(MIGRATION_SQL).digest('hex');
const SCHEMA_KEY = 'schema_version';

async function schemaCurrent(sql: Sql): Promise<boolean> {
	try {
		const rows = await sql`select key, value from settings where key in (${SCHEMA_KEY}, 'incoming_backfill_v1')`;
		if (rows.find(row => row.key === SCHEMA_KEY)?.value !== SCHEMA_VERSION) return false;
		// A preview may apply DDL, but must leave the data backfill for production.
		if (incomingWritesAllowed()) {
			if (!rows.some(row => row.key === 'incoming_backfill_v1')) return false;
		}
		return true;
	} catch (error) {
		// An empty database has no settings table. Other failures must still surface.
		if ((error as { code?: string }).code === '42P01') return false;
		throw error;
	}
}

async function applySchema(): Promise<void> {
	if (await schemaCurrent(db())) return;
	await db().begin(async (tx) => {
		// Serialize cold functions, including first creation of the settings table.
		await tx`select pg_advisory_xact_lock(1952670067, 1)`;
		await tx.unsafe(SCHEMA_SQL.slice(0, SCHEMA_SQL.indexOf(';') + 1));
		if (await schemaCurrent(tx as unknown as Sql)) return;
		// Simple protocol preserves statement order in one round trip. The transaction
		// keeps the marker and all existing migrations atomic if any statement fails.
		await tx`select set_config('tca.incoming_writes', ${incomingWritesAllowed() ? 'on' : 'off'}, true)`;
		await tx.unsafe(SCHEMA_SQL + MIGRATION_SQL).simple();
		await tx`
			insert into settings (key, value) values (${SCHEMA_KEY}, ${tx.json(SCHEMA_VERSION)})
			on conflict (key) do update set value = excluded.value
		`;
	});
}

export function dbReady(): Promise<void> {
	if (!ready) {
		ready = applySchema().catch((error: unknown) => {
			ready = null;
			throw error;
		});
	}
	return ready;
}

/** Close the connection so a one-shot script can exit. The next db() call opens a new one. */
export async function closeDb(): Promise<void> {
	const open = client;
	client = null;
	ready = null;
	// Five seconds for queries still running (a timed-out sync), then the sockets close anyway.
	await open?.end({ timeout: 5 });
}

export type Sql = ReturnType<typeof postgres>;
