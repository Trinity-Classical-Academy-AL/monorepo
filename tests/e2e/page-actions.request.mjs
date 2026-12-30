// Run against tests/e2e/preview.mjs after seed.mjs. These are existing wire contracts,
// including legacy action names, missing removal toasts, and HTTP-200 errors.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { db, dbReady, guardianForms, listAdminForms, getBannerDocument, writeSetting, schoolYearOf } from '@tca/school';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4441';
assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
await dbReady();
const expired = 'That request expired. Try again.';
const uuid = '[0-9a-f-]{36}';
const cleanup = [];
after(async () => { for (const fn of cleanup.reverse()) await fn(); await db().end(); });
function client(role = 'office') {
 const jar = new Map([['tca_family_session', seed.cookies[role]]]);
 return async (path, data, headers = {}) => {
  const response = await fetch(base + path, { method: data ? 'POST' : 'GET', redirect: 'manual', headers: { cookie: [...jar].map(([k,v])=>`${k}=${v}`).join('; '), ...headers }, ...(data ? {body: data instanceof FormData ? data : new URLSearchParams(data)} : {}) });
  for (const cookie of response.headers.getSetCookie()) { const [key,value] = cookie.split(';')[0].split('='); jar.set(key,value); }
  const html = await response.text(); const doc = parseHTML(html.includes('<html') ? html : `<html><body>${html}</body></html>`).document;
  return { status: response.status, location: response.headers.get('location'), html, doc, text: doc.body.textContent.replace(/\s+/g,' ').trim(), csrf: doc.querySelector('[name="csrf"]')?.value || jar.get('tca_csrf') };
 };
}
async function redirect(c, path, data, pattern, toast = '') {
 const result = await c(path, data);
 assert.equal(result.status, 302, result.html.slice(0, 300));
 if (pattern instanceof RegExp) assert.match(result.location, pattern); else assert.equal(result.location, pattern);
 const landing = await c(result.location); assert.equal(landing.status, 200);
 if (toast) assert.ok(landing.text.includes(toast), `missing ${toast}`);
 return result.location;
}
async function rejected(c, path, data, message = expired, field = '') {
 const result = await c(path, data); assert.equal(result.status, 200); assert.ok(result.text.includes(message), `missing ${message}`);
 if (field) assert.ok([...result.doc.querySelectorAll('.errm')].some(node => node.textContent.includes(field)));
 return result;
}

