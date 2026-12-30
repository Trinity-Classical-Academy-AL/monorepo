import type { AstroGlobal } from 'astro';
import { boardActions } from '../board-access.ts';
import { runActions, redirectOnSuccess, toastFrom } from '../actions.ts';
import { csrfToken } from '../security.ts';
import {
	addFamilyNote, addGuardianEmail, familyTimeline, addIncomingNote, answerJoinRequest, familyTourView, listJoinRequests, getFamily, incomingDate, listFamilyAccounts,
	listIncoming, listProspectChildren, listApplications, listGuardians, listSignInEmails, listStudents, listUpdateSignups, markContacted, readHouseholdName, 
	removeStudent, saveHouseholdName, saveStudent, getTourRequest, enrollmentDraft, prospectChildYears, loadContactEvidence,
} from '@tca/school';
import { TOUR_REQUEST_TOASTS, newTour, tourRequestActions } from './tour-request.ts';
import { buildDirectory, contactedActions, familyFeed, noteChangeActions, interviewDates, markEnrolledFrom, openTourAsk, nextStepActions, removeProspectChildFrom, saveProspectChildFrom, childDraftFrom, childSheetView, type ChildDraft } from './families.ts';
import { canProposeTour, milestone, nextStep } from '../next-step.ts';

/**
 * Full family page for any family with a portal account, prospect or enrolled.
 * Same model as the Families sheet (stage, follow-up, timeline), plus the parts
 * that need room: students, children, tours, sign-in emails and the staff note.
 */
