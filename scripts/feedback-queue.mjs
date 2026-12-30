#!/usr/bin/env node
// The portal feedback queue, for whoever (or whatever) triages it. See docs/feedback-pipeline.md.
//
//   node scripts/feedback-queue.mjs list [--status new] [--limit 20] [--json]
//   node scripts/feedback-queue.mjs show <id> [--save-screenshot /path/to/out.png] [--json]
//   node scripts/feedback-queue.mjs update <id> --status <status> [--notes "..."]
//
// Uses DATABASE_URL and never prints it. It reads and updates reports only: it never applies this
// checkout's schema to the database it is pointed at.
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { FEEDBACK_STATUSES, db, getPortalFeedback, getPortalFeedbackScreenshot, isFeedbackStatus, listPortalFeedback, updatePortalFeedbackStatus } from '@tca/school';

const USAGE = `Usage:
  node scripts/feedback-queue.mjs list [--status new] [--limit 20] [--json]
  node scripts/feedback-queue.mjs show <id> [--save-screenshot /path/to/out.png] [--json]
  node scripts/feedback-queue.mjs update <id> --status <status> [--notes "..."]
Statuses: ${FEEDBACK_STATUSES.join(', ')}`;
class UsageError extends Error {}
const asIs = { migrate: false };
const EXTENSIONS = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

// What people typed is untrusted: no terminal control codes when printing it.
const plain = (value) => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const oneLine = (value, max) => { const text = plain(value).replace(/\s+/g, ' ').trim(); return text.length > max ? `${text.slice(0, max - 1)}…` : text; };
const who = (item) => item.submitterEmail ? `${oneLine(item.submitterName, 60)} <${plain(item.submitterEmail)}> [${item.submitterRoles.join(', ') || 'no roles'}]` : 'Signed out (identity unknown)';
const picture = (item) => item.screenshotStatus === 'captured' ? `${item.screenshotMime}, ${Math.round(item.screenshotBytes / 1024)} KB` : `${item.screenshotStatus}${item.screenshotError ? `: ${oneLine(item.screenshotError, 200)}` : ''}`;

function statusOption(value) {
	if (!isFeedbackStatus(value)) throw new UsageError(`Unknown status. Use one of: ${FEEDBACK_STATUSES.join(', ')}.`);
	return value;
}

function print(item) {
	console.log([
		`Feedback ${item.id}`,
		`Status:      ${item.status}`,
		`Sent:        ${item.createdAt}`,
		`From:        ${who(item)}`,
		`Page:        ${plain(item.pageTitle)} ${plain(item.pageUrl)}`,
		`Screenshot:  ${picture(item)}`,
		'', 'Message:', plain(item.message),
		...(item.voiceTranscript ? ['', 'Spoken part:', plain(item.voiceTranscript)] : []),
		...(item.triageNotes ? ['', 'Triage notes:', plain(item.triageNotes)] : []),
		'', 'Browser details (reported by the browser, not verified):', JSON.stringify(item.metadata, null, 2),
	].join('\n'));
}

async function main() {
	let args;
	try {
		args = parseArgs({ allowPositionals: true, options: {
			status: { type: 'string' }, limit: { type: 'string' }, json: { type: 'boolean' }, notes: { type: 'string' }, 'save-screenshot': { type: 'string' }, help: { type: 'boolean', short: 'h' },
		} });
	} catch (error) { throw new UsageError(error.message); }
	const { values, positionals: [command, id] } = args;
	if (values.help) return console.log(USAGE);
	if (!['list', 'show', 'update'].includes(command)) throw new UsageError('Choose list, show or update.');
	if (command !== 'list' && !id) throw new UsageError(`${command} needs a feedback id.`);
	if (!process.env.DATABASE_URL) throw new UsageError('DATABASE_URL is not set.');

	if (command === 'list') {
		const limit = values.limit === undefined ? 20 : Number(values.limit);
		if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit must be a whole number above 0.');
		const items = await listPortalFeedback({ status: values.status === undefined ? undefined : statusOption(values.status), limit }, asIs);
		if (values.json) return console.log(JSON.stringify(items, null, 2));
		if (!items.length) return console.log('No feedback here.');
		for (const item of items) console.log(`${item.id}  ${item.createdAt}  ${item.status.padEnd(12)}  ${plain(item.pagePath)}  ${who(item)}\n    ${oneLine(item.message, 140)}`);
		return;
	}
	const item = command === 'show' ? await getPortalFeedback(id, asIs)
		: await updatePortalFeedbackStatus(id, { status: statusOption(values.status), triageNotes: values.notes }, asIs);
	if (!item) throw new UsageError('No feedback with that id.');
	if (command === 'update') return console.log(values.json ? JSON.stringify(item, null, 2) : `Updated ${item.id}: ${item.status}`);
	if (values.json) console.log(JSON.stringify(item, null, 2));
	else print(item);
	if (values['save-screenshot']) {
		const shot = await getPortalFeedbackScreenshot(id, asIs);
		if (!shot) return console.error('There is no screenshot to save.');
		const path = resolve(values['save-screenshot']);
		await writeFile(path, shot.data);
		const extension = EXTENSIONS[shot.mime];
		console.error(`Saved the screenshot to ${path}${extension && !path.toLowerCase().endsWith(extension) ? ` (it is ${shot.mime})` : ''}`);
	}
}

try {
	await main();
} catch (error) {
	// Database errors can name the host or user: give the code only.
	if (error instanceof UsageError) console.error(`${error.message}\n\n${USAGE}`);
	else if (error?.code === '42P01') console.error('This database has no portal_feedback table yet. Deploy the portal first.');
	else console.error(`The feedback queue failed (${error?.code ?? error?.name ?? 'unknown error'}).`);
	process.exitCode = 1;
} finally {
	if (process.env.DATABASE_URL) await db().end({ timeout: 2 }).catch(() => undefined);
}
