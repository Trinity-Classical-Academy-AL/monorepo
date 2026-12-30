import { db, dbReady } from './db.ts';
import { portalOrigin, recordEmail, sendEmail, type EmailResult } from './email.ts';
import { TEST_PREFIX } from './email-kinds.ts';
import { richTextEmailHtml } from './rich-text.ts';

/**
 * Every email the portal sends, in one place: what it's for, when it goes out,
 * who gets it, and its copy as a template with {{placeholders}}. Developers
 * preview and edit the copy in the developer console; edits are stored as
 * overrides (settings "email_overrides") and used by the real sends.
 *
 * A placeholder that's empty drops out cleanly: blank lines left behind are
 * collapsed, so optional parts (a staff note, an event) can sit on their own line.
 */
export const EMAIL_STAGES = [
	{ value: 'account', label: 'Account' },
	{ value: 'interest', label: 'First contact' },
	{ value: 'tours', label: 'Tours' },
	{ value: 'events', label: 'Events' },
	{ value: 'applying', label: 'Applying' },
	{ value: 'enrolled', label: 'Enrolled families' },
	{ value: 'classroom', label: 'Classroom' },
	{ value: 'reenrollment', label: 'Re-enrollment' },
	{ value: 'staff', label: 'Staff and access' },
	{ value: 'hiring', label: 'Teacher hiring' },
] as const;
export type EmailStage = (typeof EMAIL_STAGES)[number]['value'];
export type EmailVar = { name: string; sample: string; hint: string };
export type EmailTemplate = {
	key: string; name: string; stage: EmailStage; audience: string; trigger: string;
	subject: string; body: string; vars: EmailVar[];
	/** The body is written by staff each time (announcements); only the wrapper is a template. */
	authored?: boolean;
};

const v = (name: string, sample: string, hint: string): EmailVar => ({ name, sample, hint });
const NAME = v('name', 'Rachel Brooks', 'Family or person name');
const LINK = v('link', 'https://portal.trinityclassical.academy/verify?token=…', 'A sign-in or confirmation link');
const CAMPUS = v('campus', '7160 Cahaba Valley Rd., Birmingham, AL 35242', 'Where: the time’s location (the campus address when blank), plus its video link if it has one');
const WHEN = v('when', 'Thursday, December 3, 2026, 8:30 AM–9:30 AM', 'Date and time');

