// Writes a sample of the "new portal feedback" email as HTML and text, to look at. Sends nothing and
// reads no database: node scripts/feedback-email-preview.mjs <folder> [picture.png|jpg|webp]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { feedbackEmail } from '../packages/school/src/feedback-notify.ts';

const [folder, picture] = process.argv.slice(2);
if (!folder) { console.error('Usage: node scripts/feedback-email-preview.mjs <folder> [picture]'); process.exit(1); }
const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extname(picture ?? '').toLowerCase()];
const email = feedbackEmail({
	id: '00000000-0000-4000-8000-000000000001', createdAt: '2026-12-30T15:12:00.000Z', updatedAt: '2026-12-30T15:12:00.000Z', status: 'new',
	message: 'I tried to download the supply list, but the button is hard to find on my phone.\nCould it sit closer to the title?',
	voiceTranscript: 'Could it sit closer to the title?',
	pageUrl: 'https://portal.trinityclassical.academy/documents', pagePath: '/documents', pageTitle: 'Documents — TCA Portal',
	screenshotStatus: mime ? 'captured' : 'failed', screenshotMime: mime ?? '', screenshotBytes: 0, screenshotError: '',
	familyId: null, submitterEmail: 'jordan.sample@example.com', submitterName: 'Jordan Sample', submitterRoles: ['guardian'],
	metadata: { device: 'Safari on iOS, touch', viewport: { width: 390, height: 844 } }, triageNotes: '',
}, mime ? { data: readFileSync(picture), mime } : null);
// Mail apps show the attached picture where the HTML says cid:. A browser can't, so put it in the page.
const html = email.attachments.reduce((page, file) => page.replaceAll(`cid:${file.contentId}`, `data:${mime};base64,${file.content.toString('base64')}`), email.html);
mkdirSync(folder, { recursive: true });
writeFileSync(join(folder, 'feedback-email-preview.html'), html);
writeFileSync(join(folder, 'feedback-email-preview.txt'), `Subject: ${email.subject}\nAttachments: ${email.attachments.map((file) => file.filename).join(', ') || 'none'}\n\n${email.text}`);
console.log(`${email.subject}\n${join(folder, 'feedback-email-preview.html')}`);
