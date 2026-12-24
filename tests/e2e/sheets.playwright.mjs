import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { db, defaultTourTime, listSeries, listTourSlotSummary, schoolYearOf } from '@tca/school';
const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4323';
const seed = JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json', 'utf8'));
const rule = (await listSeries())[0], slot = (await listTourSlotSummary()).find(s => !s.seriesId);
// Tours are calendar items now: a one-off time and one date of the weekly tour, each opened on its month.
const [ruleDate] = await db()`select id, slot_date::text as date from tour_slots where series_id = ${rule.id} order by slot_date limit 1`;
const tours = '/admin/calendar?type=tour';
const monthOf = date => `${tours}&m=${date.slice(0, 7)}`;
const itemHref = (date, id) => `${monthOf(date)}&item=${encodeURIComponent(`tour:${id}`)}`;
// The Status node heading a family's timeline: titled with the family's milestone (Tour proposed, Tour scheduled, ...), the date in its detail line.
const statusShows = async (card, title, date) => { await card.locator('.ns-t').getByText(title, { exact: true }).waitFor(); await card.locator('.ns-d').getByText(date, { exact: false }).waitFor(); };
// The family sheet's Tour row (Application, Stage and other rows wrap the same way).
const tourRow = sheet => sheet.locator('.kv > div').filter({ has: sheet.page().locator('dt').getByText('Tour', { exact: true }) }).locator('dd.kv-wrap');
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH || undefined,args:['--no-sandbox']});
try {
 // A family emailed asking for a different day than the one we proposed (Michelle's case):
 // the office changes the proposed time right from the family's sheet, then books it once they agree.
 {
  const megan={id:randomUUID(),email:`megan-${Date.now()}@example.com`,name:'Megan Swann'}, hold=randomUUID(), other={id:randomUUID(),email:`omar-${Date.now()}@example.com`,name:'Omar Reyes'}, otherHold=randomUUID();
  for(const row of [megan,other]) {
   await db()`insert into families (id, name, email, phone, password_hash, roles) values (${row.id}, ${row.name}, ${row.email}, '', '', ${['prospect']})`;
   await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, roles) values (${randomUUID()}, ${row.id}, ${row.email}, true, ${new Date().toISOString()}, ${[]})`;
  }
  await db()`insert into tour_holds (id, family_id, kind, status, family_name, email, other_time, head_count, proposed_date, proposed_start, proposed_end)
   values (${hold}, ${megan.id}, 'other', 'proposed', ${megan.name}, ${megan.email}, 'Wed · Morning', 2, '2028-12-06', '08:00', '08:45')`;
  await db()`insert into tour_holds (id, family_id, kind, status, family_name, email, other_time, head_count) values (${otherHold}, ${other.id}, 'other', 'new', ${other.name}, ${other.email}, 'Thu · Afternoon', 1)`;
  try {
   // Phone first (layout only), then the full flow on desktop, which moves and books the time.
   for(const width of [390,1440]) {
    const context=await browser.newContext({viewport:{width,height:width===1440?1000:844}});
    await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
    await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
    const page=await context.newPage(); page.setDefaultTimeout(10000);
    const sheet=()=>page.locator('.ssheet:visible');
    // The Families sheet's tour form opens in a panel stacked over the family's sheet.
    const stack=()=>page.locator('.ssheet-stack:visible');
    await page.goto(`${base}/admin/families?family=${megan.id}`,{waitUntil:'networkidle'});
    const card=sheet().locator('.next-step');
    await statusShows(card,'Tour proposed','Wednesday, December 6, 2028');
    // The Tour row wraps instead of cutting the time off at the sheet edge.
    const tour=tourRow(sheet());
    assert.match(await tour.innerText(),/December 6, 2028, 8:00/);
    assert.ok(await tour.evaluate(node=>node.scrollWidth<=node.clientWidth+1),`Tour row fits at ${width}`);
    if(width===390) { await context.close(); continue; }
    await card.getByRole('link',{name:'Change time',exact:true}).click();
    await page.waitForURL(url=>url.searchParams.get('tour')==='1'&&url.searchParams.get('family')===megan.id);
    // The form is stacked over the family's sheet, which stays as it was beneath.
    await stack().locator('.tt-now').getByText(/^We proposed /).waitFor();
    await stack().getByRole('heading',{name:'Propose a new time',exact:true}).waitFor();
    assert.equal(await page.locator('.fd-sheet:visible .next-step .ns-acts').count(),1,'the family sheet stays beneath');
    assert.equal(await sheet().locator('[name=date]').inputValue(),'2028-12-06','starts from the proposed time');
    assert.equal(await sheet().locator('[name=start]').inputValue(),'08:00');
    await sheet().getByText('replacing the one we proposed',{exact:false}).waitFor();
    // Cancel goes back to the family's sheet.
    await sheet().getByRole('link',{name:'Cancel',exact:true}).click();
    await page.waitForURL(url=>!url.searchParams.has('tour')&&url.searchParams.get('family')===megan.id);
    await sheet().locator('.next-step').getByRole('link',{name:'Change time',exact:true}).waitFor();
    // Propose January 13 instead: the family is emailed the new time to accept.
    await sheet().locator('.next-step').getByRole('link',{name:'Change time',exact:true}).click();
    await sheet().locator('[name=date]').fill('2029-01-13');
    await sheet().getByRole('button',{name:'Propose new time',exact:true}).click();
    await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
    await statusShows(sheet().locator('.next-step'),'Tour proposed','Saturday, January 13, 2029');
    const [moved]=await db()`select kind, status, proposed_date::text as date, proposed_start, proposed_end from tour_holds where id=${hold}`;
    assert.deepEqual({...moved},{kind:'other',status:'proposed',date:'2029-01-13',proposed_start:'08:00',proposed_end:'08:45'});
    // They agreed by email: book it outright (a checkbox turns the one send button into Book tour).
    const bookTour=async()=>{await stack().getByLabel('They’ve already agreed: book it now',{exact:true}).check();await stack().getByRole('button',{name:'Book tour',exact:true}).click();};
    await sheet().locator('.next-step').getByRole('link',{name:'Change time',exact:true}).click();
    assert.equal(await sheet().locator('[name=date]').inputValue(),'2029-01-13');
    await bookTour();
    await page.getByText('Tour booked. They were emailed the confirmation.',{exact:true}).waitFor();
    await statusShows(sheet().locator('.next-step'),'Tour scheduled','Saturday, January 13, 2029');
    const [booked]=await db()`select h.kind, h.status, s.slot_date::text as date, s.start_time from tour_holds h join tour_slots s on s.id=h.slot_id where h.id=${hold}`;
    assert.deepEqual({...booked},{kind:'slot',status:'confirmed',date:'2029-01-13',start_time:'08:00'});
    // Booked, they wrote again asking for the next week: move the booked tour from the same card.
    const changeTime=()=>sheet().locator('.next-step').getByRole('link',{name:'Change time',exact:true}).click();
    const privateAt=date=>db()`select id from tour_slots where slot_date=${date} and slot_type='private_tour'`;
    await changeTime();
    await stack().locator('.tt-now').getByText(/^Booked for /).waitFor();
    assert.equal(await sheet().locator('[name=date]').inputValue(),'2029-01-13','starts from the booked time');
    await stack().getByText('Moves the tour to this time now and emails them the new time.',{exact:true}).waitFor();
    await stack().getByRole('button',{name:'Cancel tour',exact:true}).waitFor();
    await sheet().locator('[name=date]').fill('2029-01-20');
    await sheet().getByRole('button',{name:'Move tour',exact:true}).click();
    await page.getByText('Tour moved. They were emailed the new time.',{exact:true}).waitFor();
    await statusShows(sheet().locator('.next-step'),'Tour scheduled','Saturday, January 20, 2029');
    assert.equal((await privateAt('2029-01-13')).length,0,'the old time is released');
    const [movedTour]=await db()`select h.kind, h.status, s.slot_date::text as date from tour_holds h join tour_slots s on s.id=h.slot_id where h.id=${hold}`;
    assert.deepEqual({...movedTour},{kind:'slot',status:'confirmed',date:'2029-01-20'});
    // Or send it back to them as a proposal: the booked time is freed until they accept.
    await changeTime();
    await sheet().locator('[name=date]').fill('2029-01-27');
    await stack().getByLabel('Keep it booked: move it now',{exact:true}).uncheck();
    await stack().getByText('The booked time is freed until they do',{exact:false}).waitFor();
    await sheet().getByRole('button',{name:'Propose new time',exact:true}).click();
    await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
    await statusShows(sheet().locator('.next-step'),'Tour proposed','Saturday, January 27, 2029');
    assert.equal((await privateAt('2029-01-20')).length,0);
    const [reproposed]=await db()`select kind, status, slot_id, proposed_date::text as date from tour_holds where id=${hold}`;
    assert.deepEqual({...reproposed},{kind:'other',status:'proposed',slot_id:null,date:'2029-01-27'});
    await changeTime();
    await bookTour();
    await page.getByText('Tour booked. They were emailed the confirmation.',{exact:true}).waitFor();
    // An old Calendar → RSVPs link to the booked tour opens the same form.
    await page.goto(`${base}/admin/calendar/rsvps?reply=${hold}`,{waitUntil:'networkidle'});
    assert.equal(page.url(),`${base}/admin/families?family=${megan.id}&tour=1`);
    await sheet().getByRole('button',{name:'Move tour',exact:true}).waitFor();
    assert.equal(await sheet().locator('[name=date]').inputValue(),'2029-01-27');
    // The family's page: cancel it (a confirmation says no email goes out), then set it up again.
    await page.goto(`${base}/admin/families/${megan.id}`,{waitUntil:'networkidle'});
    await page.locator('.next-step:visible').getByRole('link',{name:'Change time',exact:true}).click();
    await sheet().getByRole('button',{name:'Cancel tour',exact:true}).click();
    const confirmCancel=page.getByRole('alertdialog'); await confirmCancel.getByText('No email is sent',{exact:false}).waitFor();
    await confirmCancel.getByRole('button',{name:'Cancel tour',exact:true}).click();
    await page.getByText('Tour cancelled. No email was sent.',{exact:true}).waitFor();
    assert.equal((await db()`select status from tour_holds where id=${hold}`)[0].status,'cancelled');
    const again=page.locator('.next-step:visible');
    await statusShows(again,'Tour cancelled','Saturday, January 27, 2029');
    await again.getByRole('link',{name:'Propose a time',exact:true}).click();
    await sheet().getByText('Cancelled',{exact:true}).waitFor();
    assert.equal(await sheet().getByRole('button',{name:'Cancel tour',exact:true}).count(),0);
    await sheet().locator('[name=date]').fill('2029-02-03');
    await sheet().getByRole('button',{name:'Propose time',exact:true}).click();
    await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
    await statusShows(page.locator('.next-step:visible'),'Tour proposed','Saturday, February 3, 2029');
    assert.equal((await privateAt('2029-01-27')).length,0,'no private time left behind');
    // A new request is listed atop the Calendar, and opens on the family's sheet.
    await page.goto(`${base}/admin/calendar`,{waitUntil:'networkidle'});
    await page.locator('.cal-ask:visible').getByRole('link',{name:other.name,exact:true}).click();
    await page.waitForURL(url=>url.pathname==='/admin/families'&&url.searchParams.get('family')===other.id);
    await stack().getByRole('button',{name:'Decline',exact:true}).waitFor();
    // The full family page answers it the same way.
    await page.goto(`${base}/admin/families/${other.id}`,{waitUntil:'networkidle'});
    await page.locator('.next-step:visible').getByRole('link',{name:'Propose a time',exact:true}).click();
    await sheet().getByRole('button',{name:'Propose time',exact:true}).waitFor();
    assert.equal(await sheet().getByText('We proposed',{exact:true}).count(),0);
    // A new request starts at the usual tour time (the active tour schedule's, else 9–10 AM).
    const usual=await defaultTourTime();
    assert.deepEqual([await sheet().locator('[name=start]').inputValue(),await sheet().locator('[name=end]').inputValue()],[usual.start,usual.end]);
    await sheet().locator('[name=date]').fill('2029-01-14');
    await sheet().getByRole('button',{name:'Propose time',exact:true}).click();
    await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
    await page.locator('.next-step:visible').getByRole('link',{name:'Change time',exact:true}).waitFor();
    // Proposed, so no longer listed atop the Calendar; an old RSVPs link to it opens the family's sheet to change it.
    await page.goto(`${base}/admin/calendar`,{waitUntil:'networkidle'});
    assert.equal(await page.locator('.cal-ask').getByRole('link',{name:other.name}).count(),0);
    await page.goto(`${base}/admin/calendar/rsvps?reply=${otherHold}`,{waitUntil:'networkidle'});
    await stack().locator('.tt-now').getByText(/^We proposed /).waitFor();
    assert.equal(await sheet().locator('[name=date]').inputValue(),'2029-01-14');
    await context.close();
   }
   console.log('tour request sheet: change, propose and book checks passed');
  } finally {
   const slots=(await db()`select slot_id from tour_holds where id in (${hold}, ${otherHold}) and slot_id is not null`).map(row=>row.slot_id);
   await db()`delete from tour_holds where id in (${hold}, ${otherHold})`;
   if(slots.length) await db()`delete from tour_slots where id = any(${slots}::uuid[])`;
   await db()`delete from family_emails where family_id in (${megan.id}, ${other.id})`;
   await db()`delete from families where id in (${megan.id}, ${other.id})`;
   await db()`delete from tour_slots s where s.slot_type='private_tour' and s.slot_date between '2029-01-01' and '2029-02-28' and not exists (select 1 from tour_holds h where h.slot_id=s.id)`;
  }
 }
 // A prospect with no tour (Michelle's case: "Nothing to do right now"): the office proposes or books one from the card.
 // Works for a portal family, an email-only inquiry (a portal record is started for its email) and on the full family page.
 {
  const stamp=Date.now(), sarah={id:randomUUID(),email:`sarah-${stamp}@example.com`,name:'Sarah Stroupe'}, page3={id:randomUUID(),email:`paige-${stamp}@example.com`,name:'Paige Lund'};
  const inquiry={id:randomUUID(),email:`ivy-${stamp}@example.com`,name:'Ivy Hart'};
  for(const row of [sarah,page3]) {
   await db()`insert into families (id, name, email, phone, password_hash, roles) values (${row.id}, ${row.name}, ${row.email}, '', '', ${['prospect']})`;
   await db()`insert into family_emails (id, family_id, email, is_primary, verified_at, roles) values (${randomUUID()}, ${row.id}, ${row.email}, true, ${new Date().toISOString()}, ${[]})`;
  }
  // Answered a day ago: nothing waits on the office.
  for(const row of [{...sarah,id:randomUUID()},inquiry]) await db()`insert into inquiries (id, name, email, contact_type, source, status, contacted_at, contacted_by, created_at)
   values (${row.id}, ${row.name}, ${row.email}, 'inquiry', 'inquiry', 'contacted', ${new Date(stamp-86400000).toISOString()}, 'office@example.com', ${new Date(stamp-2*86400000).toISOString()})`;
  const emails=[sarah.email,page3.email,inquiry.email];
  const familyIds=async()=>(await db()`select id from families where lower(email) = any(${emails})`).map(row=>row.id);
  try {
   const context=await browser.newContext({viewport:{width:1440,height:1000}});
   await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
   await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
   const page=await context.newPage(); page.setDefaultTimeout(10000);
   const sheet=()=>page.locator('.ssheet:visible');
   const usual=await defaultTourTime();
   // Portal family, Families sheet: Propose time.
   await page.goto(`${base}/admin/families?family=${sarah.id}`,{waitUntil:'networkidle'});
   // Nothing waits on the office: the Status node says where they are (the header has no badge) with no buttons; the Tour row offers a tour.
   await sheet().locator('.next-step .ns-t').getByText('Inquired',{exact:true}).waitFor();
   assert.equal(await sheet().locator('.sh-tt .badge').count(),0,'no status badge in the header');
   assert.equal(await sheet().locator('.next-step .ns-acts').count(),0,'no step buttons when nothing waits on the office');
   assert.equal(await sheet().getByRole('link',{name:'Propose a tour time',exact:true}).count(),1,'offered once, in the Tour row');
   await tourRow(sheet()).getByRole('link',{name:'Propose a tour time',exact:true}).click();
   await page.waitForURL(url=>url.searchParams.get('tour')==='1'&&url.searchParams.get('family')===sarah.id);
   const stack=page.locator('.ssheet-stack:visible');
   await stack.locator('.tt-form').waitFor();
   await stack.getByRole('heading',{name:'Propose a tour time',exact:true}).waitFor();
   assert.equal(await page.locator('.fd-sheet:visible').count(),1,'the family sheet stays beneath');
   assert.deepEqual([await sheet().locator('[name=start]').inputValue(),await sheet().locator('[name=end]').inputValue()],[usual.start,usual.end],'starts at the usual tour time');
   assert.equal(await sheet().getByRole('button',{name:'Decline',exact:true}).count(),0,'nothing to decline');
   await sheet().getByText(`Emails ${sarah.email} the time to accept in the portal.`,{exact:true}).waitFor();
   await sheet().locator('[name=date]').fill('2029-03-06');
   await sheet().getByRole('button',{name:'Propose time',exact:true}).click();
   await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
   await statusShows(sheet().locator('.next-step'),'Tour proposed','Tuesday, March 6, 2029');
   await sheet().locator('.next-step').getByRole('link',{name:'Change time',exact:true}).waitFor();
   const sarahHolds=await db()`select kind, status, proposed_date::text as date, proposed_start from tour_holds where family_id=${sarah.id}`;
   assert.deepEqual(sarahHolds.map(row=>({...row})),[{kind:'other',status:'proposed',date:'2029-03-06',proposed_start:usual.start}]);
   // Email-only inquiry, Families sheet: Book it.
   await page.goto(`${base}/admin/families?family=${inquiry.id}`,{waitUntil:'networkidle'});
   assert.equal(await sheet().getByRole('link',{name:'Propose a tour time',exact:true}).count(),1,'offered once, in the Tour row');
   await tourRow(sheet()).getByRole('link',{name:'Propose a tour time',exact:true}).click();
   await sheet().getByText('(they sign in with this email)',{exact:false}).waitFor();
   await sheet().locator('[name=date]').fill('2029-03-07');
   await stack.getByLabel('They’ve already agreed: book it now',{exact:true}).check();
   await stack.getByRole('button',{name:'Book tour',exact:true}).click();
   await page.getByText('Tour booked. They were emailed the confirmation.',{exact:true}).waitFor();
   await statusShows(sheet().locator('.next-step'),'Tour scheduled','Wednesday, March 7, 2029');
   const [ivy]=await db()`select f.id, f.password_hash, h.kind, h.status, s.slot_date::text as date from families f join tour_holds h on h.family_id=f.id join tour_slots s on s.id=h.slot_id where f.email=${inquiry.email}`;
   assert.deepEqual([ivy.password_hash,ivy.kind,ivy.status,ivy.date],['','slot','confirmed','2029-03-07']);
   assert.equal(await sheet().getByText('Created a portal account',{exact:true}).count(),0,'a record staff started is not an account until they sign in');
   // Full family page: the card shows the button too (it used to hide "nothing to do"), and books from the same sheet.
   await page.goto(`${base}/admin/families/${page3.id}`,{waitUntil:'networkidle'});
   await page.locator('.next-step:visible').getByRole('link',{name:'Propose a tour time',exact:true}).click();
   await sheet().getByText('No tour yet',{exact:true}).waitFor();
   await sheet().locator('[name=date]').fill('2029-03-08');
   await sheet().getByRole('button',{name:'Propose time',exact:true}).click();
   await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
   await statusShows(page.locator('.next-step:visible'),'Tour proposed','Thursday, March 8, 2029');
   // Opening ?tour=1 again shows that tour to change, never a second new one.
   await page.goto(`${base}/admin/families/${page3.id}?tour=1`,{waitUntil:'networkidle'});
   await sheet().getByText('We proposed',{exact:true}).waitFor();
   assert.equal((await db()`select 1 from tour_holds where family_id=${page3.id}`).length,1);
   await context.close();
   console.log('propose a tour time: no-tour prospects (account, email-only, full page) checks passed');
  } finally {
   const ids=await familyIds();
   const slots=(await db()`select slot_id from tour_holds where family_id = any(${ids}::uuid[]) and slot_id is not null`).map(row=>row.slot_id);
   await db()`delete from tour_holds where family_id = any(${ids}::uuid[])`;
   if(slots.length) await db()`delete from tour_slots where id = any(${slots}::uuid[]) and slot_type='private_tour'`;
   await db()`delete from inquiries where lower(email) = any(${emails})`;
   await db()`delete from families where id = any(${ids}::uuid[])`;
  }
 }
 // A family with a booked tour that also asked for another time: the Calendar's note opens that request, not the booked tour.
 // A time the server refuses says so inside the tour form, with what was typed still there.
 {
  const both={id:randomUUID(),email:`both-${Date.now()}@example.com`,name:'Bea Both-E2E'}, slotId=randomUUID(), bookedHold=randomUUID(), ask=randomUUID();
  await db()`insert into families (id, name, email, phone, password_hash, roles) values (${both.id}, ${both.name}, ${both.email}, '', '', ${['prospect']})`;
  await db()`insert into family_emails (id, family_id, email, is_primary, roles) values (${randomUUID()}, ${both.id}, ${both.email}, true, ${[]})`;
  await db()`insert into tour_slots (id, slot_date, start_time, end_time, capacity, capacity_unit, slot_type, published) values (${slotId}, '2029-04-10', '09:00', '10:00', 1, 'families', 'private_tour', false)`;
  await db()`insert into tour_holds (id, family_id, slot_id, kind, status, family_name, email, head_count) values (${bookedHold}, ${both.id}, ${slotId}, 'slot', 'confirmed', ${both.name}, ${both.email}, 2)`;
  await db()`insert into tour_holds (id, family_id, kind, status, family_name, email, other_time, head_count) values (${ask}, ${both.id}, 'other', 'new', ${both.name}, ${both.email}, 'Thu · Afternoon', 2)`;
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  try {
   await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
   await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
   const page=await context.newPage(); page.setDefaultTimeout(10000);
   const family=page.locator('.fd-sheet:visible'), stack=page.locator('.ssheet-stack:visible'), alerts=page.locator('.alert-err:visible');
   const asks=page.locator('.cal-ask:visible').getByRole('link',{name:both.name,exact:true});
   const past='Fix 1 fields to save.';
   // The refused form: the error once, in the stacked form; what was typed kept.
   const refused=async(message)=>{
    await stack.locator('.tt-form .alert-err').getByText(past,{exact:false}).waitFor();
    assert.equal(await alerts.count(),1,'the error shows only in the tour form');
    assert.equal(await stack.locator('[name=date]').inputValue(),'2020-01-02');
    assert.equal(await stack.locator('[name=start]').inputValue(),'11:15');
    assert.equal(await stack.locator('[name=message]').inputValue(),message);
   };
   const type=async(date,message)=>{
    await stack.locator('[name=date]').fill(date); await stack.locator('[name=start]').fill('11:15'); await stack.locator('[name=end]').fill('12:00');
    await stack.locator('[name=message]').fill(message);
   };
   await page.goto(`${base}/admin/calendar`,{waitUntil:'networkidle'});
   await asks.click();
   await page.waitForURL(url=>url.pathname==='/admin/families'&&url.searchParams.get('family')===both.id);
   await stack.getByRole('heading',{name:'Propose a tour time',exact:true}).waitFor();
   assert.equal(await stack.locator('.tt-form [name=id]').inputValue(),ask,'the open request, not the booked tour');
   await stack.getByText('They asked for Thu · Afternoon',{exact:false}).waitFor();
   await stack.getByRole('button',{name:'Decline',exact:true}).waitFor();
   await type('2020-01-02','For the request');
   await stack.getByRole('button',{name:'Propose time',exact:true}).click();
   await refused('For the request');
   assert.equal(await stack.locator('.tt-form [name=id]').inputValue(),ask,'still the request');
   // Escape returns to the family's sheet, with no error left on it. Its own Change time is the booked tour.
   await page.keyboard.press('Escape');
   await page.waitForURL(url=>!url.searchParams.has('tour')&&url.searchParams.get('family')===both.id);
   await stack.waitFor({state:'hidden'});
   assert.equal(await alerts.count(),0);
   await family.locator('.next-step').getByRole('link',{name:'Change time',exact:true}).click();
   await stack.getByRole('heading',{name:'Change the tour',exact:true}).waitFor();
   assert.equal(await stack.locator('.tt-form [name=id]').inputValue(),bookedHold);
   // Refused as a proposal, the booked tour's checkbox stays off, so sending again still proposes.
   await stack.getByLabel('Keep it booked: move it now',{exact:true}).uncheck();
   await type('2020-01-02','For the booked tour');
   await stack.getByRole('button',{name:'Propose new time',exact:true}).click();
   await refused('For the booked tour');
   assert.equal(await stack.getByLabel('Keep it booked: move it now',{exact:true}).isChecked(),false,'their choice is kept');
   // The full family page keeps the error in its tour sheet too.
   await page.goto(`${base}/admin/families/${both.id}?tour=1`,{waitUntil:'networkidle'});
   const tourSheet=page.locator('.ssheet:visible');
   await tourSheet.locator('[name=date]').fill('2020-01-02');
   await tourSheet.getByRole('button',{name:'Move tour',exact:true}).click();
   await tourSheet.locator('.alert-err').getByText(past,{exact:false}).waitFor();
   assert.equal(await alerts.count(),1);
   // Answered from the Calendar, the request leaves the note; the booked tour is untouched.
   await page.goto(`${base}/admin/calendar`,{waitUntil:'networkidle'});
   await asks.click();
   await stack.getByRole('heading',{name:'Propose a tour time',exact:true}).waitFor();
   await type('2029-04-12','');
   await stack.getByRole('button',{name:'Propose time',exact:true}).click();
   await page.getByText('Time proposed. They were emailed it to accept.',{exact:true}).waitFor();
   const holds=await db()`select h.id, h.status, coalesce(s.slot_date, h.proposed_date)::text as date from tour_holds h left join tour_slots s on s.id=h.slot_id where h.family_id=${both.id}`;
   assert.deepEqual(Object.fromEntries(holds.map(row=>[row.id,[row.status,row.date]])),{[bookedHold]:['confirmed','2029-04-10'],[ask]:['proposed','2029-04-12']});
   await page.goto(`${base}/admin/calendar`,{waitUntil:'networkidle'});
   assert.equal(await page.locator('.cal-ask').getByRole('link',{name:both.name}).count(),0,'no longer listed');
   // A refused child still says so in the child form alone.
   await page.goto(`${base}/admin/families?family=${both.id}&child=new`,{waitUntil:'networkidle'});
   await stack.locator('.child-form').evaluate(form=>{form.noValidate=true;form.querySelectorAll('[required]').forEach(input=>input.removeAttribute('required'));});
   await stack.locator('.child-form button.btn-p').click();
   await stack.locator('.child-form .alert-err').waitFor();
   assert.equal(await alerts.count(),1);
   console.log('booked tour and open request: Calendar opens the request, errors stay in the form checks passed');
  } finally {
   await context.close();
   await db()`delete from tour_holds where family_id=${both.id}`;
   await db()`delete from tour_slots where id=${slotId}`;
   await db()`delete from family_emails where family_id=${both.id}`;
   await db()`delete from families where id=${both.id}`;
  }
 }
 // A family already at the school sits in Prospects (the Vaughans' case): Mark as enrolled from their sheet opens the child form over it,
 // set to Enrolled on their first child; saving enrolls that child and moves the family to Enrolled, no email.
 {
  const year=schoolYearOf();
  const fam={id:randomUUID(),email:`vaughan-${Date.now()}@example.com`,name:'Casey Vaughan-E2E'}, older=randomUUID(), younger=randomUUID(), app=randomUUID(), inquiry=randomUUID();
  await db()`insert into families (id, name, email, phone, password_hash, roles) values (${fam.id}, ${fam.name}, ${fam.email}, '', '', ${['prospect']})`;
  await db()`insert into family_emails (id, family_id, email, is_primary, roles) values (${randomUUID()}, ${fam.id}, ${fam.email}, true, ${[]})`;
  await db()`insert into children (id, family_id, kind, name, grade, school_year, position) values (${older}, ${fam.id}, 'prospective', 'Avery Vaughan-E2E', 'Rising 6th', ${year}, 0), (${younger}, ${fam.id}, 'prospective', 'Blake Vaughan-E2E', 'Rising 2nd', ${year}, 1)`;
  await db()`insert into applications (id, family_id, email, name, school_year, status, status_by_staff, students, source) values (${app}, ${fam.id}, ${fam.email}, ${fam.name}, ${year}, 'accepted', true,
   ${db().json([{name:'Avery Vaughan-E2E',grade:'Rising 6th',currentSchool:'',childId:older,schoolYear:year},{name:'Blake Vaughan-E2E',grade:'Rising 2nd',currentSchool:'',childId:younger,schoolYear:year}])}, 'formaloo')`;
  // Formaloo said "Family in ClassReach": the inquiry keeps already_family (digest suppression), but no badge shows.
  await db()`insert into inquiries (id, name, email, contact_type, source, status, created_at, prior_year, already_family) values (${inquiry}, ${fam.name}, ${fam.email}, 'interview', 'formaloo_interview', 'contacted', ${new Date(Date.now()-86400000).toISOString()}, true, true)`;
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  try {
   await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
   await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
   const page=await context.newPage(); page.setDefaultTimeout(10000);
   const sheet=()=>page.locator('.ssheet:visible');
   const emailsBefore=(await db()`select count(*)::int as n from email_log where recipient=${fam.email}`)[0].n;
   await page.goto(`${base}/admin/families?tab=prospects&q=Vaughan-E2E&family=${fam.id}`,{waitUntil:'networkidle'});
   assert.equal(await page.locator('main tr').filter({hasText:fam.name,visible:true}).count(),1,'listed under Prospects');
   // The accepted step's main button is Mark as enrolled now (Resend the link is the email one).
   await sheet().locator('.next-step').getByRole('link',{name:'Mark as enrolled',exact:true}).waitFor();
   assert.equal(await page.getByText('Already a family').count(),0,'no Already a family badge in the list or sheet');
   // The Status node says Accepted; Mark as enrolled is offered once (the node's button), and the node's buttons fit the sheet.
   await sheet().locator('.next-step .ns-t').getByText('Accepted',{exact:true}).waitFor();
   assert.equal(await sheet().getByRole('link',{name:'Mark as enrolled',exact:true}).count(),1,'offered once');
   const stepActs=sheet().locator('.next-step .ns-acts');
   assert.ok(await stepActs.evaluate(row=>{const box=row.getBoundingClientRect();return row.scrollWidth<=row.clientWidth+1&&[...row.querySelectorAll('a,button')].every(child=>child.getBoundingClientRect().right<=box.right+1);}),'Status actions fit the sheet');
   await sheet().locator('.next-step').getByRole('link',{name:'Mark as enrolled',exact:true}).click();
   await page.waitForURL(url=>url.searchParams.get('enroll')==='1'&&url.searchParams.get('family')===fam.id);
   // The child form is stacked over the family's sheet.
   const form=page.locator('.ssheet-stack:visible .child-form');
   await form.getByText('No email is sent to the family.',{exact:true}).waitFor();
   assert.equal(await form.locator('input[value=enroll-child]').isChecked(),true,'set to Enrolled');
   assert.equal(await form.locator('[name=id]').inputValue(),older,'their first child');
   assert.equal(await form.locator('[name=grade]').inputValue(),'6');
   assert.equal(await form.locator('[name=year]').inputValue(),year);
   // Cancel puts the step back (its button too).
   await form.getByRole('link',{name:'Cancel',exact:true}).click();
   await page.waitForURL(url=>!url.searchParams.has('enroll'));
   await sheet().locator('.next-step').getByRole('link',{name:'Mark as enrolled',exact:true}).click();
   await form.getByRole('button',{name:'Save and enroll',exact:true}).click();
   await page.getByText('Marked enrolled. No email was sent.',{exact:true}).waitFor();
   await page.waitForURL(url=>url.searchParams.get('tab')==='enrolled'&&url.searchParams.get('family')===fam.id);
   assert.equal(await page.locator('main tr').filter({hasText:fam.name,visible:true}).count(),1,'listed under Enrolled');
   await sheet().locator('.next-step .ns-t').getByText('Enrolled',{exact:true}).waitFor();
   // The Children row says where each child stands: Avery enrolled, Blake still prospective.
   await sheet().locator('.fd-kids').getByText(`Grade 6 · Enrolled ${year}`,{exact:true}).waitFor();
   await sheet().locator('.fd-kids').getByText(`Grade 2 · Prospective ${year}`,{exact:true}).waitFor();
   await page.goto(`${base}/admin/families?tab=prospects&q=Vaughan-E2E`,{waitUntil:'networkidle'});
   assert.equal(await page.locator('main tr').filter({hasText:fam.name,visible:true}).count(),0,'gone from Prospects');
   const rows=await db()`select e.status, e.grade, c.kind from children c left join enrollments e on e.child_id=c.id where c.family_id=${fam.id} order by c.position`;
   assert.deepEqual(rows.map(row=>[row.status,row.grade,row.kind]),[['enrolled','6','student'],[null,null,'prospective']]);
   assert.equal((await db()`select count(*)::int as n from email_log where recipient=${fam.email}`)[0].n,emailsBefore,'no email to the family');
   console.log('mark as enrolled: prospect sheet child form to Enrolled tab checks passed');
  } finally {
   await context.close();
   await db()`delete from applications where id=${app}`;
   await db()`delete from inquiries where id=${inquiry}`;
   await db()`delete from families where id=${fam.id}`;
  }
 }
 // Michelle's ask: enter a prospective family's children by hand (over the Families sheet, and on the family page), fix or remove one,
 // then Mark as enrolled starts from them. Nobody is emailed.
 {
  const fam={id:randomUUID(),email:`addchild-${Date.now()}@example.com`,name:'Robin Addchild-E2E'};
  await db()`insert into families (id, name, email, phone, password_hash, roles) values (${fam.id}, ${fam.name}, ${fam.email}, '', '', ${['prospect']})`;
  await db()`insert into family_emails (id, family_id, email, is_primary, roles) values (${randomUUID()}, ${fam.id}, ${fam.email}, true, ${[]})`;
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  try {
   await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
   await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
   const page=await context.newPage(); page.setDefaultTimeout(10000);
   const sheet=()=>page.locator('.ssheet:visible');
   const emailsBefore=(await db()`select count(*)::int as n from email_log`)[0].n;
   // The Families sheet's Children row: Add child opens the child form over the sheet (Status: Prospective); Cancel closes it.
   await page.goto(`${base}/admin/families?tab=prospects&q=Addchild-E2E&family=${fam.id}`,{waitUntil:'networkidle'});
   const childForm=sheet().locator('.child-form');
   await sheet().getByRole('link',{name:'Add child',exact:true}).click();
   await childForm.getByText('This records a prospective child on the family. It does not enroll them or send any email.',{exact:true}).waitFor();
   await childForm.getByRole('link',{name:'Cancel',exact:true}).click();
   await page.waitForURL(url=>!url.searchParams.has('child'));
   await childForm.waitFor({state:'detached'});
   await sheet().getByRole('link',{name:'Add child',exact:true}).click();
   assert.equal(await childForm.locator('input[value=child]').isChecked(),true,'a new child starts as Prospective');
   await childForm.getByRole('button',{name:'Save',exact:true}).click();
   assert.equal(await childForm.locator('[name=first]').evaluate(input=>input.validity.valueMissing),true,'a name is required');
   await childForm.locator('[name=first]').fill('Sky');
   await childForm.locator('[name=last]').fill('Addchild');
   await childForm.locator('[name=grade]').selectOption('3');
   await childForm.getByRole('button',{name:'Save',exact:true}).click();
   await page.getByText('Child saved. No email was sent.',{exact:true}).waitFor();
   await sheet().locator('dd').getByRole('link',{name:'Sky Addchild',exact:true}).waitFor();
   await sheet().locator('.fd-kids').getByText('Grade 3 · Prospective',{exact:false}).waitFor();
   // A second, added by mistake, then removed from the family page (with a confirm).
   await sheet().getByRole('link',{name:'Add child',exact:true}).click();
   await childForm.locator('[name=first]').fill('Typo');
   await childForm.locator('[name=grade]').selectOption('K');
   await childForm.getByRole('button',{name:'Save',exact:true}).click();
   await page.getByText('Child saved. No email was sent.',{exact:true}).waitFor();
   await page.goto(`${base}/admin/families/${fam.id}`,{waitUntil:'networkidle'});
   const panel=page.locator('section.panel',{has:page.getByRole('heading',{name:'Children',exact:true})});
   await panel.getByRole('link',{name:'Add child',exact:true}).waitFor();
   await panel.getByRole('link',{name:/Typo/}).click();
   await sheet().getByRole('heading',{name:'Edit child',exact:true}).waitFor();
   await sheet().getByRole('button',{name:'Remove',exact:true}).click();
   await page.getByRole('alertdialog').getByRole('button',{name:'Remove',exact:true}).click();
   await page.getByText('Child removed. No email was sent.',{exact:true}).waitFor();
   assert.equal(await panel.getByRole('link',{name:/Typo/}).count(),0);
   // Edit the first child's grade.
   await panel.getByRole('link',{name:/Sky Addchild/}).click();
   assert.equal(await sheet().locator('[name=grade]').inputValue(),'3');
   await sheet().locator('[name=grade]').selectOption('4');
   await sheet().getByRole('button',{name:'Save',exact:true}).click();
   await page.getByText('Child saved. No email was sent.',{exact:true}).waitFor();
   await panel.getByText('Grade 4',{exact:false}).waitFor();
   // Adding, removing and editing left only a prospective child: no enrollment, still a prospect, nothing emailed.
   const [held]=await db()`select (select count(*)::int from enrollments e join children c on c.id=e.child_id where c.family_id=${fam.id}) as enrollments,
    (select array_agg(kind) from children where family_id=${fam.id}) as kinds, (select roles from families where id=${fam.id}) as roles, (select count(*)::int from email_log) as emails`;
   assert.deepEqual({...held},{enrollments:0,kinds:['prospective'],roles:['prospect'],emails:emailsBefore});
   await page.goto(`${base}/admin/families?tab=prospects&q=Addchild-E2E`,{waitUntil:'networkidle'});
   assert.equal(await page.locator('main tr').filter({hasText:fam.name,visible:true}).count(),1,'still under Prospects');
   // Mark as enrolled starts from the hand-added child, with the grade staff picked.
   const [sky]=await db()`select id, school_year from children where family_id=${fam.id}`;
   await page.goto(`${base}/admin/families/${fam.id}?enroll=1`,{waitUntil:'networkidle'});
   assert.deepEqual(await sheet().locator('input[name=child]').evaluateAll(nodes=>nodes.map(node=>node.value)),[sky.id]);
   assert.equal(await sheet().locator(`[name="grade-${sky.id}"]`).inputValue(),'4');
   await sheet().locator('[name=year]').selectOption(sky.school_year);
   await sheet().getByRole('button',{name:'Mark as enrolled',exact:true}).click();
   await page.getByText('Marked enrolled. No email was sent.',{exact:true}).waitFor();
   const students=page.locator('section.panel',{has:page.getByRole('heading',{name:'Students',exact:true})});
   await students.getByRole('link',{name:/Sky Addchild/}).waitFor();
   const kids=await db()`select c.kind, c.name, e.grade, e.status from children c left join enrollments e on e.child_id=c.id where c.family_id=${fam.id}`;
   assert.deepEqual(kids.map(row=>[row.kind,row.name,row.grade,row.status]),[['student','Sky Addchild','4','enrolled']],'one student, no twin');
   assert.equal((await db()`select count(*)::int as n from email_log`)[0].n,emailsBefore,'no email from adding, editing, removing or enrolling');
   console.log('add child: prospect sheet and family page checks passed');
  } finally {
   await context.close();
   await db()`delete from families where id=${fam.id}`;
  }
 }
 for(const width of [1440,390]) {
  const context=await browser.newContext({viewport:{width,height:width===1440?1000:844}});
  await context.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
  const page=await context.newPage(); page.setDefaultTimeout(7000);
  const sheet=()=>page.locator('.ssheet:visible');
  const closed=async(path=tours)=>{
   await page.waitForURL(base+path);
   await page.locator('.ov:visible').waitFor({state:'hidden'});
   // Both responsive copies must agree, including the copy CSS currently conceals.
   assert.equal(await page.locator('.ov:not([hidden])').count(),0);
  };
  const openAdd=async()=>{
   await page.goto(base+tours,{waitUntil:'networkidle'});
   await page.getByRole('link',{name:'New',exact:true}).click();
   await sheet().waitFor(); await page.waitForURL(url=>url.searchParams.get('type')==='tour'&&/^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('new')||''));
  };
  await openAdd(); await sheet().getByRole('link',{name:'Close',exact:true}).click(); await closed();
  await openAdd(); await sheet().getByRole('link',{name:'Cancel',exact:true}).click(); await closed();
  for(const [date,id] of [[slot.date,slot.id],[ruleDate.date,ruleDate.id]]) {
   await page.goto(base+monthOf(date),{waitUntil:'networkidle'});
   await page.locator(`a[href="${itemHref(date,id)}"]:visible`).first().click(); await sheet().waitFor();
   await sheet().getByRole('link',{name:'Close',exact:true}).click(); await closed(monthOf(date));
  }
  await page.goto(base+monthOf(slot.date),{waitUntil:'networkidle'});
  await page.locator(`a[href="${itemHref(slot.date,slot.id)}"]:visible`).first().click(); await sheet().waitFor();
  await page.goBack(); await closed(monthOf(slot.date));
  await page.goForward(); await sheet().waitFor(); assert.equal(new URL(page.url()).searchParams.get('item'),`tour:${slot.id}`);
  await page.keyboard.press('Escape'); await closed(monthOf(slot.date));
  await openAdd();
  // Exercise history for an instant-rendered Add sheet too.
  await page.goBack(); await closed(); await page.goForward(); await sheet().waitFor();
  await page.keyboard.press('Escape'); await closed();
  await openAdd();
  // Mobile sheets occupy the full viewport, so dispatch the backdrop event directly there.
  if(width === 390) await page.locator('.ov-side:visible').dispatchEvent('click');
  else await page.locator('.ov-side:visible').click({position:{x:2,y:2}});
  await closed();
  // Shared primitive on a second page, including an edit + nested confirmation.
  await page.goto(base+'/admin/events',{waitUntil:'networkidle'});
  await page.getByRole('link',{name:'New event',exact:true}).first().click(); await sheet().waitFor();
  await sheet().getByRole('link',{name:'Close',exact:true}).click(); await closed('/admin/events');
  await page.goto(base+`/admin/documents?doc=${seed.publicDoc}`,{waitUntil:'networkidle'}); await sheet().waitFor();
  await sheet().getByLabel('Title',{exact:true}).fill('Keep this unsaved draft');
  await sheet().getByRole('link',{name:'Delete',exact:true}).click();
  const confirm=page.getByRole('alertdialog'); await confirm.waitFor();
  await page.keyboard.press('Escape'); await confirm.waitFor({state:'hidden'}); await sheet().waitFor();
  await page.waitForURL(url=>!url.searchParams.has('confirm'));
  assert.equal(new URL(page.url()).searchParams.has('confirm'),false);
  assert.equal(await sheet().getByLabel('Title',{exact:true}).inputValue(),'Keep this unsaved draft');
  await sheet().getByRole('link',{name:'Cancel',exact:true}).click(); await closed('/admin/documents');
  await context.addCookies([{name:'tca_family_session',value:seed.cookies.pat,url:base}]);
  await page.goto(base+'/tour?other=1',{waitUntil:'networkidle'}); await sheet().waitFor();
  await sheet().getByRole('link',{name:'Close',exact:true}).click(); await closed('/tour');
  await page.locator('form:visible [name=slotId]').first().waitFor({state:'visible'});
  await context.close(); console.log(`sheet URL, X, Cancel, Escape, backdrop and history checks passed at ${width}`);
 }
} finally {await browser.close(); await db().end();}