export const EMAILS: EmailTemplate[] = [
	{ key: 'account.setup', name: 'Finish creating your account', stage: 'account', audience: 'New family', trigger: 'Someone enters their email to sign up',
		subject: 'Finish creating your TCA Portal account', body: 'Open this link to finish creating your account. It expires in 24 hours.\n\n{{link}}', vars: [LINK] },
	{ key: 'account.verify', name: 'Confirm your account', stage: 'account', audience: 'New family', trigger: 'A family signs up with a password, or signs in before confirming',
		subject: 'Confirm your Trinity family account', body: 'Hello {{name}},\n\nConfirm your family account so you can book a tour and RSVP:\n{{link}}\n\nThis link expires in two days.', vars: [NAME, LINK] },
	{ key: 'account.code', name: 'Confirm an added email', stage: 'account', audience: 'The new email address', trigger: 'Someone adds another sign-in email in Account settings',
		subject: 'Your TCA Portal code', body: 'Your TCA Portal code is {{code}}. It expires in 10 minutes.', vars: [v('code', '482913', 'The six-digit code')] },
	{ key: 'account.reset', name: 'Reset your password', stage: 'account', audience: 'Anyone', trigger: 'Someone asks to reset their password',
		subject: 'Reset your Trinity family password', body: 'Hello {{name}},\n\nSet a new password:\n{{link}}\n\nThis link expires in one hour. If you did not ask for this, you can ignore it.', vars: [NAME, LINK] },
	{ key: 'account.password-changed', name: 'Password changed', stage: 'account', audience: 'Every sign-in email on the account', trigger: 'A password is changed',
		subject: 'Your TCA Portal password changed', body: 'The password for your TCA Portal profile just changed. If this was not you, contact the school office.', vars: [] },
	{ key: 'account.guardian-added', name: 'Added to a family', stage: 'account', audience: 'The added parent or guardian', trigger: 'A guardian adds another person to their family',
		subject: '{{by}} added you to the {{family}} portal account', body: "Hello {{name}},\n\n{{by}} added you as a guardian on the Trinity Classical Academy portal, so you'll see the same tours, forms and school information.\n\nSet your password to sign in:\n{{link}}\n\nYou can also sign in with Google using this email. The link expires in 7 days.",
		vars: [v('name', 'Alex Brooks', 'The added person'), v('by', 'Rachel Brooks', 'Who added them'), v('family', 'Brooks family', 'Household name'), LINK] },
	{ key: 'interest.autoreply', name: 'Thanks for your interest', stage: 'interest', audience: 'Someone who filled out an interest or interview form', trigger: 'A new interest or interview request arrives (if auto-reply is on)',
		subject: 'Thanks for your interest in Trinity Classical Academy', body: "Hi {{name}},\n\nThank you for your interest in Trinity Classical Academy. We received your request.\n\n{{event}}\n\nWe will open enrollment and begin interviews no later than January, and we'll follow up then with scheduling details.\n\nTrinity Classical Academy",
		vars: [v('name', 'Daniel', 'First name'), v('event', 'Please join us for our Spring Open House on Friday, December 11 at 6:00 PM at Trinity campus. RSVP (optional): https://portal.trinityclassical.academy/rsvp/…', 'The next public event, if there is one (left out when there isn’t)')] },
	{ key: 'tour.booked', name: 'Tour booked', stage: 'tours', audience: 'Family', trigger: 'A family books a tour time',
		subject: 'Your Trinity tour time', body: 'Hello {{name}},\n\nYou are booked for a campus tour on {{when}}, for {{people}}.\n{{campus}}\n\nNeed to change it? You can cancel or pick a different time here:\n\n{{link}}', vars: [NAME, WHEN, v('people', '3 people', 'Head count'), CAMPUS, v('link', 'https://portal.trinityclassical.academy/tour', 'Request a tour page')] },
	{ key: 'tour.request-received', name: 'Different time requested', stage: 'tours', audience: 'Family', trigger: 'A family asks for a tour at a different time',
		subject: 'We received your tour time request', body: 'Hello {{name}},\n\nWe received your request for a tour at a different time: {{time}}.\nWe’ll email you a proposed time soon, and you can confirm it from the portal.\n{{campus}}', vars: [NAME, v('time', 'Wednesday or Thursday morning', 'What they asked for'), CAMPUS] },
	{ key: 'tour.proposed', name: 'School proposes a time', stage: 'tours', audience: 'Family', trigger: 'Staff reply to a request with a proposed time',
		subject: 'A tour time to confirm', body: 'Hello {{name}},\n\nThe school proposed {{when}}.\n\n{{message}}\n\nAccept it or ask for another time here:\n\n{{link}}', vars: [NAME, WHEN, v('message', 'We have a spot that morning. Let us know!', 'Optional note from staff'), v('link', 'https://portal.trinityclassical.academy/tour', 'Where they accept or decline')] },
	{ key: 'tour.confirmed', name: 'Requested time confirmed', stage: 'tours', audience: 'Family', trigger: 'Staff confirm a requested time',
		subject: 'Your Trinity tour is confirmed', body: 'Hello {{name}},\n\nYour visit is confirmed for {{when}}.\n\n{{message}}\n{{campus}}', vars: [NAME, WHEN, v('message', 'See you then!', 'Optional note from staff'), CAMPUS] },
	{ key: 'tour.declined', name: 'Requested time declined', stage: 'tours', audience: 'Family', trigger: 'Staff decline a requested time',
		subject: 'About your tour time request', body: 'Hello {{name}},\n\nWe can’t offer {{time}}. Please pick another time, or reply to this email.\n\n{{link}}', vars: [NAME, v('time', 'Saturday afternoon', 'What they asked for'), v('link', 'https://portal.trinityclassical.academy/tour', 'Request a tour page')] },
	{ key: 'tour.cancelled', name: 'Family cancelled a tour', stage: 'tours', audience: 'Family', trigger: 'A family cancels their tour or request',
		subject: 'Your Trinity tour request was cancelled', body: 'Hello {{name}},\n\nYour tour request {{when}} is cancelled. You can choose another time whenever you’re ready:\n\n{{link}}', vars: [NAME, v('when', 'for Thursday, December 3, 8:30 AM–9:30 AM', 'When it was (may be blank)'), v('link', 'https://portal.trinityclassical.academy/tour', 'Request a tour page')] },
	{ key: 'tour.school-cancelled', name: 'School cancelled a tour time', stage: 'tours', audience: 'Booked families', trigger: 'Staff delete or skip an upcoming tour time someone booked',
		subject: 'A Trinity tour time was cancelled', body: 'Hello {{name}},\n\nThe school cancelled the tour on {{when}}. We’re sorry for the change. Please pick another time:\n\n{{link}}', vars: [NAME, WHEN, v('link', 'https://portal.trinityclassical.academy/tour', 'Request a tour page')] },
	{ key: 'tour.changed', name: 'School changed a tour time', stage: 'tours', audience: 'Booked families', trigger: 'Staff change the date, time or place of an upcoming tour someone booked',
		subject: 'Your Trinity tour has changed', body: 'Hello {{name}},\n\nThe school changed your tour. It is now on {{when}}.\n{{campus}}\n\nIf the new time doesn’t work, you can cancel or pick another here:\n\n{{link}}', vars: [NAME, WHEN, CAMPUS, v('link', 'https://portal.trinityclassical.academy/tour', 'Request a tour page')] },
	{ key: 'event.rsvp', name: 'RSVP confirmed', stage: 'events', audience: 'Family', trigger: 'A family RSVPs to an event (changing the head count later sends nothing)',
		subject: 'RSVP confirmed: {{event}}', body: 'Hello {{name}},\n\nYou are down for {{people}} at {{event}}.\n\nYou can change the head count or cancel here:\n\n{{link}}', vars: [NAME, v('event', 'Spring Open House', 'Event title'), v('people', '4', 'Head count'), v('link', 'https://portal.trinityclassical.academy/events', 'Events page')] },
	{ key: 'event.cancelled', name: 'Event cancelled', stage: 'events', audience: 'Families who RSVPed', trigger: 'Staff delete an event that hasn’t ended (past events send nothing)',
		subject: '{{event}} was cancelled', body: 'The school cancelled {{event}}.', vars: [v('event', 'Spring Open House', 'Event title')] },
	{ key: 'event.changed', name: 'Event changed', stage: 'events', audience: 'Families who RSVPed', trigger: 'Staff change the date, time or place of an upcoming event',
		subject: '{{event}} has changed', body: 'The school changed {{event}}.\n\nWhen: {{when}}\nWhere: {{place}}\n\nYour RSVP still stands. You can change it or cancel here:\n\n{{link}}', vars: [v('event', 'Spring Open House', 'Event title'), v('when', 'Friday, March 6 · 6:00 PM', 'New date and time'), v('place', 'Trinity Classical Academy', 'New place'), v('link', 'https://portal.trinityclassical.academy/events', 'Events page')] },
	{ key: 'interview.invite', name: 'Choose an interview time', stage: 'applying', audience: 'Applying family', trigger: 'Staff move an application to Interview',
		subject: 'Choose a time for your Trinity interview', body: "Hello {{name}},\n\nThank you for your interest in Trinity Classical Academy. We'd love to meet your family. Please sign in to the TCA Portal and choose an interview time on the Apply page.\n\n{{link}}", vars: [NAME, v('link', 'https://portal.trinityclassical.academy/applications', 'The Apply page')] },
	{ key: 'application.approved', name: 'Approved: complete the application', stage: 'applying', audience: 'Applying family', trigger: 'Staff approve a family after the interview',
		subject: 'Next step: your Trinity application', body: "Hello {{name}},\n\nThank you for meeting with us. We'd love for your family to continue, and the next step is the full application. It takes about 20 minutes and you can save as you go.\n\n{{link}}", vars: [NAME, v('link', 'https://portal.trinityclassical.academy/g/forms/…', 'The family’s application')] },
	{ key: 'application.accepted', name: 'Accepted: create your ClassReach account', stage: 'applying', audience: 'Applying family', trigger: 'Staff accept a family after reviewing the full application',
		subject: 'Welcome to Trinity: one last step', body: "Hello {{name}},\n\nWe’ve reviewed your application and we’re delighted to offer your family a place for {{year}}. The last step is to create your ClassReach account, where you’ll complete the family and student forms and the tuition agreement.\n\n{{link}}\n\nIf you have questions, reply to this email.", vars: [NAME, v('year', '2027–28', 'The school year'), v('link', 'https://trinityclassicalacademy.classreach.com/…', 'The ClassReach sign-up link')] },
	{ key: 'hiring.received', name: 'Teacher application received', stage: 'hiring', audience: 'Teacher candidate', trigger: 'Someone applies to teach',
		subject: 'We received your application to teach at Trinity', body: 'Hello {{name}},\n\nThank you for your interest in teaching at Trinity Classical Academy. We received your application and will be in touch if there’s mutual interest.', vars: [v('name', 'Julie', 'First name')] },
	{ key: 'hiring.full-application', name: 'Teacher: full application', stage: 'hiring', audience: 'Teacher candidate', trigger: 'Staff move a candidate to Full application',
		subject: 'Next step: your full application to Trinity', body: 'Hello {{name}},\n\nThank you for applying to teach at Trinity Classical Academy. We’d love to learn more, and the next step is our full application.\n\n{{link}}', vars: [v('name', 'Julie', 'First name'), v('link', 'https://trinity-classicalalabama.formaloo.me/…', 'The full application link')] },
	{ key: 'hiring.video-lesson', name: 'Teacher: video lesson interview', stage: 'hiring', audience: 'Teacher candidate', trigger: 'Staff move a candidate to Video lesson',
		subject: 'Your teaching audition at Trinity', body: 'Hello {{name}},\n\nThank you for your full application. We’d like to invite you to a short video interview where you’ll present a sample lesson. We’ll be in touch shortly to find a time.', vars: [v('name', 'Julie', 'First name')] },
	{ key: 'application.received', name: 'Application received', stage: 'applying', audience: 'Applying family', trigger: 'A family submits the full application',
		subject: 'We received your application', body: "Hello {{name}},\n\nWe received your application. Next, we'll confirm a place for each child and send an enrollment agreement to sign. You can follow along on the Apply page:\n\n{{link}}", vars: [NAME, v('link', 'https://portal.trinityclassical.academy/applications', 'Apply page')] },
	{ key: 'enrollment.agreement', name: 'Sign the enrollment agreement', stage: 'applying', audience: 'Enrolling family', trigger: 'A child’s enrollment opens and an enrollment agreement form exists',
		subject: 'Enrollment agreement for {{child}}', body: 'Hello {{name}},\n\nPlease review and sign the {{year}} enrollment agreement for {{child}}. Signing it confirms the place.\n\n{{link}}', vars: [NAME, v('child', 'Evelyn', 'Child’s first name'), v('year', '2027–28', 'School year'), v('link', 'https://portal.trinityclassical.academy/g/forms/…', 'That child’s agreement')] },
	{ key: 'enrollment.enrolled', name: 'Enrolled', stage: 'applying', audience: 'Enrolling family', trigger: 'A child is enrolled (agreement signed, or staff mark them enrolled)',
		subject: '{{child}} is enrolled for {{year}}', body: 'Hello {{name}},\n\n{{child}} is enrolled at Trinity Classical Academy for {{year}}. Welcome! Watch the portal for forms and dates before the first day.\n\n{{link}}', vars: [NAME, v('child', 'Evelyn', 'Child’s first name'), v('year', '2027–28', 'School year'), v('link', 'https://portal.trinityclassical.academy', 'Portal')] },
	{ key: 'enrollment.waitlisted', name: 'Waitlisted', stage: 'applying', audience: 'Applying family', trigger: 'Staff waitlist a child because a grade is full',
		subject: '{{child}} is on our waitlist', body: "Hello {{name}},\n\n{{grade}} is full for {{year}}, so {{child}} is on our waitlist. We'll write as soon as a place opens. If your plans change, just reply to this email.", vars: [NAME, v('child', 'Sam', 'Child’s first name'), v('grade', 'Grade 3', 'The grade'), v('year', '2027–28', 'School year')] },
	{ key: 'interview.cancelled', name: 'Family cancelled an interview', stage: 'applying', audience: 'Applying family', trigger: 'A family cancels their interview time',
		subject: 'Your Trinity interview was cancelled', body: 'Hello {{name}},\n\nYour interview {{when}} is cancelled. You can choose another time on the Apply page:\n\n{{link}}', vars: [NAME, v('when', 'on Thursday, December 3, 4:00 PM–4:45 PM', 'When it was'), v('link', 'https://portal.trinityclassical.academy/applications', 'Apply page')] },
	{ key: 'interview.school-cancelled', name: 'School cancelled an interview time', stage: 'applying', audience: 'Booked family', trigger: 'Staff delete or skip an upcoming interview time someone booked',
		subject: 'Your Trinity interview time was cancelled', body: 'Hello {{name}},\n\nThe school cancelled your interview on {{when}}. We’re sorry for the change. Please choose another time on the Apply page:\n\n{{link}}', vars: [NAME, WHEN, v('link', 'https://portal.trinityclassical.academy/applications', 'Apply page')] },
	{ key: 'interview.changed', name: 'School changed an interview time', stage: 'applying', audience: 'Booked family', trigger: 'Staff change the date, time or place of an upcoming interview someone booked',
		subject: 'Your Trinity interview has changed', body: 'Hello {{name}},\n\nThe school changed your interview. It is now on {{when}}.\n{{campus}}\n\nIf the new time doesn’t work, you can change or cancel it on the Apply page:\n\n{{link}}', vars: [NAME, WHEN, CAMPUS, v('link', 'https://portal.trinityclassical.academy/applications', 'Apply page')] },
	{ key: 'interview.booked', name: 'Interview booked', stage: 'applying', audience: 'Applying family', trigger: 'A family books an interview time',
		subject: 'Your Trinity interview time', body: 'Hello {{name}},\n\nYour interview with Trinity Classical Academy is on {{when}}.\n{{campus}}\n\nYou can change or cancel it on the Apply page:\n\n{{link}}', vars: [NAME, v('when', 'Thursday, December 3, 2026, 4:00 PM–4:45 PM', 'Date and time'), CAMPUS, v('link', 'https://portal.trinityclassical.academy/applications', 'Apply page')] },
	{ key: 'announcement', name: 'Announcement', stage: 'enrolled', audience: 'Enrolled families', trigger: 'Staff publish an announcement with “Email it” on', authored: true,
		subject: '{{title}}', body: 'Dear Trinity families,\n\n{{body}}\n\n{{signoff}}\n{{signer}}', vars: [v('title', 'Friday recitation and chapel', 'Written by staff'), v('body', 'We look forward to learning together. Please check the family calendar for upcoming dates.', 'Written by staff'), v('signoff', 'Warmly,', 'Closing line, set on each letter'), v('signer', 'Trinity Classical Academy', 'Who signs it, set on each letter')] },
	{ key: 'document.new', name: 'New document', stage: 'enrolled', audience: 'Families and staff who can see it (never the public)', trigger: 'An admin publishes a document (written or uploaded) with “Email families” or “Email staff” ticked. Off by default; nothing else sends it.',
		subject: 'New document: {{title}}', body: '{{title}} is in your TCA Portal documents.\n\n{{link}}', vars: [v('title', 'Winter newsletter', 'Document title'), v('link', 'https://portal.trinityclassical.academy/documents/student-handbook', 'The document')] },
	{ key: 'form.reminder', name: 'Form reminder', stage: 'enrolled', audience: 'Families who haven’t submitted', trigger: 'Staff press Remind on a form',
		subject: 'Form still needed: {{title}}', body: 'Please finish {{title}}{{due}}. It takes a few minutes:\n\n{{link}}', vars: [v('title', 'Photo permission', 'Form title'), v('due', ' by December 4, 2026', 'Due date (blank when none)'), v('link', 'https://portal.trinityclassical.academy/g/forms/…', 'That family’s form')] },
	{ key: 'message.to-family', name: 'New message from school', stage: 'classroom', audience: 'Family', trigger: 'A teacher or the office writes in a student’s conversation',
		subject: 'New message about {{child}}', body: '{{from}} wrote:\n\n{{body}}\n\nReply in the TCA Portal:\n\n{{link}}', vars: [v('from', 'Claire Bennett', 'Who wrote'), v('child', 'Oliver', 'Student’s first name'), v('body', 'Oliver did a wonderful job on his recitation today!', 'The message'), v('link', 'https://portal.trinityclassical.academy/g/messages', 'The conversation')] },
	{ key: 'message.to-class', name: 'Note to the class', stage: 'classroom', audience: 'Every family in a class', trigger: 'A teacher writes to their whole class',
		subject: '{{from}} to {{class}} families', body: '{{from}} wrote to {{class}} families:\n\n{{body}}\n\nReply privately in the TCA Portal:\n\n{{link}}', vars: [v('from', 'Claire Bennett', 'Who wrote'), v('class', '3rd Grade', 'The class'), v('body', 'Please send a coat with your student tomorrow; we are walking to the library.', 'The message'), v('link', 'https://portal.trinityclassical.academy/g/messages', 'The family’s conversation')] },
	{ key: 'message.to-school', name: 'New message from a family', stage: 'classroom', audience: 'Homeroom teacher', trigger: 'A family writes in their student’s conversation',
		subject: 'Message from {{from}} about {{child}}', body: '{{from}} wrote:\n\n{{body}}\n\nReply in the TCA Portal:\n\n{{link}}', vars: [v('from', 'Rachel Brooks', 'Who wrote'), v('child', 'Oliver', 'Student’s first name'), v('body', 'Oliver has a dentist appointment Thursday at 1.', 'The message'), v('link', 'https://portal.trinityclassical.academy/staff/messages', 'The conversation')] },
	{ key: 'message.direct', name: 'Direct message', stage: 'classroom', audience: 'The person or family written to', trigger: 'Someone writes to them directly in Messages',
		subject: 'Message from {{from}}', body: '{{from}} wrote:\n\n{{body}}\n\nReply in the TCA Portal:\n\n{{link}}', vars: [v('from', 'Anna Lee', 'Who wrote'), v('body', 'Could we meet Thursday after pickup?', 'The message'), v('link', 'https://portal.trinityclassical.academy/staff/messages', 'The conversation')] },
	{ key: 'message.group', name: 'Group message', stage: 'classroom', audience: 'Each member of the group but the writer', trigger: 'Someone writes in a group they’re in (All staff, a grade team, a custom group)',
		subject: '{{group}}: {{from}}', body: '{{from}} wrote to {{group}}:\n\n{{body}}\n\nReply in the TCA Portal:\n\n{{link}}', vars: [v('group', 'Ed Council', 'The group'), v('from', 'Anna Lee', 'Who wrote'), v('body', 'Agenda for Tuesday is attached to the calendar item.', 'The message'), v('link', 'https://portal.trinityclassical.academy/staff/messages', 'The conversation')] },
	{ key: 'attendance.reported', name: 'Absence reported', stage: 'classroom', audience: 'Homeroom teacher and office', trigger: 'A family reports an absence or late arrival',
		subject: '{{child}} {{kind}} on {{day}}', body: '{{child}} {{kind}} on {{day}}.\n\n{{note}}\n\nIt’s already on the attendance sheet:\n\n{{link}}', vars: [v('child', 'Oliver Brooks', 'Student'), v('kind', 'will be absent', 'Absent or late'), v('day', '2026-12-03', 'The day'), v('note', 'Dentist appointment.', 'Family’s note (may be blank)'), v('link', 'https://portal.trinityclassical.academy/staff/attendance', 'Attendance')] },
	{ key: 'classroom.missing', name: 'Missing work', stage: 'classroom', audience: 'Family', trigger: 'A teacher marks an assignment missing',
		subject: '{{child}} is missing {{title}}', body: 'Hello,\n\n{{child}} hasn’t turned in “{{title}}” for {{subject}}, due {{due}}. It counts as a zero until it comes in.\n\n{{link}}', vars: [v('child', 'Oliver', 'Student’s first name'), v('title', 'Practice set 12', 'Assignment'), v('subject', 'Math', 'Subject'), v('due', 'Tuesday, November 24', 'Due date'), v('link', 'https://portal.trinityclassical.academy/g/students/…', 'Grades')] },
	{ key: 'classroom.low-grade', name: 'Grade below C-', stage: 'classroom', audience: 'Family', trigger: 'A student’s grade in a subject falls below C- for the quarter (once per subject and quarter)',
		subject: '{{child}}’s {{subject}} grade', body: 'Hello,\n\n{{child}}’s {{subject}} grade for {{term}} is {{grade}}. The teacher is glad to talk about how to help; reply in the portal anytime.\n\n{{link}}', vars: [v('child', 'Oliver', 'Student’s first name'), v('subject', 'Math', 'Subject'), v('grade', 'D+ (68.5%)', 'Current grade'), v('term', 'Quarter 2', 'The term'), v('link', 'https://portal.trinityclassical.academy/g/students/…', 'Grades')] },
	{ key: 'attendance.absent', name: 'Marked absent', stage: 'classroom', audience: 'Family', trigger: 'The teacher marks a student absent today and the family hadn’t reported it',
		subject: '{{child}} was marked absent today', body: 'Hello,\n\n{{child}} was marked absent at school today. If that’s expected, no need to do anything. If it’s a surprise, please let the school know right away:\n\n{{link}}', vars: [v('child', 'Oliver', 'Student’s first name'), v('link', 'https://portal.trinityclassical.academy/g/messages', 'Message the teacher')] },
	{ key: 'attendance.corrected', name: 'Absence corrected', stage: 'classroom', audience: 'Family', trigger: 'The teacher changes a same-day absence the family was already emailed about',
		subject: 'Correction: {{child}} is marked {{status}} today', body: 'Hello,\n\nEarlier you got an email that {{child}} was marked absent today. That was corrected: {{child}} is marked {{status}}. Sorry for the worry.', vars: [v('child', 'Oliver', 'Student’s first name'), v('status', 'present', 'What they are marked now')] },
	{ key: 'reportcard.released', name: 'Report card ready', stage: 'classroom', audience: 'Family (one email for all their children)', trigger: 'Staff release a class’s report cards for a quarter',
		subject: '{{term}} {{cards}}', body: 'Hello,\n\nThe {{term}} {{cards}} {{verb}} ready in the TCA Portal.\n\n{{link}}', vars: [v('term', 'Quarter 1', 'The term'), v('cards', 'report card for Oliver', '“report card for Oliver” or “report cards for Amelia and Oliver”'), v('verb', 'is', 'is or are'), v('link', 'https://portal.trinityclassical.academy/g/students/…', 'The report card')] },
	{ key: 'reportcard.updated', name: 'Report card updated', stage: 'classroom', audience: 'Family', trigger: 'Staff release report cards again after changing one already released',
		subject: 'Updated: {{term}} {{cards}}', body: 'Hello,\n\nThe school updated the {{term}} {{cards}}. The new version is in the TCA Portal.\n\n{{link}}', vars: [v('term', 'Quarter 1', 'The term'), v('cards', 'report card for Oliver', '“report card for Oliver” or “report cards for Amelia and Oliver”'), v('link', 'https://portal.trinityclassical.academy/g/students/…', 'The report card')] },
	{ key: 'reenrollment.open', name: 'Re-enrollment is open', stage: 'reenrollment', audience: 'Families with a child enrolled now', trigger: 'Staff open re-enrollment',
		subject: 'Re-enrollment for {{year}} is open', body: 'Hello,\n\nRe-enrollment for the {{year}} school year is open. Please let us know by {{deadline}} whether {{children}} will be returning.\n\nIt takes a minute in the TCA Portal: {{link}}',
		vars: [v('year', '2027–28', 'Next school year'), v('deadline', 'February 15', 'Answer-by date'), v('children', 'Amelia and Oliver', 'First names'), v('link', 'https://portal.trinityclassical.academy/g/students', 'Students page')] },
	{ key: 'reenrollment.reminder', name: 'Re-enrollment reminder', stage: 'reenrollment', audience: 'Families who haven’t answered', trigger: 'Staff press Remind on Re-enrollment',
		subject: 'Reminder: is {{children}} returning for {{year}}?', body: "Hello,\n\nWe haven't heard yet whether {{children}} will be returning for {{year}}. {{deadline}}\n\n{{link}}",
		vars: [v('children', 'Amelia and Oliver', 'First names'), v('year', '2027–28', 'Next school year'), v('deadline', 'Please let us know by February 15.', 'Deadline sentence (blank when none)'), v('link', 'https://portal.trinityclassical.academy/g/students', 'Students page')] },
	{ key: 'access.granted', name: 'Access added', stage: 'staff', audience: 'Staff, admins, developers', trigger: 'An admin adds or grants access on People',
		subject: '{{roles}} access on TCA Portal', body: '{{roles}} access was added to your TCA Portal account. {{signin}}\n\n{{link}}', vars: [v('roles', 'Teacher', 'What was added'), v('signin', 'Sign in to see it in the sidebar.', 'Sign-in hint'), v('link', 'https://portal.trinityclassical.academy', 'Portal address')] },
];

