/**
 * Publishing a document: keep the opt-in email box (components/pages/documents/PublishEmail.astro)
 * in step with the form. Its label follows "Who can see it" (Email staff for Staff only), its count
 * is the exact number for the current choice (grade and family included), and the publish
 * sentence states both facts: who can read it, and who is emailed ("No one is emailed." unless the
 * box is ticked). The sentence goes in `[data-publish-sentence]`, and in the email=on question of
 * `[data-publish]` buttons' confirm map (scripts/confirm.ts asks it before an emailing publish).
 */
import { emailChoiceLabel, publishSentence, recipientsPhrase, type RecipientCount } from '@tca/school/document-access';

const ROOT = '[data-doc-mail]';
type Counts = { audience: Record<string, RecipientCount>; grade: Record<string, RecipientCount>; family: Record<string, RecipientCount> };
const NONE: RecipientCount = { families: 0, staff: 0 };

function update(root: HTMLElement) {
	const form = root.closest('form');
	if (!form) return;
	let counts: Counts;
	try { counts = JSON.parse(root.dataset.counts || ''); } catch { return; }
	const kind = root.dataset.kind === 'page' ? 'page' : 'file';
	const data = new FormData(form);
	const audience = String(data.get('audience') ?? root.dataset.audience ?? '');
	const grade = String(data.get('grade') ?? ''), familyId = String(data.get('familyId') ?? '');
	const count = (audience === 'grade' ? counts.grade[grade] : audience === 'family' ? counts.family[familyId] : counts.audience[audience]) ?? NONE;
	const box = root.querySelector<HTMLInputElement>('[data-mail-box]');
	const label = root.querySelector('[data-mail-label]');
	const line = root.querySelector('[data-mail-count]');
	if (label) label.textContent = emailChoiceLabel({ kind, audience });
	if (line) line.textContent = audience === 'grade' && !grade ? 'Choose a grade to see who it would email.' : audience === 'family' && !familyId ? 'Choose a family to see who it would email.' : `Would email ${recipientsPhrase(count)}.`;
	const emailed = box?.checked ? count : null;
	const sentence = publishSentence({ kind, audience, grade }, emailed);
	for (const node of form.querySelectorAll<HTMLElement>('[data-publish-sentence]')) node.textContent = sentence;
	// Publish asks first only when the box is ticked (confirm.ts reads the map for email=on).
	for (const button of form.querySelectorAll<HTMLElement>('[data-publish][data-confirm-field="email"]')) {
		button.dataset.confirmMap = JSON.stringify({ on: { q: sentence, yes: 'Publish and email' } });
	}
}

const refresh = () => document.querySelectorAll<HTMLElement>(ROOT).forEach(update);
document.addEventListener('change', (event) => {
	const form = (event.target as Element | null)?.closest?.('form');
	form?.querySelectorAll<HTMLElement>(ROOT).forEach(update);
});
document.addEventListener('astro:page-load', refresh);
refresh();
