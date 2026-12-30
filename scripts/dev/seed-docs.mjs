import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertLocalDev, isLocalDev } from '../../packages/school/src/dev/local-guard.ts';
import { fixtureId } from './seed-rich.mjs';

/**
 * Local school-document fixtures (numbered versions, no school-year coupling):
 * - Family Handbook: v1 archived ("2025–26 School Year", its reader's Previous years), v2 published
 *   with the optional label "2026–27 School Year",
 *   v3 draft (no label) with edits and anchored comment threads
 * - Field Trip Policy & Guidelines: v1 published, a small v2 draft
 * - Staff Procedures: staff-only, v1 published
 * Written as sections (the old shape), then converted to one body per version by convertSectionDocs,
 * the same conversion real data goes through. Replaces only document rows. Runs inside seedRich, or
 * alone: node scripts/dev/seed-docs.mjs
 */
const HANDBOOK = [
  ['mission-and-philosophy', 'Mission & Philosophy', `Trinity Classical Academy exists to help families raise children who love what is true, good and beautiful, and who see all of it as belonging to Christ.

We teach in the classical tradition. In the early grades students gather the grammar of each subject through songs, chants and recitation. In the middle grades they learn to reason and argue well. In the upper grades they learn to speak and write with wisdom and grace.

# What we hold to
- **Christ at the center.** Every subject is taught as part of one world made by one God.
- **Parents first.** Parents are responsible for their children's education; the school comes alongside them.
- **Virtue alongside knowledge.** We want students to become good, not only clever.`],
  ['attendance-and-schedule', 'Attendance & Schedule', `School runs Monday through Thursday. Doors open at **7:45 am** and morning assembly begins at **8:00 am**. Dismissal is at **3:00 pm**.

# Absences
Please let the office know by 8:30 am if your student will be absent. Use the portal (Messages) or call the office.

1. Up to 10 absences per semester are excused with a parent note.
2. More than 10 absences in a semester need a conversation with the headmaster.
3. Planned absences (family trips) should be shared with the office at least one week ahead.

# Tardiness
Students who arrive after 8:00 am sign in at the office. Three tardies count as one absence.`],
  ['uniform-and-dress-code', 'Uniform & Dress Code', `Uniforms help students focus on learning and remind them that they represent the school.

# Everyday uniform
- Navy or khaki pants, shorts or skirts (skirts and shorts no shorter than 2 inches above the knee)
- White or light blue collared shirt with the school crest
- Black or brown shoes with closed toes

# Chapel dress
On chapel days boys wear a tie and girls wear the plaid jumper or skirt.

> If cost is a burden, please talk with the office. We keep a gently used uniform closet.`],
  ['communication', 'Communication', `We want families to hear from us clearly and often.

- **Announcements** arrive in the portal and by email each week.
- **Messages** in the portal reach your child's teacher directly. Teachers reply within two school days.
- **The calendar** in the portal lists every event, early dismissal and holiday.

Please bring concerns first to the person closest to them (usually the teacher), then to the headmaster if it isn't resolved.`],
  ['character-and-discipline', 'Character & Discipline', `Discipline at Trinity aims at restoration, not just correction. Teachers address most matters in the classroom and let parents know the same day.

# Steps we follow
1. A private reminder from the teacher.
2. A note home and a short conversation with the student.
3. A meeting with parents and the headmaster.

Serious matters (dishonesty, bullying, disrespect toward adults) go directly to the headmaster.`],
  ['health-and-safety', 'Health & Safety', `Keep students home if they have a fever over 100.0°F, vomiting or diarrhea in the last 24 hours, or a contagious condition.

# Medication
All medication, including over-the-counter medicine, is kept in the office with a signed medication form. Students may carry inhalers and epinephrine with a doctor's note.

# Drills
We practice fire, severe weather and lockdown drills each semester. Visitors sign in at the office and wear a visitor badge.`],
];
const HANDBOOK_DRAFT = {
  'attendance-and-schedule': (body) => body.replace('Doors open at **7:45 am**', 'Doors open at **7:30 am**').replace('Three tardies count as one absence.', 'Three tardies in a quarter count as one absence.'),
  'uniform-and-dress-code': (body) => body.replace('White or light blue collared shirt', 'White, light blue or hunter green collared shirt'),
};
const HANDBOOK_NEW = ['technology-and-devices', 'Technology & Devices', `Phones and smart watches stay off and in backpacks from arrival to dismissal. Students who need to reach home use the office phone.

Grades 6–8 use school Chromebooks in class. They are not taken home.`];