// Written to the school's own people, not to a family.
const TO_SCHOOL = ['message.to-school', 'attendance.reported'];
/**
 * Emails that count as the school contacting a family (contact-status.ts). Left out: account mail
 * (sign-up and reset links, codes, password notices), staff access and alerts, and test sends.
 */
export const OUTREACH_TEMPLATES: string[] = [
	...EMAILS.filter((item) => item.stage !== 'account' && item.stage !== 'staff' && !TO_SCHOOL.includes(item.key)).map((item) => item.key),
	'tour.booked-legacy',
];

export const emailTemplate = (key: string) => EMAILS.find((item) => item.key === key);

export type EmailOverride = { subject?: string; body?: string; updatedAt: string; updatedBy: string };
const OVERRIDES = 'email_overrides';

export async function emailOverrides(): Promise<Record<string, EmailOverride>> {
	await dbReady();
	const [row] = await db()`select value from settings where key = ${OVERRIDES}`;
	return (row?.value as Record<string, EmailOverride>) ?? {};
}

/** Fill {{placeholders}}; unknown ones are left visible so a typo shows in the preview. */
export function fillTemplate(template: string, vars: Record<string, string | number | undefined>): string {
	return template.replace(/\{\{\s*([a-z]+)\s*\}\}/gi, (match, name: string) => name in vars ? String(vars[name] ?? '') : match)
		.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** The subject and text for one email, using any saved edits. */
export async function renderEmail(key: string, vars: Record<string, string | number | undefined>, overrides?: Record<string, EmailOverride>): Promise<{ subject: string; text: string; html: string }> {
	const template = emailTemplate(key);
	if (!template) throw new Error(`Unknown email: ${key}`);
	const edit = (overrides ?? await emailOverrides())[key];
	const subject = fillTemplate(edit?.subject ?? template.subject, vars).replace(/\s+/g, ' ');
	const text = `${fillTemplate(edit?.body ?? template.body, vars)}\n`;
	const letter = template.authored ? { title: String(vars.title ?? subject), body: String(vars.body ?? ''), html: vars.bodyHtml ? String(vars.bodyHtml) : undefined, signOff: String(vars.signoff ?? ''), signedBy: String(vars.signer ?? '') } : undefined;
	return { subject, text, html: emailHtml({ subject, text, letter, origin: portalOrigin() }) };
}

// Automatic alerts a teacher triggers just by saving the gradebook or attendance. They start
// off so no family is emailed by surprise; turn them on in Developer → Emails.
export const OFF_BY_DEFAULT = ['classroom.missing', 'classroom.low-grade', 'attendance.absent'];
const SWITCHES = 'email_switches';

/** Which emails are turned on (true) or off (false); anything unset uses its default. */
export async function emailSwitches(): Promise<Record<string, boolean>> {
	await dbReady();
	const [row] = await db()`select value from settings where key = ${SWITCHES}`;
	return (row?.value as Record<string, boolean>) ?? {};
}
export async function emailEnabled(key: string, switches?: Record<string, boolean>): Promise<boolean> {
	const value = (switches ?? await emailSwitches())[key];
	return value ?? !OFF_BY_DEFAULT.includes(key);
}
export async function setEmailEnabled(key: string, on: boolean): Promise<void> {
	await dbReady();
	if (!emailTemplate(key)) return;
	const all = await emailSwitches();
	all[key] = on;
	await db()`insert into settings (key, value) values (${SWITCHES}, ${db().json(all)}) on conflict (key) do update set value = excluded.value`;
}

/**
 * Render and send one catalog email, unless it's turned off (logged either way, with the copy
 * it would have sent). `test` (Developer → Emails "Send me a test") logs it as `test:<key>`
 * so tests don't count as real sends of that email.
 */
export async function sendTemplate(key: string, to: string, vars: Record<string, string | number | undefined>, replyTo?: string, options: { test?: boolean } = {}): Promise<EmailResult> {
	const rendered = await renderEmail(key, vars);
	const template = options.test ? `${TEST_PREFIX}${key}` : key;
	if (!(await emailEnabled(key))) {
		await recordEmail({ template, to, subject: rendered.subject, delivered: false, reason: 'turned-off', text: rendered.text, html: rendered.html });
		return { delivered: false, reason: 'turned-off' };
	}
	return sendEmail({ to, ...rendered, ...(replyTo ? { replyTo } : {}), template });
}

export type EmailLogRow = { at: string; template: string; recipient: string; subject: string; delivered: boolean; reason: string };
/** The most recent send attempts, newest first. */
export async function recentEmails(limit = 100): Promise<EmailLogRow[]> {
	await dbReady();
	const rows = await db()`select at, template, recipient, subject, delivered, reason from email_log order by at desc limit ${limit}`;
	return rows.map((row) => ({ at: new Date(row.at).toISOString(), template: String(row.template), recipient: String(row.recipient), subject: String(row.subject), delivered: Boolean(row.delivered), reason: String(row.reason) }));
}

/** Save edited copy for one email (an empty field keeps the default). */
export async function saveEmailOverride(key: string, input: { subject: string; body: string }, by: string): Promise<{ ok: true } | { ok: false; error: string }> {
	await dbReady();
	const template = emailTemplate(key);
	if (!template) return { ok: false, error: 'Unknown email.' };
	const subject = input.subject.trim(), body = input.body.replace(/\r\n/g, '\n').trim();
	if (!subject || !body) return { ok: false, error: 'Subject and body can’t be empty.' };
	const known = new Set(template.vars.map((item) => item.name));
	const unknown = [...`${subject}\n${body}`.matchAll(/\{\{\s*([a-z]+)\s*\}\}/gi)].map((match) => match[1]).filter((name) => !known.has(name));
	if (unknown.length) return { ok: false, error: `Unknown placeholder: {{${unknown[0]}}}. Use one of the listed placeholders.` };
	const all = await emailOverrides();
	all[key] = { ...(subject !== template.subject ? { subject } : {}), ...(body !== template.body ? { body } : {}), updatedAt: new Date().toISOString(), updatedBy: by };
	if (!all[key].subject && !all[key].body) delete all[key];
	await db()`insert into settings (key, value) values (${OVERRIDES}, ${db().json(all)}) on conflict (key) do update set value = excluded.value`;
	return { ok: true };
}

export async function resetEmailOverride(key: string): Promise<void> {
	await dbReady();
	const all = await emailOverrides();
	delete all[key];
	await db()`insert into settings (key, value) values (${OVERRIDES}, ${db().json(all)}) on conflict (key) do update set value = excluded.value`;
}

export const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const SERIF = "Georgia,'Times New Roman',serif";
export const SANS = "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";

/** Plain text to email-safe HTML paragraphs: a paragraph that's only a link becomes a button. */
function paragraphsHtml(text: string): string {
	return text.trim().split(/\n{2,}/).map((paragraph) => {
		const only = paragraph.trim();
		if (/^https?:\/\/\S+$/.test(only)) {
			return `<p style="margin:24px 0"><a href="${escapeHtml(only)}" style="display:inline-block;background:#276d33;color:#ffffff;text-decoration:none;font:600 15px/1 ${SANS};padding:13px 22px;border-radius:999px">Open in the TCA Portal</a></p>`;
		}
		const linked = escapeHtml(paragraph).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#276d33">$1</a>').replace(/\n/g, '<br>');
		return `<p style="margin:0 0 16px">${linked}</p>`;
	}).join('');
}

/**
 * The branded HTML version of an email: emblem and name, the message on a
 * white card, and a short footer. Announcements read as a letter (title,
 * greeting, sign-off). Plain text always goes alongside it.
 */
export function emailHtml(input: { subject: string; text: string; letter?: { title: string; body: string; html?: string; signOff?: string; signedBy?: string }; contentHtml?: string; origin: string }): string {
	const logo = `${input.origin}/assets/img/emblem-green.png`;
	const content = input.letter
		? `<h1 style="margin:0 0 20px;font:400 28px/1.25 ${SERIF};color:#1a1a18">${escapeHtml(input.letter.title)}</h1>
			<p style="margin:0 0 16px;font:400 17px/1.65 ${SERIF}">Dear Trinity families,</p>
			<div style="font:400 17px/1.65 ${SERIF};color:#2b2b27">${input.letter.html ? richTextEmailHtml(input.letter.html, `400 17px/1.65 ${SERIF}`) : paragraphsHtml(input.letter.body)}</div>
			<p style="margin:28px 0 4px;font:400 17px/1.5 ${SERIF}">${escapeHtml(input.letter.signOff || 'Warmly,')}</p>
			<p style="margin:0;font:400 19px/1.4 ${SERIF};color:#1d5527">${escapeHtml(input.letter.signedBy || 'Trinity Classical Academy').replace(/\n/g, '<br>')}</p>`
		: `<div style="font:400 16px/1.6 ${SANS};color:#2b2b27">${input.contentHtml ?? paragraphsHtml(input.text)}</div>`;
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(input.subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f2ea">
<span style="display:none;max-height:0;overflow:hidden">${escapeHtml(input.text.replace(/\s+/g, ' ').slice(0, 120))}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f2ea"><tr><td align="center" style="padding:28px 12px">
	<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
		<tr><td style="padding:0 4px 18px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>
			<td style="vertical-align:middle;padding-right:10px"><img src="${logo}" width="32" height="32" alt="" style="display:block"></td>
			<td style="vertical-align:middle;font:600 12px/1 ${SANS};letter-spacing:.14em;text-transform:uppercase;color:#1d5527">Trinity Classical Academy</td>
		</tr></table></td></tr>
		<tr><td style="background:#ffffff;border:1px solid #e3e0d6;border-radius:8px;padding:${input.letter ? '36px 40px' : '28px 32px'}">${content}</td></tr>
		<tr><td style="padding:18px 4px 0;font:400 12px/1.6 ${SANS};color:#7a7a72">Trinity Classical Academy · 7160 Cahaba Valley Rd., Birmingham, AL 35242<br><a href="${input.origin}" style="color:#7a7a72">TCA Portal</a></td></tr>
	</table>
</td></tr></table>
</body></html>`;
}