export async function loadFamily(Astro: AstroGlobal, family: NonNullable<AstroGlobal['locals']['family']>) {
	const subject = await getFamily(Astro.params.id || '');
	if (!subject) return Astro.redirect('/admin/families');
	const csrf = csrfToken(Astro.cookies, Astro.url.protocol === 'https:');
	const self = `/admin/families/${subject.id}`;
	const by = Astro.locals.sessionEmail || family.email || family.name;
	const contactSaved = (result: object) => 'error' in result ? { error: String(result.error) }
		: 'skipped' in result ? { error: 'Contact updates are available in production.' } : { redirect: self };
	const tourDraft: Record<string, string> = {};
	// The Add child / Edit child sheet's last post, so an error reopens it with what was typed.
	let childDraft = null as ChildDraft | null, childFailed = false;
	const viewer = { email: by, roles: Astro.locals.roles ?? [] };
	const actionResult = await runActions(Astro, boardActions(Astro.locals.roles ?? [], {
		...nextStepActions(Astro, by),
		...noteChangeActions(viewer, () => self, subject.id),
		...contactedActions(Astro, by, () => `${self}?contacted=1`),
		...tourRequestActions((sent) => `${self}?${sent === 'exists' ? 'tour=1&' : ''}tour-sent=${sent}`, tourDraft, by),
		student: async (form) => redirectOnSuccess(await saveStudent({
			familyId: subject.id, id: String(form.get('id') ?? '') || undefined,
			name: `${String(form.get('first') ?? '')} ${String(form.get('last') ?? '')}`.trim(), grade: String(form.get('grade') ?? ''), teacher: String(form.get('teacher') ?? ''),
		}), result => `${self}?saved=${result.id}`),
		'remove-student': async (form) => {
			await removeStudent(String(form.get('id') ?? ''), subject.id);
			return { redirect: self };
		},
		// Prospective families: add, edit or remove a child by hand. No email.
		child: async (form) => {
			childDraft = childDraftFrom(form); childFailed = true;
			const result = await saveProspectChildFrom(Astro, form, subject.id, by);
			return result.ok ? { redirect: `${self}?child-saved=1` } : { error: result.error };
		},
		'remove-child': async (form) => {
			childFailed = true;
			const result = await removeProspectChildFrom(Astro, form, subject.id, by);
			return result.ok ? { redirect: `${self}?child-removed=1` } : { error: result.error };
		},
		guardian: async (form) => redirectOnSuccess(await addGuardianEmail({ familyId: subject.id, email: String(form.get('email') ?? ''), label: String(form.get('label') ?? '') }), `${self}?added=1`),
		// Same form as the Families sheet: enrolls the children, no email.
		'mark-enrolled': async (form) => {
			form.set('family', subject.id);
			const outcome = await markEnrolledFrom(Astro, form, by);
			return outcome.ok ? { redirect: `${self}?${new URLSearchParams({ enrolled: outcome.warnings.join(' ') || '1' })}` } : { error: outcome.error };
		},
		'family-name': async (form) => {
			await saveHouseholdName(subject.id, String(form.get('name') ?? ''));
			return { redirect: `${self}?renamed=1` };
		},
		note: async (form) => {
			const note = String(form.get('note') || '');
			return contactSaved(form.get('family') ? await addFamilyNote(subject.id, by, note) : await addIncomingNote(String(form.get('id') || ''), by, note));
		},
		// Staff can answer any join request, including two enrolled families.
		'join-answer': async (form) => {
			const result = await answerJoinRequest({ id: String(form.get('id') ?? ''), familyId: null, approve: form.get('answer') === 'approve', by, staff: true });
			return result.ok ? { redirect: `${self}?${form.get('answer') === 'approve' ? 'merged' : 'declined'}=1` } : { error: result.error };
		},
		contacted: async (form) => {
			for (const id of form.getAll('id').map(String)) {
				const outcome = contactSaved(await markContacted(id, by));
				if ('error' in outcome) return outcome;
			}
			return { redirect: self };
		},
	}, '/admin/families/[id]'));
	if ('redirect' in actionResult) return Astro.redirect(actionResult.redirect, actionResult.status);

	const [students, emails, kids, tours, requests, accounts, inquiries, signups, householdName, activity] = await Promise.all([
		listStudents(subject.id), listSignInEmails(subject.id), listProspectChildren(subject.id), familyTourView(subject.id),
		listJoinRequests(subject.id), listFamilyAccounts(), listIncoming(), listUpdateSignups(), readHouseholdName(subject.id), familyTimeline(subject.id),
	]);
	const guardians = await listGuardians(subject.id);
	// The same grouping as the Families list, so stage and follow-up always agree.
	const directory = buildDirectory(accounts, inquiries, signups, Date.now(), await listApplications(), await loadContactEvidence()).find((row) => row.account?.id === subject.id) ?? null;
	const focus = directory?.inquiries.find((row) => row.status === 'new') ?? directory?.inquiries[0] ?? null;
	const feed = directory ? await familyFeed(directory, viewer) : [];
	const interview = directory ? (await interviewDates()).get(subject.id) ?? null : null;
	const step = directory ? nextStep(directory, interview) : null;
	// Where they are in the pipeline: the header badge (the Status timeline's head says the same).
	const status = directory ? milestone(directory, interview) : null;
	const tourId = Astro.url.searchParams.get('tour') === '1' ? directory?.account?.tourId : null;
	const tourRequest = tourId ? await getTourRequest(tourId)
		: Astro.url.searchParams.get('tour') === '1' && directory && canProposeTour(directory) ? await newTour(directory) : null;
	// What the family asked for, under "Tour requested" in the Status timeline.
	const askedTour = tourRequest ? null : await openTourAsk(directory);

	const grades = ['K', '1', '2', '3', '4', '5', '6', '7', '8'];
	const sheet = Astro.url.searchParams.get('sheet');
	const editing = students.find((student) => student.id === Astro.url.searchParams.get('student'));
	const [editFirst, ...editRest] = (editing?.name ?? '').split(' ');
	// Prospective families: ?sheet=child adds one, ?child=<id> edits one (an error reopens the same sheet).
	const childId = childDraft?.id || Astro.url.searchParams.get('child') || '';
	const editingChild = childId ? kids.children.find((child) => child.id === childId) ?? null : null;
	const childSheet = subject.roles.includes('guardian') ? null
		: childDraft || sheet === 'child' || editingChild ? childSheetView(editingChild, childDraft, prospectChildYears()) : null;
	const toast = toastFrom(Astro.url, {
		...TOUR_REQUEST_TOASTS,
		contacted: 'Contacted note added. No email was sent.', saved: 'Student saved.', 'child-saved': 'Child saved. No email was sent.', 'child-removed': 'Child removed. No email was sent.', added: 'Email added.', renamed: 'Family name saved.', merged: 'Families combined.', declined: 'Request declined.',
		enrolled: (value) => `Marked enrolled. No email was sent.${value === '1' ? '' : ` ${value}`}`,
	});
	return {
		subject, householdName, displayName: householdName || subject.name || subject.email, self, csrf, error: actionResult.error, by, students, emails, guardians, kids, tours, requests, directory, focus, feed, step, status, activity,
		grades, sheet, editing, editFirst, editRest, toast, childSheet, childFailed, tourRequest, askedTour, tourDraft,
		// Mark as enrolled: rendered hidden for any prospective family, so ?enroll=1 opens at once.
		enrollDraft: subject.roles.includes('guardian') ? null : await enrollmentDraft(subject.id),
		enrolling: Astro.url.searchParams.get('enroll') === '1',
		contactedLabel: `${by} · ${incomingDate(new Date().toISOString())}`,
	};
}

export type FamilyView = Exclude<Awaited<ReturnType<typeof loadFamily>>, Response>;
