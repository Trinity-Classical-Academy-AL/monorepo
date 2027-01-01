import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { closeDb } from '../packages/school/src/db.ts';
import { classReachSyncToken } from '../packages/school/src/classreach.ts';

// NETLIFY_SCHEDULED_OFF (docs/railway-migration.md). The real functions run against a local port that
// counts connections and refuses them, and a stand-in fetch, so no database or outside service is used.

const functionsDir = new URL('../portal/netlify/functions/', import.meta.url);
const SECRET = 'test-family-secret';
// Each test takes under a second. Without a limit, a job that never returns would hang CI.
const LIMIT = { timeout: 30_000 };
// What Postgres sends when it refuses a connection. Just closing the socket is not enough: Linux reports
// that as a clean close, and postgres.js then reconnects forever without failing the query.
const REFUSED = (() => {
	const fields = Buffer.from('SFATAL\0VFATAL\0C57P03\0Mthe test server refuses connections\0\0');
	const head = Buffer.alloc(5);
	head.write('E');
	head.writeUInt32BE(fields.length + 4, 1);
	return Buffer.concat([head, fields]);
})();
// A winter Friday, at a minute each job is due. 13:00 UTC is 7:00 AM Central; 12:30 UTC is 6:30 AM.
const DUE = {
	'board-daily-summary': '2027-01-15T13:00:00Z',
	'classreach-sync': '2027-01-15T13:17:00Z',
	'classreach-sync-background': '2027-01-15T13:17:00Z',
	'formaloo-catchup': '2027-01-15T12:30:00Z',
	'incoming-digest': '2027-01-15T13:00:00Z',
};

async function setup(t) {
	const seen = { connections: 0, fetches: 0 };
	const sockets = new Set();
	const server = createServer((socket) => {
		seen.connections++;
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
		socket.on('error', () => undefined);
		socket.once('data', () => socket.end(REFUSED)); // The startup message, then the refusal.
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const env = {
		DATABASE_URL: `postgres://test:test@127.0.0.1:${server.address().port}/none`,
		INCOMING_PRODUCTION: 'yes', INCOMING_DIGEST: undefined, BOARD_EMAILS: undefined, RESEND_API_KEY: undefined,
		DEV_LOCAL: undefined, CONTEXT: undefined, NETLIFY_SCHEDULED_OFF: undefined,
		FORMALOO_API_KEY: 'test', FORMALOO_API_SECRET: 'test',
		CLASSREACH_USERNAME: 'test', CLASSREACH_PASSWORD: 'test', CLASSREACH_SYNC_ENABLED: 'true',
		FAMILY_SESSION_SECRET: SECRET, URL: 'https://portal.test.example',
	};
	const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	const apply = (values) => {
		for (const [key, value] of Object.entries(values)) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
	};
	apply(env);
	const lines = [];
	for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => { lines.push(args.map(String).join(' ')); });
	t.mock.method(globalThis, 'fetch', async () => { seen.fetches++; return new Response(null, { status: 202 }); });
	t.after(async () => {
		try {
			await closeDb();
		} finally {
			apply(saved);
			server.close();
			for (const socket of sockets) socket.destroy();
		}
	});
	return { seen, lines };
}

async function invoke(t, name) {
	const { default: handler } = await import(new URL(`${name}.ts`, functionsDir));
	t.mock.timers.enable({ apis: ['Date'], now: new Date(DUE[name]) });
	try {
		return await handler(new Request('https://portal.test.example/', { method: 'POST', headers: { 'x-classreach-sync': classReachSyncToken(SECRET) } }));
	} catch (error) {
		return error; // incoming-digest lets a database error reach Netlify.
	} finally {
		t.mock.timers.reset();
	}
}

test('every function in portal/netlify/functions is covered here', LIMIT, () => {
	assert.deepEqual(readdirSync(functionsDir).map((file) => file.replace(/\.ts$/, '')).sort(), Object.keys(DUE).sort());
});

for (const name of Object.keys(DUE)) {
	test(`${name} does nothing while NETLIFY_SCHEDULED_OFF is on`, LIMIT, async (t) => {
		const { seen, lines } = await setup(t);
		for (const value of ['1', 'true', ' TRUE ']) {
			process.env.NETLIFY_SCHEDULED_OFF = value;
			lines.length = 0;
			const response = await invoke(t, name);
			assert.deepEqual(seen, { connections: 0, fetches: 0 }, `"${value}"`);
			assert.equal(response.status, 200);
			assert.deepEqual(await response.json(), { skipped: 'netlify-scheduled-off' });
			assert.equal(lines.length, 1);
			assert.match(lines[0], /skipped/);
			assert.match(lines[0], /NETLIFY_SCHEDULED_OFF is set/);
			assert.ok(lines[0].includes(`"${name}"`), lines[0]);
		}
	});

	test(`${name} still works when NETLIFY_SCHEDULED_OFF is unset or another value`, LIMIT, async (t) => {
		const { seen, lines } = await setup(t);
		for (const value of [undefined, '', '0', 'false', 'yes']) {
			if (value === undefined) delete process.env.NETLIFY_SCHEDULED_OFF; else process.env.NETLIFY_SCHEDULED_OFF = value;
			await closeDb(); // A fresh client for each value.
			Object.assign(seen, { connections: 0, fetches: 0 });
			await invoke(t, name);
			assert.ok(seen.connections + seen.fetches > 0, `"${value}" should reach the database or the network`);
			assert.doesNotMatch(lines.join('\n'), /NETLIFY_SCHEDULED_OFF/);
		}
	});
}

test('a Railway cron script runs even with NETLIFY_SCHEDULED_OFF set', LIMIT, async (t) => {
	const { seen } = await setup(t);
	const script = new URL('../scripts/cron/board-daily-summary.mjs', import.meta.url).pathname;
	const child = spawn(process.execPath, [script], { env: { ...process.env, NETLIFY_SCHEDULED_OFF: '1' }, stdio: 'ignore', timeout: 20_000, killSignal: 'SIGKILL' });
	const [, signal] = await once(child, 'exit');
	assert.equal(signal, null, 'the script should finish by itself');
	assert.ok(seen.connections > 0);
});
