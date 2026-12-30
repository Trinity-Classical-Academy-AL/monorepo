import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';

// Module mocking runs in a child so the ordinary unit-test command needs no flags.
if (!process.execArgv.includes('--experimental-test-module-mocks')) {
 test('booking DB characterization (isolated mocked deliverer)', { skip: !process.env.DATABASE_URL }, async () => {
  try {
   const childEnv = { ...process.env, RESEND_API_KEY: '', SCHOOL_NOTIFY_WEBHOOK_URL: '' };
   delete childEnv.NODE_TEST_CONTEXT;
   const { stdout } = await promisify(execFile)(process.execPath, ['--experimental-test-module-mocks', '--test', '--test-concurrency=1', import.meta.filename], { env: childEnv, maxBuffer: 2e6 });
   console.log(stdout);
  } catch (error) { assert.fail(error.stdout + error.stderr); }
 });
} else {
 const original = await import('../packages/school/src/email.ts');
 const calls = [];
 mock.module('../packages/school/src/email.ts', { namedExports: { ...original,
  // Families' emails come from the catalog (copy is editable in Developer → Emails), so record who, what and which template.
  sendEmail: async input => { calls.push(['email', { to: input.to, subject: input.subject, template: input.template }]); return { delivered: false, reason: 'test' }; },
  notifyStaff: async (...args) => { calls.push(['staff', ...args]); return { delivered: false, reason: 'test' }; },
 } });
 const s = await import('../packages/school/src/index.ts');
 const { randomUUID } = await import('node:crypto');
 const today = '2027-01-01', campus = '7160 Cahaba Valley Rd., Birmingham, AL 35242';
 async function fixture(t) {
  await s.dbReady(); calls.length = 0;
  const families = [randomUUID(), randomUUID(), randomUUID()];
  const slots = [], rules = [];
  let holdNumber = 0;
  for (const id of families) await s.db()`insert into families (id,name,email,phone,roles) values (${id}, 'Test family', ${id+'@example.com'}, '', ${['prospect']})`;
  await s.db()`insert into notification_routes (family_id,category,email) values (${families[0]}, 'tours', 'routed@example.com')`;
  t.after(async () => {
   await s.db()`delete from families where id = any(${families}::uuid[])`;
   await s.db()`delete from tour_slots where id = any(${slots}::uuid[]) or series_id = any(${rules}::uuid[])`;
   await s.db()`delete from schedule_series where id = any(${rules}::uuid[])`;
  });
  return { families, slots, rules,
   async slot(overrides={}) {
    const data={date:'2027-01-05',start:'01:00',end:'01:30',capacity:6,capacityUnit:'people',...overrides};
    const result=await s.addTourSlot(data); assert.equal(result.ok,true,JSON.stringify(result)); slots.push(result.id); return {...data,id:result.id};
   },
   async rule(overrides={}) {
    const result=await s.saveSeries({type:'tour',weekdays:[0,1,2,3,4,5,6],start:'02:00',end:'02:30',startsOn:'2027-01-01',endsOn:'2027-01-04',capacity:1,capacityUnit:'families',published:true,bookingWindowDays:1,...overrides});
    assert.equal(result.ok,true); rules.push(result.id); return result.id;
   },
   party(slotId, familyId=families[0], extra={}) { return {familyId,familyName:' Test family ',email:familyId+'@example.com',phone:' 555 ',slotId,grades:['8','K','K','invalid'],note:' note ',...extra}; },
   async hold(slotId=null, familyId=families[0], status='new', kind=slotId?'slot':'other', extra={}) {
    const id=randomUUID(); await s.db()`insert into tour_holds ${s.db()({id,family_id:familyId,slot_id:slotId,kind,status,family_name:'Test family',email:familyId+'@example.com',head_count:2,other_time:'Wed morning',created_at:new Date(Date.UTC(2027,0,1,12,0,++holdNumber)).toISOString(),...extra})}`; return id;
   },
  };
 }
 test('booking preserves people/family capacity, clamp, duplicate/update status, windows and notice text', async t => {
  const f=await fixture(t), slot=await f.slot();
  // Families type any number of people (no clamp): more than the time holds is refused, nothing is sent.
  assert.deepEqual(await s.saveSlotBooking(f.party(slot.id,undefined,{headCount:99}),today),{ok:false,error:'That time is full.'});
  assert.deepEqual(calls,[]);
  assert.deepEqual(await s.saveSlotBooking(f.party(slot.id,undefined,{headCount:6}),today),{ok:true});
  const when=s.formatTourWhen(slot.date,slot.start,slot.end);
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'Your Trinity tour time',template:'tour.booked'}],['staff',`Test family booked a tour (${when})`,`Test family (${f.families[0]}@example.com, 555) booked ${when}.\nGrades: K, 8\nNote: note`,{kind:'staff.tour-booked',except:['routed@example.com',`${f.families[0]}@example.com`]}]]);
  const [hold]=await s.db()`select * from tour_holds where slot_id=${slot.id}`;
  assert.deepEqual([hold.head_count,hold.grades,hold.phone,hold.note],[6,['K','8'],'555','note']);
  assert.deepEqual(await s.saveSlotBooking(f.party(slot.id,f.families[1]),today),{ok:false,error:'That time is full.'});
  await s.setTourHoldStatus(hold.id,'confirmed'); calls.length=0;
  for (const [input,expected] of [[0,1],[-4,1],[2.9,2],[NaN,1],[6,6]]) {
   assert.deepEqual(await s.saveSlotBooking(f.party(slot.id,undefined,{headCount:input}),today),{ok:true});
   const [row]=await s.db()`select id,status,head_count from tour_holds where slot_id=${slot.id}`;
   assert.deepEqual([row.id,row.status,row.head_count],[hold.id,'confirmed',expected]);
  }
  assert.deepEqual(calls,[]);
  const familySlot=await f.slot({start:'01:01',end:'01:31',capacity:1,capacityUnit:'families'});
  assert.ok((await s.saveSlotBooking(f.party(familySlot.id,undefined,{headCount:6}),today)).ok);
  assert.equal((await s.db()`select status from tour_holds where id=${hold.id}`)[0].status,'new');
  assert.deepEqual(await s.saveSlotBooking(f.party(familySlot.id,f.families[1]),today),{ok:false,error:'That time is full.'});
  const rule=await f.rule(), occurrences=(await s.listTourSlotSummary({today})).filter(x=>x.seriesId===rule);
  assert.ok((await s.saveSlotBooking(f.party(occurrences[1].id),today)).ok);
  assert.deepEqual(await s.saveSlotBooking(f.party(occurrences[2].id),today),{ok:false,error:'That time is no longer open.'});
  const hidden=await f.slot({start:'01:02',end:'01:32',published:false});
  assert.deepEqual(await s.saveSlotBooking(f.party(hidden.id),today),{ok:false,error:'Choose a time to continue.'});
  assert.deepEqual(await s.saveSlotBooking(f.party(slot.id),'2027-02-01'),{ok:false,error:'Choose a time to continue.'});
  assert.deepEqual(await s.saveSlotBooking(f.party(randomUUID()),today),{ok:false,error:'Choose a time to continue.'});
 });
 test('other-time requests clean inputs, retain repeated requests and attempt routed mail/staff notices', async t => {
  const f=await fixture(t);
  assert.deepEqual(await s.requestOtherTourTime({...f.party(''),otherTime:'',days:['Sun'],dayParts:['Night']}),{ok:false,error:'Choose a time to continue.'});
  assert.deepEqual(calls,[]);
  const input={...f.party(''),otherTime:'',days:['Wed','Sun','Wed'],dayParts:['Morning','Night'],earliest:'2027-01-03',headCount:20};
  assert.deepEqual(await s.requestOtherTourTime(input),{ok:true});
  const [row]=await s.db()`select * from tour_holds where family_id=${f.families[0]}`;
  assert.deepEqual([row.kind,row.status,row.other_time,row.days,row.day_parts,row.earliest_date,row.head_count,row.grades],['other','new','Wed, Wed · Morning · after 2027-01-03',['Wed','Wed'],['Morning'],'2027-01-03',20,['K','8']]);
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'We received your tour time request',template:'tour.request-received'}],['staff','Tour request from Test family: propose a time',`Test family would like to tour: ${row.other_time}.\nParty of 20 · ${f.families[0]}@example.com · 555\nGrades: K, 8\nNote: note\n\nPropose a time: https://portal.trinityclassical.academy/admin/calendar/rsvps?show=reply`,{kind:'staff.tour-time-request',except:['routed@example.com',`${f.families[0]}@example.com`]}]]);
  await s.requestOtherTourTime({...input,otherTime:'  After chapel  ',earliest:'invalid',headCount:-2});
  assert.equal((await s.db()`select id from tour_holds where family_id=${f.families[0]}`).length,2);
 });
 test('proposals, acceptance and confirmation retain policy, errors, messages and mail attempts', async t => {
  const f=await fixture(t), id=await f.hold(), input={id,date:'2027-01-06',start:'03:00',end:'03:30',mode:'proposed',message:' Please come '};
  assert.deepEqual(await s.replyToTourRequest(input),{ok:true});
  const when=s.formatTourWhen(input.date,input.start,input.end);
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'A tour time to confirm',template:'tour.proposed'}]]);
  assert.equal((await s.db()`select id from tour_slots where slot_date=${input.date} and start_time=${input.start}`).length,0);
  assert.deepEqual(await s.acceptProposedHold(id,f.families[1]),{ok:false,error:'That proposal is no longer open.'});
  calls.length=0;
  assert.deepEqual(await s.acceptProposedHold(id,f.families[0]),{ok:true}); assert.deepEqual(calls,[]);
  const [hold]=await s.db()`select * from tour_holds where id=${id}`; f.slots.push(hold.slot_id);
  assert.deepEqual([hold.kind,hold.status,hold.reply_message,hold.head_count],['slot','confirmed','Please come',2]);
  assert.deepEqual(await s.acceptProposedHold(id,f.families[0]),{ok:false,error:'That proposal is no longer open.'});
  const fullRequest=await f.hold(null,f.families[1],'proposed','other',{proposed_date:input.date,proposed_start:input.start,proposed_end:input.end});
  assert.deepEqual(await s.acceptProposedHold(fullRequest,f.families[1]),{ok:false,error:'That time is full.'});
  assert.deepEqual(await s.replyToTourRequest({...input,id:fullRequest,mode:'confirmed'}),{ok:false,error:'That time is full.'}); assert.deepEqual(calls,[]);
  // Staff confirmations bypass publication/window restrictions, but never confirm (or propose) a time that has passed.
  const confirmed=await f.hold();
  const past=await s.replyToTourRequest({id:confirmed,date:'2020-01-01',start:'03:00',end:'03:30',mode:'confirmed',message:''});
  assert.equal(past.ok,false); assert.ok(past.fields.date);
  assert.equal((await s.replyToTourRequest({id:confirmed,date:'2020-01-01',start:'03:00',end:'03:30',mode:'proposed',message:''})).ok,false);
  assert.deepEqual(calls,[]);
  const hidden=await f.slot({date:'2027-02-03',capacity:6,published:false});
  assert.deepEqual(await s.replyToTourRequest({id:confirmed,date:hidden.date,start:hidden.start,end:hidden.end,mode:'confirmed',message:' Welcome '}),{ok:true});
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'Your Trinity tour is confirmed',template:'tour.confirmed'}]]);
  assert.deepEqual(await s.replyToTourRequest({...input,id:randomUUID()}),{ok:false,error:'That request is no longer open.'});
  calls.length=0;
  const people=await f.slot({start:'04:00',end:'04:30',capacity:3});
  await f.hold(people.id);
  const pending=await f.hold(null,f.families[1],'proposed','other',{proposed_date:people.date,proposed_start:people.start,proposed_end:people.end});
  assert.deepEqual(await s.acceptProposedHold(pending,f.families[1]),{ok:false,error:'That time is full.'});
  assert.deepEqual(await s.replyToTourRequest({...input,id:pending,date:people.date,start:people.start,end:people.end,mode:'confirmed'}),{ok:false,error:'That time is full.'});
  assert.deepEqual(calls,[]);
  const rule=await f.rule({published:false,bookingWindowDays:0});
  const future=(await s.listTourSlotSummary({today})).find(x=>x.seriesId===rule && x.date==='2027-01-03');
  assert.deepEqual(await s.replyToTourRequest({...input,id:pending,date:future.date,start:future.start,end:future.end,mode:'confirmed'}),{ok:true});
 });
 test('staff change a proposed time (family wrote back) or book it outright; each sends one family email', async t => {
  const f=await fixture(t), id=await f.hold();
  assert.equal((await s.getTourRequest(id)).proposed,null,'needs a time');
  assert.equal(await s.getTourRequest('not-a-uuid'),null);
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-01-06',start:'03:00',end:'03:30',mode:'proposed',message:''}),{ok:true});
  assert.deepEqual((await s.getTourRequest(id)).proposed,{date:'2027-01-06',start:'03:00',end:'03:30',when:s.formatTourWhen('2027-01-06','03:00','03:30')});
  // The family emailed asking for another day: proposing again replaces the time and emails them the new one, nothing else.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-01-13',start:'08:00',end:'08:45',mode:'proposed',message:'Here is the 13th'}),{ok:true});
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'A tour time to confirm',template:'tour.proposed'}]]);
  const changed=await s.getTourRequest(id);
  assert.deepEqual([changed.status,changed.proposed.date,changed.proposed.start,changed.proposed.end],['proposed','2027-01-13','08:00','08:45']);
  assert.equal((await s.db()`select id from tour_slots where slot_date='2027-01-06' and start_time='03:00'`).length,0,'a proposal reserves nothing');
  // They already agreed by email: book it. One confirmation email; the request is now a booked tour.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-01-13',start:'08:00',end:'08:45',mode:'confirmed',message:''}),{ok:true});
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'Your Trinity tour is confirmed',template:'tour.confirmed'}]]);
  const [hold]=await s.db()`select * from tour_holds where id=${id}`; f.slots.push(hold.slot_id);
  assert.deepEqual([hold.kind,hold.status],['slot','confirmed']);
  assert.equal((await s.getTourRequest(id)).state,'booked','a booked tour opens the same sheet, to move or cancel it');
  const declined=await f.hold(); await s.declineTourRequest(declined);
  assert.equal(await s.getTourRequest(declined),null);
 });
 // Staff start a tour for a family with none (Families → Propose a tour time). September 2027; private times cleaned up after.
 test('staff start a tour for a prospect with none: one tour, one email, no duplicates, capacity and validation hold', async t => {
  const f=await fixture(t), by='office@example.com';
  const fresh=`fresh-${randomUUID()}@example.com`, full=`full-${randomUUID()}@example.com`;
  t.after(async () => {
   await s.db()`delete from families where lower(email) in (${fresh}, ${full})`;
   await s.db()`delete from tour_slots where slot_type='private_tour' and slot_date between '2027-09-01' and '2027-09-30'`;
  });
  const holdsOf=familyId=>s.db()`select * from tour_holds where family_id=${familyId}`;
  const accountOf=async familyId=>(await s.listFamilyAccounts()).find(row=>row.id===familyId);
  const notes=familyId=>s.db()`select by, kind, note from family_activity where family_id=${familyId}`;
  const time={date:'2027-09-07',start:'08:10',end:'09:00',message:'',by};
  // A portal family (Michelle's case): propose. One tour, waiting on them; one email; one note on the family.
  const family=f.families[1];
  assert.deepEqual(await s.startStaffTour({...time,familyId:family,mode:'proposed'}),{ok:true,familyId:family});
  assert.deepEqual(calls,[['email',{to:`${family}@example.com`,subject:'A tour time to confirm',template:'tour.proposed'}]]);
  const [proposed,...extra]=await holdsOf(family);
  assert.equal(extra.length,0);
  assert.deepEqual([proposed.kind,proposed.status,(await s.db()`select proposed_date::text as d from tour_holds where id=${proposed.id}`)[0].d,proposed.proposed_start,proposed.proposed_end],['other','proposed','2027-09-07','08:10','09:00']);
  const account=await accountOf(family);
  assert.deepEqual([account.tourId,account.tour],[proposed.id,`Time proposed: ${s.formatTourWhen('2027-09-07','08:10','09:00')}`]);
  assert.equal((await s.getTourRequest(proposed.id)).state,'proposed','the card moves to Tour time proposed, with Change time');
  assert.deepEqual((await notes(family)).map(row=>[row.by,row.kind,row.note]),[[by,'note',`Proposed a tour: ${s.formatTourWhen('2027-09-07','08:10','09:00')}. Emailed them to accept it.`]]);
  // Never a second tour: the existing one is returned to open instead, nothing is sent.
  calls.length=0;
  const again=await s.startStaffTour({...time,date:'2027-09-08',familyId:family,mode:'confirmed'});
  assert.deepEqual([again.ok,again.existing],[false,proposed.id]);
  assert.deepEqual(calls,[]); assert.equal((await holdsOf(family)).length,1);
  // An email-only family (an inquiry, no account): book it. A portal record (no password) holds the tour; they sign in with this email to see it.
  calls.length=0;
  const started=await s.startStaffTour({...time,email:` ${fresh.toUpperCase()} `,name:'Sarah Example',phone:'555',mode:'confirmed',message:'See you then'});
  assert.equal(started.ok,true);
  assert.deepEqual(calls,[['email',{to:fresh,subject:'Your Trinity tour is confirmed',template:'tour.confirmed'}]]);
  const [created]=await s.db()`select id, name, password_hash, roles from families where email=${fresh}`;
  assert.equal(started.familyId,created.id,'the new record is the family from now on');
  assert.deepEqual([created.name,created.password_hash,created.roles],['Sarah Example','',['prospect']]);
  assert.equal((await s.db()`select 1 from family_emails where family_id=${created.id} and email=${fresh} and is_primary`).length,1);
  const [booked]=await holdsOf(created.id); f.slots.push(booked.slot_id);
  assert.deepEqual([booked.kind,booked.status,booked.family_name,booked.reply_message],['slot','confirmed','Sarah Example','See you then']);
  const shell=await accountOf(created.id);
  assert.deepEqual([shell.claimed,shell.tourId,shell.tour],[false,booked.id,`Booked ${s.formatTourWhen('2027-09-07','08:10','09:00')}`]);
  // Signing in with that email claims the record (and with it the tour on /tour): no second family.
  calls.length=0;
  assert.equal((await s.beginPortalEmail(fresh,'/tour')).step,'sent');
  assert.equal((await s.db()`select 1 from email_tokens where family_id=${created.id} and purpose='verify'`).length,1);
  assert.deepEqual(calls.map(call=>call[1].template),['account.setup']);
  // The same email again (another tab): their tour, not a second family or tour.
  calls.length=0;
  assert.equal((await s.startStaffTour({...time,email:fresh,mode:'proposed'})).existing,booked.id);
  assert.equal((await s.db()`select 1 from families where lower(email)=${fresh}`).length,1); assert.deepEqual(calls,[]);
  // A full time is refused and leaves nothing behind: no tour, no note, no new family, no email.
  const open=await f.slot({date:'2027-09-09',start:'09:00',end:'10:00',capacity:1,capacityUnit:'families'});
  assert.deepEqual(await s.saveSlotBooking(f.party(open.id,f.families[0],{headCount:1}),today),{ok:true});
  calls.length=0;
  const other=f.families[2];
  assert.deepEqual(await s.startStaffTour({...time,date:open.date,start:open.start,end:open.end,familyId:other,mode:'confirmed'}),{ok:false,error:'That time is full.'});
  assert.deepEqual(await s.startStaffTour({...time,date:open.date,start:open.start,end:open.end,email:full,mode:'confirmed'}),{ok:false,error:'That time is full.'});
  assert.deepEqual(calls,[]);
  assert.equal((await holdsOf(other)).length,0); assert.equal((await notes(other)).length,0);
  assert.equal((await s.db()`select 1 from families where lower(email)=${full}`).length,0);
  // Validation: a time that has passed, end before start, no email, an unknown or enrolled family.
  assert.equal((await s.startStaffTour({...time,date:'2020-01-01',familyId:other,mode:'proposed'})).fields.date,'That time has already passed. Choose a later one.');
  assert.equal((await s.startStaffTour({...time,start:'10:00',end:'09:00',familyId:other,mode:'proposed'})).fields.end,'End must be after start.');
  assert.deepEqual(await s.startStaffTour({...time,email:'not-an-email',mode:'proposed'}),{ok:false,error:'That family has no email to send the tour to.'});
  assert.deepEqual(await s.startStaffTour({...time,familyId:randomUUID(),mode:'proposed'}),{ok:false,error:'That family is gone.'});
  await s.db()`update families set roles=${['guardian']} where id=${other}`;
  assert.deepEqual(await s.startStaffTour({...time,familyId:other,mode:'proposed'}),{ok:false,error:'They’re already enrolled.'});
  assert.deepEqual(calls,[]); assert.equal((await holdsOf(other)).length,0);
 });
 // Booked tours (confirmed requests and families' own bookings) use dates in August 2027; private times there are cleaned up after.
 const cleanAugust=async()=>{ await s.db()`delete from tour_slots where slot_type='private_tour' and slot_date between '2027-08-01' and '2027-08-31'`; };
 const timeAt=(date,start)=>s.db()`select id, slot_type from tour_slots where slot_date=${date} and start_time=${start}`;
 const accountOf=async familyId=>(await s.listFamilyAccounts()).find(row=>row.id===familyId);
 test('a booked tour moves, or goes back to a proposal: one email each, its old private time is removed', async t => {
  const f=await fixture(t); t.after(cleanAugust);
  const id=await f.hold();
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-02',start:'09:00',end:'10:00',mode:'confirmed',message:''}),{ok:true});
  let tour=await s.getTourRequest(id);
  assert.deepEqual([tour.state,tour.status,tour.booked.date,tour.booked.start,tour.booked.end,tour.proposed],['booked','confirmed','2027-08-02','09:00','10:00',null]);
  assert.equal((await timeAt('2027-08-02','09:00'))[0].slot_type,'private_tour');
  assert.deepEqual([(await accountOf(f.families[0])).tourId,(await accountOf(f.families[0])).tour],[id,`Booked ${s.formatTourWhen('2027-08-02','09:00','10:00')}`]);
  // The family wrote asking for another day: move it. One email with the new time; no orphaned private time.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-04',start:'13:00',end:'13:45',mode:'confirmed',message:'See you Wednesday'}),{ok:true});
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'Your Trinity tour is confirmed',template:'tour.confirmed'}]]);
  assert.equal((await timeAt('2027-08-02','09:00')).length,0,'the old private time is removed');
  const [moved]=await s.db()`select h.kind, h.status, h.reply_message, t.slot_date::text as date, t.start_time, t.slot_type from tour_holds h join tour_slots t on t.id=h.slot_id where h.id=${id}`;
  assert.deepEqual({...moved},{kind:'slot',status:'confirmed',reply_message:'See you Wednesday',date:'2027-08-04',start_time:'13:00',slot_type:'private_tour'});
  assert.equal((await s.db()`select count(*)::int as n from tour_holds where family_id=${f.families[0]} and status<>'cancelled'`)[0].n,1,'still one tour, not two');
  // Or propose another time instead: the booked time is released and the family accepts the new one on /tour.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-06',start:'09:00',end:'09:45',mode:'proposed',message:''}),{ok:true});
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'A tour time to confirm',template:'tour.proposed'}]]);
  assert.equal((await timeAt('2027-08-04','13:00')).length,0);
  tour=await s.getTourRequest(id);
  assert.deepEqual([tour.state,tour.booked,tour.proposed.date],['proposed',null,'2027-08-06']);
  assert.equal((await accountOf(f.families[0])).tour,`Time proposed: ${s.formatTourWhen('2027-08-06','09:00','09:45')}`);
  const view=await s.familyTourView(f.families[0],today);
  assert.deepEqual(view.holds.map(h=>[h.kind,h.status,h.proposedWhen,h.past]),[['other','proposed',s.formatTourWhen('2027-08-06','09:00','09:45'),false]],'the family sees a time to accept');
  calls.length=0;
  assert.deepEqual(await s.acceptProposedHold(id,f.families[0]),{ok:true}); assert.deepEqual(calls,[]);
  tour=await s.getTourRequest(id);
  assert.deepEqual([tour.state,tour.booked.date],['booked','2027-08-06']);
 });
 test('a family booking on a public tour: moving or proposing frees its seat; taken times roll back; fixed events and past tours stay put', async t => {
  const f=await fixture(t); t.after(cleanAugust);
  const slot=await f.slot({date:'2027-08-09',start:'09:00',end:'10:00',capacity:1,capacityUnit:'families'});
  assert.ok((await s.saveSlotBooking(f.party(slot.id),today)).ok);
  const [{id}]=await s.db()`select id from tour_holds where slot_id=${slot.id}`;
  assert.deepEqual([(await s.getTourRequest(id)).state,(await s.getTourRequest(id)).otherTime],['booked','']);
  assert.deepEqual(await s.saveSlotBooking(f.party(slot.id,f.families[1]),today),{ok:false,error:'That time is full.'});
  // Moving into a time another family fills is refused: nothing changes, nothing is sent, no time is left behind.
  const full=await f.slot({date:'2027-08-10',start:'09:00',end:'10:00',capacity:1,capacityUnit:'families'});
  assert.ok((await s.saveSlotBooking(f.party(full.id,f.families[1]),today)).ok);
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:full.date,start:full.start,end:full.end,mode:'confirmed',message:''}),{ok:false,error:'That time is full.'});
  assert.deepEqual(calls,[]);
  const [kept]=await s.db()`select kind, slot_id, status from tour_holds where id=${id}`;
  assert.deepEqual([kept.kind,kept.slot_id,kept.status],['slot',slot.id,'new'],'rolled back');
  // Move to a time of their own: the public seat opens for another family; the public time itself stays.
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-11',start:'11:00',end:'12:00',mode:'confirmed',message:''}),{ok:true});
  assert.deepEqual(calls.map(call=>call[1].template),['tour.confirmed']);
  assert.equal((await s.db()`select count(*)::int as n from tour_slots where id=${slot.id}`)[0].n,1);
  assert.ok((await s.saveSlotBooking(f.party(slot.id,f.families[2]),today)).ok,'the freed seat can be booked');
  const [seat]=(await s.listTourSlotSummary({today})).filter(row=>row.id===slot.id);
  assert.deepEqual([seat.taken,seat.families],[1,1],'counted once');
  // Propose instead: the private time is released and removed.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-12',start:'11:00',end:'12:00',mode:'proposed',message:''}),{ok:true});
  assert.deepEqual(calls.map(call=>call[1].template),['tour.proposed']);
  assert.equal((await timeAt('2027-08-11','11:00')).length,0);
  // Never into an interview (or open house) that shares the exact time.
  const interview=await f.slot({date:'2027-08-16',start:'09:00',end:'10:00',type:'interview'});
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:interview.date,start:interview.start,end:interview.end,mode:'confirmed',message:''}),{ok:false,error:'Another event already uses that exact time. Choose a different time.'});
  assert.equal((await s.getTourRequest(id)).state,'proposed','unchanged');
  // Open house bookings and tours that already happened can't be changed here.
  const openHouse=await f.slot({date:'2027-08-13',start:'18:00',end:'19:00',type:'open_house'});
  const openHouseHold=await f.hold(openHouse.id,f.families[1]);
  assert.equal(await s.getTourRequest(openHouseHold),null);
  assert.deepEqual(await s.replyToTourRequest({id:openHouseHold,date:'2027-08-14',start:'09:00',end:'10:00',mode:'confirmed',message:''}),{ok:false,error:'That request is no longer open.'});
  const pastSlot=await f.slot({date:'2020-08-03',start:'09:00',end:'10:00'});
  const pastHold=await f.hold(pastSlot.id,f.families[2]);
  assert.equal(await s.getTourRequest(pastHold),null);
  assert.deepEqual(await s.replyToTourRequest({id:pastHold,date:'2027-08-14',start:'09:00',end:'10:00',mode:'proposed',message:''}),{ok:false,error:'That request is no longer open.'});
  assert.deepEqual(calls,[]);
 });
 test('staff cancel a booked tour: its time frees, no email; an upcoming cancelled tour can be set up again', async t => {
  const f=await fixture(t); t.after(cleanAugust);
  const id=await f.hold();
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-18',start:'09:00',end:'10:00',mode:'confirmed',message:''}),{ok:true});
  calls.length=0;
  assert.equal(await s.staffCancelHold(id),true);
  assert.deepEqual(calls,[],'no email');
  assert.equal(await s.staffCancelHold(id),false,'only once');
  let tour=await s.getTourRequest(id);
  assert.deepEqual([tour.state,tour.booked.date],['cancelled','2027-08-18']);
  let account=await accountOf(f.families[0]);
  assert.deepEqual([account.tourId,account.tour],[id,`Cancelled: ${s.formatTourWhen('2027-08-18','09:00','10:00')}`]);
  assert.deepEqual((await s.familyTourView(f.families[0],today)).holds,[],'gone from the family’s Tour page');
  // The time is free: another family's request is booked into it.
  const other=await f.hold(null,f.families[1]);
  assert.deepEqual(await s.replyToTourRequest({id:other,date:'2027-08-18',start:'09:00',end:'10:00',mode:'confirmed',message:''}),{ok:true});
  // Set the cancelled tour up again: one email; it's the family's tour once more.
  calls.length=0;
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-19',start:'09:00',end:'10:00',mode:'proposed',message:''}),{ok:true});
  assert.deepEqual(calls.map(call=>call[1].template),['tour.proposed']);
  assert.equal((await s.getTourRequest(id)).state,'proposed');
  assert.equal((await timeAt('2027-08-18','09:00')).length,1,'the other family still holds that time');
  account=await accountOf(f.families[0]);
  assert.deepEqual([account.tourId,account.tour],[id,`Time proposed: ${s.formatTourWhen('2027-08-19','09:00','10:00')}`]);
  // A cancelled tour isn't offered while the family has another one, nor once its time has passed.
  const second=await f.hold(null,f.families[0],'cancelled','other',{proposed_date:'2027-08-20',proposed_start:'09:00',proposed_end:'10:00'});
  assert.equal(await s.getTourRequest(second),null,'they already have a tour');
  calls.length=0;
  assert.equal((await s.replyToTourRequest({id:second,date:'2027-08-21',start:'09:00',end:'10:00',mode:'confirmed',message:''})).ok,false);
  const old=await f.hold(null,f.families[2],'cancelled','other',{proposed_date:'2020-08-20',proposed_start:'09:00',proposed_end:'10:00'});
  assert.equal(await s.getTourRequest(old),null);
  assert.equal((await accountOf(f.families[2])).tourId,null);
  assert.deepEqual(calls,[]);
 });
 test('the tour sheet starts new requests at the usual tour time, and existing tours at their own time', async t => {
  const f=await fixture(t); t.after(cleanAugust);
  // The active published tour schedule sets the usual time; with none running, 9–10 AM.
  assert.deepEqual(await s.defaultTourTime('2099-06-01'),{start:'09:00',end:'10:00'},'no schedule running');
  await f.rule({start:'08:10',end:'09:00',startsOn:'2099-06-01',endsOn:'2099-06-07'});
  await f.rule({start:'13:00',end:'14:00',startsOn:'2099-06-01',endsOn:'2099-06-07',published:false});
  assert.deepEqual(await s.defaultTourTime('2099-06-01'),{start:'08:10',end:'09:00'});
  // A new request (no time yet) starts from the usual time.
  const id=await f.hold();
  assert.deepEqual((await s.getTourRequest(id)).time,await s.defaultTourTime());
  // A proposed or booked tour starts from its own time.
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-23',start:'08:00',end:'08:45',mode:'proposed',message:''}),{ok:true});
  assert.deepEqual((await s.getTourRequest(id)).time,{start:'08:00',end:'08:45'});
  assert.deepEqual(await s.replyToTourRequest({id,date:'2027-08-24',start:'10:15',end:'11:00',mode:'confirmed',message:''}),{ok:true});
  assert.deepEqual((await s.getTourRequest(id)).time,{start:'10:15',end:'11:00'});
 });
 test('decline and family cancellation select exactly one active owned hold and keep notification order', async t => {
  const f=await fixture(t), id=await f.hold();
  assert.equal(await s.declineTourRequest(id),true);
  assert.deepEqual(calls,[['email',{to:'routed@example.com',subject:'About your tour time request',template:'tour.declined'}]]);
  calls.length=0; assert.equal(await s.declineTourRequest(id),false);
  const slot=await f.slot(), booking=await f.hold(slot.id);
  assert.equal(await s.declineTourRequest(booking),false);
  assert.equal(await s.cancelTourHold(booking,f.families[1]),false); assert.deepEqual(calls,[]);
  assert.equal(await s.cancelTourHold(booking,f.families[0]),true);
  const when=s.formatTourWhen(slot.date,slot.start,slot.end);
  assert.deepEqual(calls,[['staff',`Test family cancelled their tour (${when})`,`Test family (${f.families[0]}@example.com) cancelled ${when}.`,{kind:'staff.booking-cancelled',except:['routed@example.com',`${f.families[0]}@example.com`]}],['email',{to:'routed@example.com',subject:'Your Trinity tour request was cancelled',template:'tour.cancelled'}]]);
  calls.length=0; assert.equal(await s.cancelTourHold(booking,f.families[0]),false); assert.deepEqual(calls,[]);
  const other=await f.hold(); assert.equal(await s.cancelTourHold(other,f.families[0]),true);
  assert.equal(calls[0][2],`Test family (${f.families[0]}@example.com) cancelled Wed morning.`);
 });
 test('slot deletion and series skip/delete cancel every active attached hold, keep past and unattached holds, and only tour wrappers notify', async t => {
  const f=await fixture(t);
  const statuses = ['new','contacted','confirmed','proposed'];
  for (const operation of ['slot','occurrence','skip','series','generic-skip','generic-series']) {
   let slot, rule;
   if (operation==='slot') slot=await f.slot();
   else { rule=await f.rule({startsOn:'2027-01-01',endsOn:'2027-01-03'}); slot=(await s.listTourSlotSummary({today})).find(x=>x.seriesId===rule); }
   const active=[];
   for (const [i,status] of statuses.entries()) active.push(await f.hold(slot.id,f.families[i % 2],status,status==='proposed'?'other':'slot',{family_name:status}));
   const cancelled=await f.hold(slot.id,undefined,'cancelled'), unattached=await f.hold();
   let past;
   if (rule) { past=await f.slot({date:'2020-01-01'}); await s.db()`update tour_slots set series_id=${rule} where id=${past.id}`; await f.hold(past.id); }
   calls.length=0;
   const result= operation==='slot'||operation==='occurrence' ? await s.deleteTourSlot(slot.id) : operation==='skip' ? await s.skipTourSeriesDate(rule,slot.date) : operation==='series' ? await s.deleteTourSeries(rule) : operation==='generic-skip' ? await s.skipSeriesDate(rule,slot.date) : await s.deleteSeries(rule);
   assert.equal(result.ok,true);
   if ('notified' in result) assert.equal(result.notified,active.length);
   if ('cancelledHolds' in result) {
    assert.equal(result.cancelledHolds.length,active.length);
    assert.deepEqual(Object.keys(result.cancelledHolds[0]).sort(),['email','end_time','family_id','family_name','slot_date','slot_type','start_time']);
   }
   const rows=await s.db()`select id,status,slot_id from tour_holds where id=any(${active}::uuid[])`;
   assert.ok(rows.every(x=>x.status==='cancelled' && x.slot_id===null));
   assert.equal((await s.db()`select status from tour_holds where id=${unattached}`)[0].status,'new');
   assert.equal((await s.db()`select status from tour_holds where id=${cancelled}`)[0].status,'cancelled');
   if (past) assert.equal((await s.db()`select status from tour_holds where slot_id=${past.id}`)[0].status,'new');
   const expected=operation.startsWith('generic')?[]:statuses.map((status,i)=>['email',{to:i%2?f.families[1]+'@example.com':'routed@example.com',subject:'A Trinity tour time was cancelled',template:'tour.school-cancelled'}]);
   const order = (a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
   assert.deepEqual([...calls].sort(order),expected.sort(order));
   if (rule && !operation.endsWith('series')) await s.deleteSeries(rule);
   if (past) await s.db()`delete from tour_slots where id=${past.id}`;
  }
 });
 test('fixed fixture snapshots characterize admin, family and website shapes and their different capacity perspectives', async t => {
  const f=await fixture(t);
  const published=await s.db()`select id from schedule_series where published`;
  const publishedSlots=await s.db()`select id from tour_slots where published`;
  await s.db()`update tour_slots set published=false`;
  await s.db()`update schedule_series set published=false`;
  t.after(async()=>{
   await s.db()`update schedule_series set published=true where id=any(${published.map(x=>x.id)}::uuid[])`;
   await s.db()`update tour_slots set published=true where id=any(${publishedSlots.map(x=>x.id)}::uuid[])`;
  });
  const a=await f.slot({capacity:3}), b=await f.slot({start:'01:01',end:'01:31',capacityUnit:'families',capacity:2}), hidden=await f.slot({start:'01:02',end:'01:32',published:false});
  await f.hold(a.id); await f.hold(a.id,undefined,'confirmed'); await f.hold(a.id,f.families[1],'cancelled');
  await f.hold(b.id); await f.hold(b.id); await f.hold(hidden.id,undefined,'confirmed');
  await f.hold(null,undefined,'proposed','other',{proposed_date:'2027-01-08',proposed_start:'09:00',proposed_end:'10:00'});
  const summary=(await s.listTourSlotSummary({today})).filter(x=>f.slots.includes(x.id));
  const admin=(await s.listAdminTours()).filter(x=>f.families.some(id=>x.email===id+'@example.com'));
  const family=await s.familyTourView(f.families[0],today), other=await s.familyTourView(f.families[2],today);
  const website=await s.websiteTourSlots(today);
  const normalize=value=>JSON.parse(JSON.stringify(value).replaceAll(f.families[0],'FAMILY').replaceAll(f.families[1],'OTHER').replaceAll(f.families[2],'VIEWER').replaceAll(a.id,'PEOPLE').replaceAll(b.id,'FAMILIES').replaceAll(hidden.id,'HIDDEN').replace(/"id":"[a-f0-9-]{36}"/g,'"id":"HOLD"'));
  const result=normalize({summary,admin,family:{...family,slots:family.slots.filter(x=>f.slots.includes(x.id))},other:{...other,slots:other.slots.filter(x=>f.slots.includes(x.id))},website:{...website,slots:website.slots.filter(x=>summary.some(y=>y.when===x.when))}});
  const path=new URL('./fixtures/booking-views.json',import.meta.url);
  if(process.env.UPDATE_TOUR_FIXTURE) writeFileSync(path,JSON.stringify(result,null,2)+'\n');
  assert.deepEqual(result,JSON.parse(readFileSync(path,'utf8')));
 });
 test.after(async()=>{await s.db().end();});
}