const FIELD_TRIPS = [
  ['purpose', 'Purpose', `Field trips extend what students learn in the classroom. Each trip ties to the curriculum and is approved by the headmaster at least four weeks ahead.`],
  ['permission', 'Permission & Forms', `A signed permission form is required for every student on every trip. Forms are sent through the portal (To do) at least two weeks before the trip.

Students without a signed form stay at school with a supervising teacher.`],
  ['chaperones', 'Chaperones', `Chaperones must be approved volunteers with a current background check on file.

- Kindergarten through grade 2: one adult for every 4 students
- Grades 3 through 5: one adult for every 6 students
- Grades 6 through 8: one adult for every 8 students

Chaperones may not bring siblings or other children.`],
  ['transportation', 'Transportation', `Students travel by chartered bus or in approved parent vehicles. Drivers must be 21 or older and show proof of insurance to the office. Every student rides in an age-appropriate car seat or booster.`],
  ['costs', 'Costs', `Trip fees are listed on the permission form and billed to the family account. No student is kept from a trip because of cost; contact the office in confidence.`],
];
const FIELD_TRIPS_DRAFT = {
  chaperones: (body) => body.replace('Kindergarten through grade 2: one adult for every 4 students', 'Kindergarten through grade 2: one adult for every 3 students'),
};

const STAFF = [
  ['arrival-and-duty', 'Arrival & Duty', `Teachers arrive by 7:30 am. Morning duty follows the posted rotation; trade shifts only with the office's approval.`],
  ['absences', 'Staff Absences', `Report an absence to the headmaster by 6:00 am and leave sub plans in the shared drive. Plans include the day's schedule, seating chart and any allergies.`],
  ['parent-communication', 'Parent Communication', `Reply to parent messages within two school days. Copy the headmaster on any message about discipline, health or grades below a C.`],
];

