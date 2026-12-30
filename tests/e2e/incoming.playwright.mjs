import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {db,dbReady} from '@tca/school';
const base=process.env.PORTAL_E2E_URL || 'http://127.0.0.1:4441';
const seed=JSON.parse(readFileSync(process.env.PERF_SEED || '/tmp/tca-e2e-seed.json','utf8'));
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH,args:['--no-sandbox']});
const ids=[];let contexts=[];
const shot=async(page,name,width)=>{if(process.env.PB_SHOTS){mkdirSync(process.env.PB_SHOTS,{recursive:true});await page.screenshot({path:`${process.env.PB_SHOTS}/${name}-${width}.png`,fullPage:true,animations:'disabled'});}};
try {
 await dbReady();
 for(const [type,prior,family,days]of [['interview',false,false,0],['visit',false,false,20],['newsletter',false,false,0],['teaching',true,false,200],['other',false,true,1],['inquiry',false,false,1]]){
 const id=randomUUID();ids.push(id);await db()`insert into inquiries(id,name,email,contact_type,source,created_at,prior_year,already_family)values(${id},${'PB '+type},${'pb-'+type+'@example.com'},${type},${type==='interview'?'formaloo_interview':type},${new Date(Date.now()-days*86400000).toISOString()},${prior},${family})`;}
 for(const width of [1440,390]){
 const context=await browser.newContext({viewport:{width,height:900}});contexts.push(context);
 await context.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
 await context.addCookies([{name:'tca_family_session',value:seed.cookies.office,url:base}]);
 const page=await context.newPage();page.on('pageerror',e=>console.error('PB browser error:',e.message));page.setDefaultTimeout(12000);const go=path=>page.goto(base+path,{waitUntil:'networkidle'});const rows=()=>page.locator('tr[data-row]:visible');const sheet=()=>page.locator('.ssheet:visible');
 await db()`update inquiries set status='new',contacted_at=null,contacted_by=null where id in ${db()(ids)}`;await db()`delete from inquiry_activity where inquiry_id in ${db()(ids)}`;
 // Incoming contacts are the Prospects tab of Families now. Each email-only inquiry is its own family row,
 // keyed by its id; old /admin/prospects links (filters and ?contact=) redirect there.
 const row=id=>page.locator(`tr[data-row="${id}"]:visible`);
 await go('/admin/prospects');assert.equal(new URL(page.url()).pathname+new URL(page.url()).search,'/admin/families?tab=prospects');assert.equal(await page.getByRole('tab',{name:'Prospects',exact:true}).getAttribute('aria-selected'),'true');await row(ids[0]).waitFor();assert.equal(await row(ids[3]).count(),0);await row(ids[4]).waitFor();assert.equal(await row(ids[4]).getByText('Already a family').count(),0);await shot(page,'incoming',width);
 // Narrow screens fold the filters behind one Filters toggle.
 const filtersToggle=page.locator('[data-filters-toggle]:visible');if(await filtersToggle.count()){await filtersToggle.click();assert.equal(await filtersToggle.getAttribute('aria-expanded'),'true');}
 await page.locator('button.fsel:visible',{hasText:'Last activity'}).click();await page.locator('.fsel-item:visible',{hasText:'All time'}).click();await row(ids[3]).waitFor();await shot(page,'prior-year',width);
 await go('/admin/prospects?filter=overdue');await row(ids[1]).waitFor();assert.equal(await row(ids[0]).count(),0);await shot(page,'overdue',width);
 // Updates-list sign-ups aren't prospects: they stay on All, where the Status filter finds them.
 await go('/admin/families?tab=prospects');await row(ids[0]).waitFor();assert.equal(await row(ids[2]).count(),0,'updates list is not a prospect');
 await go('/admin/families?status=updates');await row(ids[2]).waitFor();assert.equal(await row(ids[0]).count(),0);assert.ok((await rows().allTextContents()).every(t=>t.includes('Updates list')));await shot(page,'type-filter',width);
 // The plain question (ids[5]) is answered with Mark replied; the interview request's next step is Invite to interview.
 await go('/admin/families?tab=prospects');await row(ids[5]).locator('.fd-n').first().click();await sheet().waitFor();await shot(page,'contact-sheet',width);
 let release;const held=new Promise(r=>release=r);await page.route('**/admin/families*',async route=>{if(route.request().method()==='POST'){await held;}await route.continue();});
 await sheet().getByRole('button',{name:'Mark replied',exact:true}).click();assert.equal(await page.locator('.ssheet:visible').count(),0,'the sheet closes before the server answers');assert.equal(await row(ids[5]).locator('.ms-tag').textContent(),'Inquired','the row stays, its Status (milestone) unchanged by a reply');release();await page.waitForFunction(()=>!document.querySelector('form[aria-busy="true"]'));await page.unroute('**/admin/families*');await go('/admin/families?tab=prospects');assert.equal((await db()`select status from inquiries where id=${ids[5]}`)[0].status,'contacted');
 await row(ids[1]).locator('.fd-n').first().click();const email=sheet().getByRole('link',{name:'pb-visit@example.com',exact:true});assert.equal(await email.getAttribute('href'),'mailto:pb-visit@example.com');
 // Suppress only the OS mail app in automation; the page's contact handler still executes.
 await email.evaluate(el=>el.addEventListener('click',e=>e.preventDefault(),{once:true}));const emailStarted=page.waitForRequest(r=>r.url().includes('/admin/families')&&r.method()==='POST');await email.click();await emailStarted;await sheet().getByText('Email opened, not confirmed sent',{exact:true}).waitFor();for(let attempt=0;attempt<50;attempt++){if((await db()`select 1 from inquiry_activity where inquiry_id=${ids[1]} and kind='emailed'`).length)break;await new Promise(r=>setTimeout(r,100));}assert.equal((await db()`select 1 from inquiry_activity where inquiry_id=${ids[1]} and kind='emailed'`).length,1);
 // Opening an email isn't contacting them: the inquiry is untouched, and Contact says exactly that.
 assert.deepEqual({...(await db()`select status,contacted_at from inquiries where id=${ids[1]}`)[0]},{status:'new',contacted_at:null});
 const contact=id=>row(id).locator('[data-contact-label]').textContent();
 await go('/admin/families?tab=prospects');assert.deepEqual([await contact(ids[0]),await contact(ids[1]),await contact(ids[5])],['Not contacted','Email opened, not confirmed sent','Contacted']);await shot(page,'contact-column',width);
 // The Contact cell is whole: inside its row, over nothing else, and the page doesn't scroll sideways.
 assert.deepEqual(await page.evaluate(()=>{const bad=[];if(document.documentElement.scrollWidth>innerWidth)bad.push('page scrolls sideways');for(const tr of document.querySelectorAll('tr[data-row]')){if(!tr.offsetParent)continue;const boxes=[...tr.querySelectorAll('.fd-l1,.ms-tag,.ct-l,.ct-d,td.fd-kids,td.fd-last')].map(el=>[el.className,el.getBoundingClientRect(),el]).filter(([,r])=>r.width);const frame=tr.getBoundingClientRect();for(const [name,r,el]of boxes){if(r.left<frame.left-1||r.right>frame.right+1||r.bottom>frame.bottom+1)bad.push(name+' leaves its row');if(name.startsWith('ct-')&&el.scrollWidth>el.clientWidth+1&&getComputedStyle(el).display!=='inline')bad.push(name+' is cut off');for(const [other,o]of boxes)if(name<other&&r.left<o.right-1&&o.left<r.right-1&&r.top<o.bottom-1&&o.top<r.bottom-1)bad.push(name+' overlaps '+other);}}return [...new Set(bad)];}),[]);
 // The filter: Not contacted keeps opened families, survives another filter and a search, and sorts.
 if(await filtersToggle.count())await filtersToggle.click();await page.locator('button.fsel:visible',{hasText:'Contact'}).click();await page.locator('.fsel-item:visible',{hasText:'Not contacted'}).click();await row(ids[5]).waitFor({state:'detached'});await row(ids[0]).waitFor();await row(ids[1]).waitFor();
 if(await filtersToggle.count()){assert.equal(await page.locator('.fd-fn:visible').textContent(),'1');await filtersToggle.click();}await shot(page,'not-contacted',width);await page.locator('button.fsel:visible',{hasText:'Last activity'}).click();await page.locator('.fsel-item:visible',{hasText:'Last 90 days'}).click();await page.waitForURL(url=>url.searchParams.get('activity')==='90');assert.equal(new URL(page.url()).searchParams.get('contact'),'not-contacted');
 assert.equal(await page.locator('form.tools input[type=hidden][name=contact]').first().getAttribute('value'),'not-contacted');assert.match(await page.getByRole('link',{name:'Export CSV'}).first().getAttribute('href'),/contact=not-contacted/);
 await go('/admin/families?tab=prospects&sort=contact');const order=(await page.locator('tr[data-row]:visible [data-contact-state]').evaluateAll(all=>all.map(n=>n.dataset.contactState))).map(s=>['none','opened','contacted'].indexOf(s));assert.deepEqual(order,[...order].sort());
 const csv=await (await context.request.get(base+'/admin/families?tab=prospects&contact=opened&export=1')).text();assert.match(csv,/pb-visit@example\.com.*Email opened, not confirmed sent/);assert.doesNotMatch(csv,/pb-interview@/);
 // Mark contacted confirms it; the history keeps both, in plain words.
 await go('/admin/families?tab=prospects&family='+ids[1]);await shot(page,'contact-opened-sheet',width);await sheet().getByRole('textbox',{name:'Add a note',exact:true}).fill('PB left a voicemail');await sheet().getByRole('button',{name:'Mark contacted',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('form[aria-busy="true"]'));await go('/admin/families?tab=prospects&family='+ids[1]);
 // Contact is one quiet Details row (no section of its own: Timeline leads), and the press shows once in the history, with what was typed.
 assert.deepEqual(await sheet().locator('.sh-k').allTextContents(),['Timeline','Details','Notes & activity']);assert.equal(await sheet().locator('[data-contact-label]').count(),1);
 const contactRow=sheet().locator('.kv>div',{has:page.locator('dt',{hasText:/^Contact$/})});assert.match(await contactRow.locator('dd').innerText(),/^Contacted · \d{1,2}\/\d{1,2}\/\d{4} · Office$/);assert.equal(await sheet().locator('.kv dt',{hasText:/^Last contacted$/}).count(),0);
 assert.deepEqual(await contactRow.locator('dd').evaluate(dd=>{const own=getComputedStyle(dd),label=getComputedStyle(dd.querySelector('[data-contact-label]'));return [label.color===own.color,label.fontWeight===own.fontWeight,label.fontSize===own.fontSize];}),[true,true,true],'as quiet as the other Details rows');
 const history=await sheet().locator('[data-note-feed]').innerText();assert.equal(history.match(/Contacted by Office on [A-Z][a-z]+ \d{1,2}, \d{4} · PB left a voicemail/g)?.length,1);assert.equal(await sheet().locator('[data-note-feed]>li').count(),2,'the press and the opened email, one row each');assert.doesNotMatch(history,/Marked contacted/);assert.match(history,/Opened email/);
 assert.equal((await db()`select 1 from inquiry_activity where inquiry_id=${ids[1]} and kind='contacted'`).length,1,'the stored entry stays; it only shows once');await shot(page,'contact-confirmed-sheet',width);await go('/admin/families?tab=prospects');assert.equal(await contact(ids[1]),'Contacted');
 await row(ids[0]).locator('.fd-n').first().click();await sheet().getByRole('textbox',{name:'Add a note',exact:true}).fill('PB follow up');await sheet().getByRole('button',{name:'Add note',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('form[aria-busy="true"]'));await go(`/admin/prospects?contact=${ids[0]}`);await sheet().getByText('PB follow up',{exact:true}).first().waitFor();await page.keyboard.press('Escape');await page.waitForURL(url=>!url.searchParams.has('family'));await page.locator('.ov:visible').waitFor({state:'hidden'});assert.equal(new URL(page.url()).searchParams.has('family'),false);
 await go('/admin/prospects?q=absolutely-no-matches-pb');await page.getByText('No families match',{exact:true}).filter({visible:true}).waitFor();await shot(page,'empty',width);
 // List rows show the family name only; the email is a mail link in the sheet's Details.
 await go('/admin/families');await row(ids[0]).getByText('PB interview',{exact:true}).waitFor();assert.equal(await row(ids[0]).locator('a[href^="mailto:"]').count(),0,'no email in a named row');await shot(page,'families-email',width);
 await row(ids[0]).locator('.fd-n').first().click();assert.equal(await sheet().getByRole('link',{name:'pb-interview@example.com',exact:true}).getAttribute('href'),'mailto:pb-interview@example.com');await page.keyboard.press('Escape');await page.waitForURL(url=>!url.searchParams.has('family'));
 await go('/admin/families/'+seed.ada.id);assert.equal(await page.getByRole('link',{name:seed.ada.email,exact:true}).filter({visible:true}).first().getAttribute('href'),'mailto:'+seed.ada.email);await shot(page,'family-email',width);
 // People: each person's sign-in email is a mail link, as on main.
 await go('/admin/people');const staffEmail=page.locator('td a[href^="mailto:"]:visible').first();assert.equal(await staffEmail.getAttribute('href'),'mailto:'+(await staffEmail.textContent()));await shot(page,'staff-email',width);
 await context.addCookies([{name:'tca_family_session',value:seed.cookies.ada,url:base}]);await go('/admin/prospects');assert.match(page.url(),/no-access/);
 await context.close();contexts=[];console.log(`Incoming ${width}: passed`);
 }
} finally {for(const c of contexts)await c.close();await browser.close();if(ids.length){await db()`delete from applications where inquiry_id in ${db()(ids)} or inquiry_ids && ${db().array(ids)}::uuid[]`;await db()`delete from inquiries where id in ${db()(ids)}`;}await db().end();}
