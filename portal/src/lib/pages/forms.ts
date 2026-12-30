import type { AstroGlobal } from 'astro';
import { runActions, redirectOnSuccess, toastFrom, type ActionHandler } from '../actions.ts';
import { csrfToken } from '../security.ts';
import { parseUsDate } from '../fields.ts';
import { formTracker, listAdminForms, saveSchoolForm, catchUpCounts } from '@tca/school';

export const GRADES = ['K', '1', '2', '3', '4', '5', '6', '7', '8'];

/** Save a form from the form sheet (new or edit). Shared with /admin/documents for posts from an old page. */
export const saveFormAction: ActionHandler<undefined> = async (form) => {
	const labels = form.getAll('qlabel').map(String);
	const types = form.getAll('qtype').map(String);
	const ids = form.getAll('qid').map(String);
	const opts = form.getAll('qopts').map(String);
	const required = new Set(form.getAll('qreq').map(String));
	const result = await saveSchoolForm({
		id: String(form.get('id') ?? '') || undefined,
		title: String(form.get('title') ?? ''),
		instructions: String(form.get('instructions') ?? ''),
		audience: String(form.get('audience') ?? 'everyone'),
		purpose: String(form.get('purpose') ?? 'general'),
		grade: String(form.get('grade') ?? ''),
		dueOn: parseUsDate(String(form.get('due') ?? '')),
		// Keep each question's id so answers already given stay matched to it.
		questions: labels.map((label, index) => ({ id: ids[index] || '', label, type: types[index] || 'short', required: required.has(ids[index] || `new-${index}`), options: (opts[index] || '').split(',') })),
		publish: String(form.get('publish') ?? '') === 'yes',
	});
	const back = String(form.get('back') ?? '');
	const published = String(form.get('publish') ?? '') === 'yes';
	return redirectOnSuccess(result, (saved) => back === 'tracker' ? `/admin/forms/${saved.id}?saved=1` : `/admin/forms?${published ? 'saved' : 'drafted'}=${saved.id}`);
};

/** Admin › Forms: the forms list and the new/edit form sheet (?sheet=form, &form=<id> to edit). */
export async function loadForms(Astro: AstroGlobal, family: NonNullable<AstroGlobal['locals']['family']>) {
	const csrf = csrfToken(Astro.cookies, Astro.url.protocol === 'https:');
	const actionResult = await runActions(Astro, { form: saveFormAction });
	if ('redirect' in actionResult) return Astro.redirect(actionResult.redirect, actionResult.status);
	const error = actionResult.error;
	const sheet = Astro.url.searchParams.get('sheet');
	const formId = Astro.url.searchParams.get('form');
	// Publishing an Application or Enrollment agreement form emails the families waiting for one; the sheet says how many first.
	const [forms, editingForm, waiting] = await Promise.all([
		listAdminForms(),
		sheet === 'form' && formId ? formTracker(formId) : Promise.resolve(null),
		sheet === 'form' ? catchUpCounts() : Promise.resolve({ application: 0, contract: 0 }),
	]);
	const toast = toastFrom(Astro.url, { saved: 'Form saved.', drafted: 'Draft saved.' });
	return { family, csrf, error, forms, editingForm, sheet, grades: GRADES, toast, waiting, back: Astro.url.searchParams.get('back') === 'tracker' ? 'tracker' : '' };
}

export type FormsView = Exclude<Awaited<ReturnType<typeof loadForms>>, Response>;