export async function seedSchoolDocs(sql) {
  assertLocalDev();
  const { docPlainText, quoteIndexes, convertSectionDocs } = await import('@tca/school');
  const at = (daysAgo) => new Date(Date.now() - daysAgo * 86400000);
  await sql`delete from documents`;
  const make = async (slug, title, description, audience) => {
    const id = fixtureId(`doc-${slug}`);
    await sql`insert into documents (id, slug, title, description, audience, created_at, updated_at) values (${id}, ${slug}, ${title}, ${description}, ${audience}, ${at(150)}, ${at(3)})`;
    return id;
  };
  const version = async (docId, key, number, status, from, label = '') => {
    const id = fixtureId(`version-${key}`);
    const published = { published: at(120), archived: at(300) }[status] ?? null;
    await sql`insert into document_versions (id, document_id, version_number, label, status, created_from_version_id, published_at, published_by, created_at)
      values (${id}, ${docId}, ${number}, ${label}, ${status}, ${from ?? null}, ${published}, ${published ? 'admin@example.com' : ''}, ${at(status === 'draft' ? 12 : status === 'archived' ? 320 : 140)})`;
    return id;
  };
  const sections = async (versionId, key, list, edits = {}, extra = []) => {
    const all = [...list, ...extra];
    for (const [index, [slug, title, body]] of all.entries()) {
      await sql`insert into document_sections (id, version_id, slug, title, sort_order, body_markdown, updated_by, updated_at)
        values (${fixtureId(`section-${key}-${slug}`)}, ${versionId}, ${slug}, ${title}, ${index + 1}, ${(edits[slug] ?? ((value) => value))(body)}, 'admin@example.com', ${at(edits[slug] ? 3 : 12)})`;
    }
    return Object.fromEntries(all.map(([slug, , body]) => [slug, (edits[slug] ?? ((value) => value))(body)]));
  };
  const staff = { name: 'Claire Bennett', email: 'staff@example.com' }, admin = { name: 'Morgan Ellis', email: 'admin@example.com' };
  const comment = async (key, sectionKey, bodies, slug, who, body, { parent, quote = '', occurrence = 0, status = 'open', daysAgo = 5 } = {}) => {
    if (quote) {
      const found = quoteIndexes(docPlainText(bodies[slug]), quote);
      if (found.length <= occurrence) throw new Error(`Seed quote not found: ${quote}`);
    }
    await sql`insert into document_comments (id, section_id, parent_id, author_name, author_email, body, quote, quote_occurrence, status, resolved_by, resolved_at, created_at)
      values (${fixtureId(`comment-${key}`)}, ${fixtureId(`section-${sectionKey}-${slug}`)}, ${parent ? fixtureId(`comment-${parent}`) : null}, ${who.name}, ${who.email}, ${body}, ${quote},
        ${quote ? occurrence : null}, ${status}, ${status === 'resolved' ? admin.email : ''}, ${status === 'resolved' ? at(daysAgo - 1) : null}, ${at(daysAgo)})`;
  };

  // 1. Family Handbook
  const handbook = await make('family-handbook', 'Family Handbook', 'Policies and expectations for Trinity families.', 'families');
  const hb1 = await version(handbook, 'handbook-v1', 1, 'archived', null, '2025–26 School Year');
  const hb2 = await version(handbook, 'handbook-v2', 2, 'published', hb1, '2026–27 School Year');
  const hb3 = await version(handbook, 'handbook-v3', 3, 'draft', hb2);
  await sections(hb1, 'handbook-v1', HANDBOOK.slice(0, 5));
  await sections(hb2, 'handbook-v2', HANDBOOK);
  const hb = await sections(hb3, 'handbook-v3', HANDBOOK, HANDBOOK_DRAFT, [HANDBOOK_NEW]);
  const c = (key, slug, who, body, options) => comment(key, 'handbook-v3', hb, slug, who, body, options);
  await c('arrival', 'attendance-and-schedule', staff, 'If doors open at 7:30, who covers 7:30–7:45? We should name the teacher on duty or keep 7:45.', { quote: 'Doors open at 7:30 am', daysAgo: 4 });
  await c('arrival-reply', 'attendance-and-schedule', admin, 'Good catch. I’ll ask the board about a morning duty rotation before we publish.', { parent: 'arrival', daysAgo: 3 });
  await c('office-call', 'attendance-and-schedule', staff, 'Families also text the front desk. Should we say “call or text the office”?', { quote: 'the office', occurrence: 1, daysAgo: 3 });
  await c('green', 'uniform-and-dress-code', staff, 'Is the hunter green shirt in the uniform shop yet? Families will ask right away.', { quote: 'hunter green collared shirt', daysAgo: 2 });
  await c('green-reply', 'uniform-and-dress-code', admin, 'Shop says March. I’ll add “available spring 2027” before publishing.', { parent: 'green', daysAgo: 1 });
  await c('reply-time', 'communication', staff, 'Should this be one school day for messages about a sick child?', { quote: 'Teachers reply within two school days.', status: 'resolved', daysAgo: 6 });
  await c('reply-time-reply', 'communication', admin, 'Sick-child messages go to the office, not the teacher. Leaving two days as written.', { parent: 'reply-time', daysAgo: 5 });

  // 2. Field Trip Policy & Guidelines
  const trips = await make('field-trip-policy', 'Field Trip Policy & Guidelines', 'Permission, chaperones and transportation for school trips.', 'families');
  const ft1 = await version(trips, 'trips-v1', 1, 'published');
  const ft2 = await version(trips, 'trips-v2', 2, 'draft', ft1);
  await sections(ft1, 'trips-v1', FIELD_TRIPS);
  const ft = await sections(ft2, 'trips-v2', FIELD_TRIPS, FIELD_TRIPS_DRAFT);
  await comment('ratio', 'trips-v2', ft, 'chaperones', staff, 'Is 1:3 workable for the zoo trip? We have 14 kindergartners.', { quote: 'one adult for every 3 students', daysAgo: 2 });

  // 3. Staff Procedures (staff only)
  const procedures = await make('staff-procedures', 'Staff Procedures', 'Daily procedures for teachers and staff.', 'staff');
  const sp1 = await version(procedures, 'staff-v1', 1, 'published');
  await sections(sp1, 'staff-v1', STAFF);
  await convertSectionDocs(sql);
  return { handbook, trips, procedures };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  for (const [key, value] of Object.entries(parseEnv(readFileSync(resolve(root, '.env.dev.example'), 'utf8')))) process.env[key] ??= value;
  try {
    assertLocalDev(); // Before any DB import or connection.
    const url = new URL(process.env.DATABASE_URL);
    if (url.port !== '55440' || url.pathname !== '/tca_dev') throw new Error('Local dev refused: seed-docs needs the tca_dev database on port 55440.');
    const { db, dbReady } = await import('@tca/school');
    await dbReady();
    await db().begin((tx) => seedSchoolDocs(tx));
    console.info('[dev] Seeded school documents (Family Handbook, Field Trip Policy, Staff Procedures).');
  } catch (error) {
    console.error(error.message.startsWith('Local dev refused:') || error.message.startsWith('Seed quote') ? error.message : `[dev] Document seed failed (${error.code || error.name}); no connection details logged.`);
    process.exitCode = 1;
  } finally {
    if (isLocalDev()) { const { db } = await import('@tca/school'); await db().end(); }
  }
}