// Tours are calendar items now: /admin/calendar adds them, and an item's sheet confirms the delete.
test('tours: CSRF, field error/draft, save toast, confirmation and hard delete', async () => {
 const c = client(); const {csrf} = await c('/admin/calendar?new=2028-05-23&type=tour');
 await rejected(c, '/admin/calendar?new=2028-05-23&type=tour', {action:'save-tour', date:'2028-05-23'});
 const bad = await rejected(c, '/admin/calendar?new=2028-05-23&type=tour', {csrf, action:'save-tour', kind:'tour', date:'bad', start:'09:00', end:'10:00', capacity:'1'}, 'Choose a date.');
 assert.equal(bad.doc.querySelector('.ssheet input[name="date"]').getAttribute('value'), 'bad');
 await redirect(c, '/admin/calendar', {csrf, action:'save-tour', kind:'tour', repeats:'once', date:'2028-05-23', start:'09:00', end:'10:00', capacity:'1', unit:'families', published:'on'}, '/admin/calendar?m=2028-05&saved=1', 'Saved to the calendar.');
 const [slot] = await db()`select id from tour_slots where slot_date='2028-05-23' and start_time='09:00' and series_id is null`; assert.ok(slot);
 const id = slot.id; cleanup.push(()=>db()`delete from tour_slots where id=${id}`);
 const view = await c(`/admin/calendar?item=tour:${id}`); assert.equal(view.status, 200);
 const confirm = view.doc.querySelector('form#delete-item[data-confirm]'); assert.ok(confirm);
 assert.ok(view.doc.querySelector('button[form="delete-item"]'));
 assert.equal(confirm.querySelector('[name="action"]').getAttribute('value'), 'delete-tour');
 await redirect(c, '/admin/calendar', {csrf, action:'delete-tour', id, date:'2028-05-23'}, '/admin/calendar?m=2028-05&deleted=1', 'Removed from the calendar.');
 assert.equal((await db()`select id from tour_slots where id=${id}`).length,0);
});
test('events: plural validation copy, save toast and deletion with no toast', async () => {
 const c = client(); const {csrf} = await c('/admin/events');
 await rejected(c,'/admin/events',{title:'ignored'});
 await rejected(c,'/admin/events',{csrf, date:'05/23/2028'},'Fix 1 fields to save.','Add a title.');
 const loc = await redirect(c,'/admin/events',{csrf,title:'R1 event',date:'05/23/2028',rsvp:'on',website:'on'},new RegExp(`^/admin/events\\?saved=${uuid}$`),'R1 event saved and shown on the website.');
 const id = new URL(loc,base).searchParams.get('saved');
 const confirm = await c(`/admin/events?event=${id}&confirm=1`); assert.ok(confirm.doc.querySelector('[role="alertdialog"] [name="action"][value="delete"]'));
 await redirect(c,'/admin/events',{csrf,action:'delete',id},'/admin/events?removed=1');
 assert.equal((await db()`select id from events where id=${id}`).length,0);
});
test('documents: validation, multipart save, saved toast, legacy delete-doc action', async () => {
 // Save draft says so (it never said "published"), and the row is a draft.
 {
  const c=client(); const {csrf}=await c('/admin/documents?sheet=upload');
  const data=new FormData(); for(const [k,v] of Object.entries({csrf,title:'R1 draft document',category:'Letters',audience:'everyone',publish:'no'})) data.set(k,v);
  data.set('file',new File(['%PDF-1.4\n%%EOF'],'r1-draft.pdf',{type:'application/pdf'}));
  const loc=await redirect(c,'/admin/documents',data,new RegExp(`^/admin/documents\\?drafted=${uuid}$`),'Draft saved.');
  const id=new URL(loc,base).searchParams.get('drafted');
  assert.equal((await db()`select status from school_documents where id=${id}`)[0].status,'draft');
  await db()`delete from school_documents where id=${id}`;
 }
 // Write it here: a written draft opens in the editor; a missing title is a field error.
 {
  const c=client(); const {csrf}=await c('/admin/documents?sheet=write');
  await rejected(c,'/admin/documents?sheet=write',{csrf,action:'new-document',title:'',audience:'families'},'Give the document a title.');
  const loc=await redirect(c,'/admin/documents?sheet=write',{csrf,action:'new-document',title:'R1 written policy',audience:'staff'},/^\/staff\/documents\/r1-written-policy(-\d+)?\?edit=new#s-new$/);
  const slug=new URL(loc,base).pathname.split('/').pop();
  assert.equal((await db()`select audience from documents where slug=${slug}`)[0].audience,'staff');
  await db()`delete from documents where slug=${slug}`;
 }
 const c=client(); const {csrf}=await c('/admin/documents?sheet=upload');
 await rejected(c,'/admin/documents?sheet=upload',{title:'ignored'});
 await rejected(c,'/admin/documents?sheet=upload',{csrf},'Add a title.');
 const data=new FormData(); for(const [k,v] of Object.entries({csrf,title:'R1 document',audience:'everyone',publish:'yes'})) data.set(k,v);
 data.set('file',new File(['%PDF-1.4\n%%EOF'],'r1.pdf',{type:'application/pdf'}));
 const loc=await redirect(c,'/admin/documents',data,new RegExp(`^/admin/documents\\?saved=${uuid}$`),'Document published.');
 const id=new URL(loc,base).searchParams.get('saved');
 const confirm=await c(`/admin/documents?doc=${id}&confirm=1`); assert.ok(confirm.doc.querySelector('[role="alertdialog"] [value="delete-doc"]'));
 await redirect(c,'/admin/documents',{csrf,action:'delete-doc',id},'/admin/documents?removed=1');
 assert.equal((await db()`select id from school_documents where id=${id}`).length,0);
});
test('families: student/guardian validation, save toast, remove-student redirect', async () => {
 const c=client(); const path=`/admin/families/${seed.ada.id}`; const {csrf}=await c(path+'?sheet=student');
 await rejected(c,path,{action:'student'});
 await rejected(c,path,{csrf,action:'student'},'Enter a first and last name.');
 await rejected(c,path+'?sheet=guardian',{csrf,action:'guardian',email:'bad'},'Enter an email address like name@example.com.');
 const loc=await redirect(c,path,{csrf,action:'student',first:'R1',last:'Student',grade:'3'},new RegExp(`^${path}\\?saved=${uuid}$`),'Student saved.');
 const id=new URL(loc,base).searchParams.get('saved');
 await redirect(c,path,{csrf,action:'remove-student',id},path);
 assert.equal((await db()`select id from students where id=${id}`).length,0);
});
test('staff & access: add by email (validation, toast), toggle access per person', async () => {
 const c=client(); const {csrf}=await c('/admin/people');
 await rejected(c,'/admin/people',{});
 await rejected(c,'/admin/people',{csrf,action:'add',email:'bad',roles:'staff'},'Enter an email address like name@example.com.');
 const email=`r1-${randomUUID()}@trinityclassical.academy`;
 cleanup.push(()=>db()`delete from families where email=${email}`);
 await redirect(c,'/admin/people',{csrf,action:'add',email,roles:'staff'},`/admin/people?added=${encodeURIComponent(email)}`,`Access added for ${email}. We emailed them.`);
 assert.deepEqual((await db()`select roles from family_emails where email=${email}`)[0].roles,['staff']);
 await redirect(c,'/admin/people',{csrf,action:'toggle',email,role:'staff',on:'no'},'/admin/people');
 assert.deepEqual((await db()`select roles from family_emails where email=${email}`)[0].roles,[]);
});
test('website: banner field errors/draft, save state/toast; announcements page: draft save and deletion', async () => {
 const c=client(); const {csrf}=await c('/admin/website'); const prior=await getBannerDocument();
 cleanup.push(()=>prior ? writeSetting('banner',prior) : db()`delete from settings where key='banner'`);
 await rejected(c,'/admin/website',{});
 await rejected(c,'/admin/website',{csrf,enabled:'on',text:'x'.repeat(121),clickAction:'url',url:'https://example.com'},'Fix 1 field before saving. The live banner hasn’t changed.');
 await redirect(c,'/admin/website',{csrf,enabled:'on',text:'R1 banner',clickAction:'url',url:'https://example.com'},'/admin/website?saved=1&state=live','Banner saved. Live on the website now.');
 // Announcements have their own page now; the old tab redirects there.
 const old=await c('/admin/website?tab=announcements'); assert.equal(old.status,302); assert.equal(old.location,'/admin/announcements');
 await rejected(c,'/admin/announcements/new',{publish:'no',title:'ignored'});
 await rejected(c,'/admin/announcements/new',{csrf,publish:'no'},'Add a title.');
 const loc=await redirect(c,'/admin/announcements/new',{csrf,title:'R1 draft',body:'Draft body',publish:'no'},new RegExp(`^/admin/announcements/${uuid}\\?saved=1$`),'Draft saved.');
 const id=new URL(loc,base).pathname.split('/').pop();
 await redirect(c,`/admin/announcements/${id}`,{csrf,action:'delete'},'/admin/announcements?removed=1','Draft deleted.');
 assert.equal((await db()`select id from announcements where id=${id}`).length,0);
});
test('account: errors redirect with exact dialog/copy; name save; confirmed email removal', async () => {
 const c=client('ada'); const {csrf}=await c('/account');
 await redirect(c,'/account',{action:'name'},'/account?error=That+request+expired.+Try+again.',expired);
 // Names belong to the signed-in person now, so the copy says "a name".
 await redirect(c,'/account',{csrf,action:'name',name:''},'/account?dialog=name&error=Enter+a+name.','Enter a name.');
 const people=await db()`select id,name from family_people where family_id=${seed.ada.id}`;
 cleanup.push(async()=>{for(const person of people) await db()`update family_people set name=${person.name} where id=${person.id}`; await db()`update families set name=${seed.ada.name},first_name='',last_name='' where id=${seed.ada.id}`;});
 await redirect(c,'/account',{csrf,action:'name',name:'R1 Name'},'/account?notice=Your+name+is+saved.','Your name is saved.');
 const id=randomUUID(); const email=`r1-${id}@example.com`;
 await db()`insert into family_emails(id,family_id,email,is_primary,verified_at) values(${id},${seed.ada.id},${email},false,now())`;
 cleanup.push(()=>db()`delete from family_emails where id=${id}`);
 const confirm=await c(`/account?dialog=remove&id=${id}`); assert.ok(confirm.doc.querySelector('[name="confirm"][value="yes"]'));
 await redirect(c,'/account',{csrf,action:'remove',id,confirm:'yes'},'/account?notice=Email+removed.','Email removed.');
});
test('remaining admin pages: inquiries, family page (was prospects) and form tracker contracts', async () => {
 const c=client(); const {csrf}=await c('/admin/inquiries');
 await rejected(c,'/admin/inquiries',{});
 await redirect(c,'/admin/inquiries',{csrf,action:'status',status:'invalid'},'/admin/inquiries');
 // Prospects open on the family page now; the old address is a permanent redirect.
 const path=`/admin/families/${seed.pat.id}`;
 const old=await c(`/admin/prospects/${seed.pat.id}`); assert.equal(old.status,301); assert.equal(old.location,path);
 await rejected(c,path,{});
 const enrolled=await c(path+'?enrolled=1');assert.ok(enrolled.text.includes('Marked enrolled. No email was sent.'));
 // Mark as enrolled: CSRF first, then the form's own checks; nothing is written on an error.
 await rejected(c,path+'?enroll=1',{action:'mark-enrolled',family:seed.pat.id,year:'2001–02'});
 await rejected(c,path+'?enroll=1',{csrf,action:'mark-enrolled',family:seed.pat.id,year:'2001–02','new-name':'R1 Kid','new-grade':'3'},'Choose a school year.');
 await rejected(c,'/admin/families?family='+seed.pat.id+'&enroll=1',{csrf,action:'mark-enrolled',family:seed.pat.id,year:schoolYearOf()},'Check at least one child, or add one.');
 // Families and guardians never reach it: /admin is admin-only, and nothing changes.
 for(const role of ['pat','ada']){const other=client(role);const res=await other('/admin/families?family='+seed.pat.id+'&enroll=1',{csrf,action:'mark-enrolled',family:seed.pat.id,'new-name':'R1 Kid','new-grade':'3'});assert.equal(res.status,302,role);assert.equal(res.location,'/no-access',role);}
 assert.equal((await db()`select count(*)::int as n from children where family_id=${seed.pat.id}`)[0].n,0,'no child written');
 await redirect(c,path,{csrf,action:'note',family:seed.pat.id,note:'R1 note'},path);
 cleanup.push(()=>db()`delete from family_activity where family_id=${seed.pat.id} and kind='note' and note='R1 note'`);
 assert.equal((await db()`select id from family_activity where family_id=${seed.pat.id} and kind='note' and note='R1 note'`).length,1);
 const form=(await listAdminForms()).find(f=>f.title==='Photo release'); assert.ok(form);
 const tracker=`/admin/forms/${form.id}`;
 const ignored=await c(tracker,{action:'remind'}); assert.equal(ignored.status,200); assert.ok(!ignored.text.includes(expired));
 const result=await c(tracker,{csrf,action:'remind'}); assert.equal(result.status,302); assert.match(result.location,new RegExp(`^${tracker}\\?(reminded=\\d+|limited=1)$`));
});
test('guardian form: draft saved on validation, draft redirect/toast', async () => {
 const c=client('ada'); const form=(await guardianForms(seed.ada.id)).find(f=>f.title==='Photo release'); const path=`/g/forms/${form.id}`; const {csrf}=await c(path);
 await rejected(c,path,{});
 // The question and the signature (typing your name is the confirmation; there's no separate checkbox).
 await rejected(c,path,{csrf,publish:'yes'},'Fix 2 things before you submit. Your answers are saved as a draft.');
 // Save draft goes back to the To do list.
 await redirect(c,path,{csrf,publish:'no'},'/g/forms?draft=1','Draft saved. You can finish later.');
 cleanup.push(()=>db()`update form_assignments set status='missing',answers='{}'::jsonb,signature_name='' where id=${form.id}`);
});
test('family tour and events: validation, cancellation and unchanged redirects', async () => {
 const c=client('pat'); const {csrf}=await c('/tour');
 await rejected(c,'/tour',{});
 await rejected(c,'/tour',{csrf},'Choose a time to continue.');
 await redirect(c,'/tour',{csrf,action:'other',days:'Tue'},'/tour?requested=1','Request sent.');
 const [hold]=await db()`select id from tour_holds where family_id=${seed.pat.id} and other_time like '%Tue%' order by created_at desc limit 1`; assert.ok(hold);
 await redirect(c,'/tour',{csrf,action:'cancel',id:hold.id},'/tour?cancelled=1','Tour cancelled.');
 cleanup.push(()=>db()`delete from tour_holds where id=${hold.id}`);
 await rejected(c,'/events',{});
 await rejected(c,'/events',{csrf,eventId:randomUUID()},'That event is not open.');
 const eventId=randomUUID(); await db()`insert into events(id,title,starts_at,collect_rsvp) values(${eventId},'R1 family event','2030-05-23T15:00:00Z',true)`;
 cleanup.push(()=>db()`delete from events where id=${eventId}`);
 await rejected(c,'/events',{csrf,eventId,headCount:'0'},'Enter how many people are coming.');
 await redirect(c,'/events',{csrf,eventId,headCount:'2',action:'save'},'/events');
 assert.equal((await db()`select head_count from rsvps where event_id=${eventId} and family_id=${seed.pat.id}`)[0].head_count,2);
 await redirect(c,'/events',{csrf,eventId,action:'cancel'},'/events');
 assert.equal((await db()`select id from rsvps where event_id=${eventId}`).length,0);
});
test('public interested/interview: CSRF, validation and success stays HTTP 200', async () => {
 const c=client(); const {csrf}=await c('/interested');
 for(const path of ['/interested','/interview']) {
  await rejected(c,path,{});
  const bad=await c(path,{csrf}); assert.equal(bad.status,200);
  assert.ok(bad.text.includes(path==='/interested'?'Enter an email address like name@example.com.':'Add your first and last name, email, phone, enrollment year, and a name for each child.'));
  const done=await c(path,{csrf,website:'bot'}); assert.equal(done.status,200); assert.match(done.text,/Thank|sent|received/i);
  const email=`r1-${randomUUID()}@example.com`;
  cleanup.push(()=>db()`delete from inquiries where email=${email}`);
  const saved=await c(path,{csrf,email,name:'R1 Family',firstName:'R1',lastName:'Family',phone:'2055550101',year:'2027','child.0.name':'R1 Child'});
  assert.equal(saved.status,200);assert.match(saved.text,/Received|We received your request/);
  assert.equal((await db()`select id from inquiries where email=${email}`).length,1);
 }
});
test('public RSVP: JSON/HTML statuses, drafts, exact 303 return, no new guest rows', async () => {
 const id='ec99c6a0-30da-4b66-8ccb-777c05360f4b'; const path=`/rsvp/${id}`; const c=client('ada'); const {csrf}=await c(path);
 const guestsBefore=(await db()`select count(*)::int as n from event_guest_rsvps where event_id=${id}`)[0].n;
 const expiredResponse=await c(path,{}, {accept:'application/json'}); assert.equal(expiredResponse.status,403); assert.deepEqual(JSON.parse(expiredResponse.html),{ok:false,error:expired});
 const invalid=await c(path,{csrf,headCount:'0',note:'keep'}, {accept:'application/json'}); assert.equal(invalid.status,422); assert.deepEqual(JSON.parse(invalid.html),{ok:false,error:'Enter how many people are coming.'});
 const json=await c(path,{csrf,headCount:'3',note:' note '},{accept:'application/json'});assert.equal(json.status,200);assert.deepEqual(JSON.parse(json.html),{ok:true,headCount:3,note:'note'});
 const saved=await c(path,{csrf,headCount:'2',note:' note '}); assert.equal(saved.status,303); assert.equal(saved.location,base+path);
 cleanup.push(()=>db()`delete from rsvps where event_id=${id} and family_id=${seed.ada.id}`);
 assert.equal((await db()`select count(*)::int as n from event_guest_rsvps where event_id=${id}`)[0].n,guestsBefore);
 const anon=client('none'); const denied=await anon(path,{csrf}, {accept:'application/json'}); assert.equal(denied.status,401); assert.deepEqual(JSON.parse(denied.html),{ok:false,error:'Sign in to RSVP.'});
});
// A booked tour opens the same tour form as a request, on the family's sheet: admins move it (one email) or cancel it (no email). Parents never reach it.
test('tour sheet: admins move or cancel a booked tour; families are turned away', async () => {
 const family={id:randomUUID(),email:`r1-tour-${randomUUID()}@example.com`}, slot=randomUUID(), hold=randomUUID();
 await db()`insert into families (id, name, email, phone, password_hash, roles) values (${family.id}, 'R1 Tour Family', ${family.email}, '', '', ${['prospect']})`;
 await db()`insert into tour_slots (id, slot_date, start_time, end_time, capacity, capacity_unit, slot_type, published) values (${slot}, '2028-06-06', '09:00', '10:00', 1, 'families', 'private_tour', false)`;
 await db()`insert into tour_holds (id, family_id, slot_id, kind, status, family_name, email, other_time, head_count) values (${hold}, ${family.id}, ${slot}, 'slot', 'confirmed', 'R1 Tour Family', ${family.email}, 'Tue · Morning', 2)`;
 cleanup.push(async()=>{ await db()`delete from families where id=${family.id}`; await db()`delete from tour_slots where slot_type='private_tour' and slot_date between '2028-06-01' and '2028-06-30'`; });
 const statusOf=async()=>(await db()`select h.kind, h.status, s.slot_date::text as date, s.start_time from tour_holds h left join tour_slots s on s.id=h.slot_id where h.id=${hold}`)[0];
 // A parent posting the admin actions is sent away before anything runs.
 const parent=client('ada'); const {csrf:parentCsrf}=await parent('/tour');
 for(const target of ['/admin/calendar/rsvps',`/admin/families?family=${family.id}&tour=1`]) for(const data of [{action:'tour-cancel',id:hold},{action:'tour-reply',id:hold,mode:'confirmed',date:'2028-06-07',start:'09:00',end:'10:00'}]) {
  const denied=await parent(target,{csrf:parentCsrf,...data}); assert.equal(denied.status,302); assert.match(denied.location,/\/no-access$/);
 }
 assert.deepEqual({...await statusOf()},{kind:'slot',status:'confirmed',date:'2028-06-06',start_time:'09:00'});
 // The old RSVPs link opens the tour form on the family's sheet.
 const c=client(); const path=`/admin/families?family=${family.id}&tour=1`; await redirect(c,`/admin/calendar/rsvps?reply=${hold}`,undefined,path);
 const view=await c(path); assert.equal(view.status,200);
 assert.equal(view.doc.querySelector('.ssheet-stack input[name="id"]').getAttribute('value'),hold);
 assert.equal(view.doc.querySelector('.ssheet-stack input[name="date"]').getAttribute('value'),'2028-06-06','starts from the booked time');
 assert.ok([...view.doc.querySelectorAll('.ssheet-stack button .tt-if-book')].some(label=>label.textContent.trim()==='Move tour'));
 assert.match(view.doc.querySelector(`form[id="tour-side-${hold}"][data-confirm]`).getAttribute('data-confirm'),/No email is sent/);
 await rejected(c,path,{action:'tour-cancel',id:hold});
 // A refused time (no script): the error is in the stacked tour form only, not on the sheet or list beneath, with what was typed.
 const refused=await rejected(c,path,{csrf:view.csrf,action:'tour-reply',id:hold,booked:'1',mode:'proposed',date:'2020-01-02',start:'10:00',end:'11:00',message:'Kept'},'Fix 1 fields to save.');
 assert.ok(refused.doc.querySelector('.ssheet-stack .tt-form .alert-err'));
 assert.ok([...refused.doc.querySelectorAll('.alert-err')].every(node=>node.closest('.ssheet-stack .tt-form')),'only in the tour form');
 assert.equal(refused.doc.querySelector('.tt-form textarea[name="message"]').textContent,'Kept');
 assert.equal(refused.doc.querySelector('.tt-form input[name="date"]').getAttribute('value'),'2020-01-02');
 assert.equal(refused.doc.querySelector('.tt-form input[type="checkbox"]').hasAttribute('checked'),false,'still a proposal');
 await redirect(c,path,{csrf:view.csrf,action:'tour-reply',id:hold,booked:'1',mode:'confirmed',date:'2028-06-08',start:'10:00',end:'11:00',message:''},`/admin/families?family=${family.id}&tour-sent=moved`,'Tour moved. They were emailed the new time.');
 assert.deepEqual({...await statusOf()},{kind:'slot',status:'confirmed',date:'2028-06-08',start_time:'10:00'});
 assert.equal((await db()`select id from tour_slots where id=${slot}`).length,0,'the old private time is removed');
 await redirect(c,path,{csrf:view.csrf,action:'tour-cancel',id:hold},`/admin/families?family=${family.id}&tour-sent=cancelled`,'Tour cancelled. No email was sent.');
 assert.equal((await statusOf()).status,'cancelled');
 await rejected(c,path,{csrf:view.csrf,action:'tour-cancel',id:hold},'That tour can’t be cancelled: it has already happened or was cancelled.');
});

test('propose a tour time: admins start one for a prospect with none (CSRF, duplicates, field errors); families are turned away', async () => {
 const family={id:randomUUID(),email:`r1-start-${randomUUID()}@example.com`};
 await db()`insert into families (id, name, email, phone, password_hash, roles) values (${family.id}, 'R1 Start Family', ${family.email}, '', '', ${['prospect']})`;
 cleanup.push(async()=>{ await db()`delete from families where id=${family.id}`; });
 const holds=()=>db()`select kind, status, proposed_date::text as date from tour_holds where family_id=${family.id}`;
 const start={action:'tour-start',family:family.id,mode:'proposed',date:'2028-07-11',start:'08:10',end:'09:00',message:''};
 // A parent posting it is sent away before anything runs.
 const parent=client('ada'); const {csrf:parentCsrf}=await parent('/tour');
 for(const path of ['/admin/families',`/admin/families/${family.id}`]) {
  const denied=await parent(path,{csrf:parentCsrf,...start}); assert.equal(denied.status,302); assert.match(denied.location,/\/no-access$/);
 }
 assert.equal((await holds()).length,0);
 const c=client(); const path=`/admin/families/${family.id}?tour=1`; const view=await c(path); assert.equal(view.status,200);
 assert.equal(view.doc.querySelector('.ssheet input[name="action"]').getAttribute('value'),'tour-start');
 await rejected(c,path,start);
 // A time that has passed: the sheet stays open with the error (the reply sheet's copy) and what was typed.
 const past=await rejected(c,path,{csrf:view.csrf,...start,date:'2020-01-01',message:'Kept'},'Fix 1 fields to save.');
 assert.equal(past.doc.querySelector('.ssheet textarea[name="message"]').textContent,'Kept');
 assert.equal((await holds()).length,0);
 await redirect(c,path,{csrf:view.csrf,...start},`/admin/families/${family.id}?tour-sent=proposed`,'Time proposed. They were emailed it to accept.');
 assert.deepEqual((await holds()).map(row=>({...row})),[{kind:'other',status:'proposed',date:'2028-07-11'}]);
 // Posted again (a stale tab): their tour opens instead; still one tour.
 await redirect(c,path,{csrf:view.csrf,...start,mode:'confirmed'},`/admin/families/${family.id}?tour=1&tour-sent=exists`,'They already have a tour. Nothing was sent.');
 assert.equal((await holds()).length,1);
});
