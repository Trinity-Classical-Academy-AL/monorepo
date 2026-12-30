import { SANS, emailHtml, escapeHtml } from './email-catalog.ts';
import { feedbackNotifyEmail, portalOrigin, sendEmail, type EmailAttachment, type EmailResult } from './email.ts';
import { feedbackDevice, getPortalFeedback, type PortalFeedback } from './feedback.ts';
import { formatChicago } from './time.ts';

/**
 * The email that says new portal feedback came in, with its picture. It goes to one staff inbox
 * (feedbackNotifyEmail), never to the person who wrote. Everything they wrote, and everything their
 * browser reported, is untrusted text: escaped here, never markup.
 */
const SHOT_ID = 'feedback-screenshot';
const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** One report on the admin Feedback page. The id is in the query, which survives signing in first; a #fragment would not. */
export const feedbackLink = (id: string, origin = portalOrigin()) => `${origin}/admin/feedback?id=${encodeURIComponent(id)}`;

export function feedbackEmail(item: PortalFeedback, screenshot: { data: Buffer; mime: string } | null = null, origin = portalOrigin()): { subject: string; text: string; html: string; attachments: EmailAttachment[] } {
	const who = item.submitterEmail ? item.submitterName || item.submitterEmail : 'someone signed out';
	const snippet = item.message.replace(/\s+/g, ' ').trim();
	const subject = `Portal feedback from ${who.replace(/\s+/g, ' ')}: ${snippet.length > 60 ? `${[...snippet].slice(0, 59).join('')}…` : snippet}`;
	const link = feedbackLink(item.id, origin);
	const page = new URL(item.pageUrl, origin).href;
	const picture = screenshot && EXTENSIONS[screenshot.mime] ? screenshot : null;
	const noPicture = `No screenshot${item.screenshotError ? `: ${item.screenshotError}` : '.'}`;
	const facts: [string, string, string?][] = [
		['From', item.submitterEmail ? `${item.submitterName ? `${item.submitterName} <${item.submitterEmail}>` : item.submitterEmail}` : 'Signed out'],
		...(item.submitterEmail ? [['Roles', item.submitterRoles.join(', ').replace(/_/g, ' ') || 'None'] as [string, string]] : []),
		['Page', item.pageTitle || item.pagePath, page],
		['Device', feedbackDevice(item.metadata) || 'Unknown'],
		['Sent', `${formatChicago(item.createdAt)} Central`],
	];

	const text = [
		item.message,
		...(item.voiceTranscript ? [`Spoken part:\n${item.voiceTranscript}`] : []),
		facts.map(([label, value, href]) => `${label}: ${value}${href ? `\n${href}` : ''}`).join('\n'),
		picture ? 'The screenshot is attached.' : noPicture,
		`Open it in the portal:\n${link}`,
	].join('\n\n') + '\n';

	const block = (value: string) => escapeHtml(value).replace(/\r?\n/g, '<br>');
	const row = ([label, value, href]: [string, string, string?]) => `<tr>
			<td style="padding:4px 16px 4px 0;vertical-align:top;white-space:nowrap;font:400 14px/1.5 ${SANS};color:#62625c">${label}</td>
			<td style="padding:4px 0;vertical-align:top;font:400 14px/1.5 ${SANS};color:#1a1a18;word-break:break-word">${href ? `<a href="${escapeHtml(href)}" style="color:#276d33">${escapeHtml(value)}</a><br><span style="color:#62625c">${escapeHtml(href)}</span>` : escapeHtml(value)}</td></tr>`;
	const contentHtml = `<h1 style="margin:0 0 14px;font:600 18px/1.35 ${SANS};color:#1a1a18">New portal feedback</h1>
		<div style="margin:0 0 20px;padding:2px 0 2px 14px;border-left:3px solid #276d33;font:400 16px/1.6 ${SANS};color:#1a1a18;word-break:break-word">${block(item.message)}</div>
		${item.voiceTranscript ? `<p style="margin:0 0 4px;font:600 13px/1.5 ${SANS};color:#62625c">Spoken part</p><p style="margin:0 0 20px;font:400 14px/1.6 ${SANS};color:#45453f;word-break:break-word">${block(item.voiceTranscript)}</p>` : ''}
		<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 4px">${facts.map(row).join('')}</table>
		<p style="margin:20px 0"><a href="${escapeHtml(link)}" style="display:inline-block;background:#276d33;color:#ffffff;text-decoration:none;font:600 15px/1 ${SANS};padding:13px 22px;border-radius:999px">Open in the TCA Portal</a></p>
		${picture ? `<img src="cid:${SHOT_ID}" alt="The page when they sent this" width="534" style="display:block;width:100%;max-width:534px;height:auto;border:1px solid #e3e0d6;border-radius:6px">` : `<p style="margin:0;font:400 14px/1.5 ${SANS};color:#62625c">${escapeHtml(noPicture)}</p>`}`;
	return {
		subject, text, html: emailHtml({ subject, text, contentHtml, origin }),
		attachments: picture ? [{ filename: `feedback-${item.id.slice(0, 8)}.${EXTENSIONS[picture.mime]}`, content: picture.data, contentId: SHOT_ID }] : [],
	};
}

/** Email one saved report to the staff inbox. The caller decides whether to wait and handles a failure: the report itself is already saved. */
export async function notifyFeedback(id: string, screenshot: { data: Buffer; mime: string } | null = null): Promise<EmailResult> {
	// Read back, so the email carries the cleaned address and details that were saved, not what the browser sent.
	const item = await getPortalFeedback(id);
	if (!item) return { delivered: false, reason: 'not-found' };
	return sendEmail({ to: feedbackNotifyEmail(), ...feedbackEmail(item, screenshot), template: 'feedback.new' });
}
