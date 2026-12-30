import {test,after} from 'node:test';
after(async()=>{if(process.env.DATABASE_URL){const {db}=await import('@tca/school');await db().end({timeout:1});}});
import assert from 'node:assert/strict';
import {createHash,createHmac,randomUUID} from 'node:crypto';
import {parseFormalooRow,fetchFormalooRows,syncFormaloo} from '../packages/school/src/incoming/formaloo.ts';
import {contactType,CONTACT_TYPES,incomingWritesAllowed} from '../packages/school/src/incoming/model.ts';
import {tokenAuthorized,verifyNetlifySignature,parseNetlifySubmission} from '../packages/school/src/incoming/netlify.ts';
import {buildDigest,digestDue,runIncomingDigest} from '../packages/school/src/incoming/digest.ts';
import {handleFormaloo,handleNetlifyForms,handleDigestPreview} from '../packages/school/src/incoming/http.ts';
const fixture=(extra={})=>({slug:'synthetic-row',created_at:'2026-11-13T21:55:00Z',data:{y4UJkoxY:'Alex',giNT8gN9:'Example',WYuab4Hy:'ALEX@example.com',tE1IvVQs:'205-555-0123',PHzRpXmW:'2027–28',sVTtfsSQ:[{WzjCTEH2:'Sam',SZDozD7l:{date:'2020-01-01'},aFOckYce:'K',qmLottiR:'Example school',PBZJTxeN:'PRIVATE child description'}],faith:'PRIVATE faith',signature:'PRIVATE signature',church:'PRIVATE church'},...extra});
const signed=(body,secret='synthetic-secret',claims={})=>{const h=Buffer.from(JSON.stringify({alg:'HS256',typ:'JWT'})).toString('base64url');const p=Buffer.from(JSON.stringify({iss:'netlify',sha256:createHash('sha256').update(body).digest('hex'),...claims})).toString('base64url');const s=createHmac('sha256',secret).update(`${h}.${p}`).digest('base64url');return `${h}.${p}.${s}`};
test('Formaloo parser minimizes data, handles all known choices and ignores unexpected shapes',()=>{
 const row=parseFormalooRow(fixture());assert.equal(row.name,'Alex Example');assert.equal(row.email,'alex@example.com');assert.deepEqual(row.details.children,[{name:'Sam',grade:'K',currentSchool:'Example school'}]);assert.doesNotMatch(JSON.stringify(row),/PRIVATE|faith|signature|church|dateOfBirth|SZDozD7l|PBZJTxeN|rendered_data/);
 const choices={WwIRTQ8F:'Proceed with interview',W6jXdl0Y:'Pastoral Reference',n3PvOrQx:'Interview Held',rEDOflNT:'Not approved for application','8ib6ivZo':'Application sent',qtK2awJL:'Family in ClassReach'};
 for(const [slug,label] of Object.entries(choices))for(const v of [slug,{slug,title:label},{title:label}]){const f=fixture();f.data.tARX8tnm=v;const p=parseFormalooRow(f);assert.equal(p.details.formalooStatus,label);assert.equal(p.status,'contacted');assert.equal(p.contactedBy,'Formaloo');assert.equal(p.contactedAt,new Date(f.created_at).toISOString());assert.equal(p.alreadyFamily,slug==='qtK2awJL');}
 for(const [slug,label]of Object.entries({ogT5HdGj:'Enrolled',TNpbhdrS:'Enrolled at a different school',xNoSzNf5:'Homeschooling',MJybD0cN:'Not approved by school','4HvsHxJR':'Other'})){const f=fixture();f.data.hoSng53c={slug,title:label};assert.equal(parseFormalooRow(f).details.enrollmentStatus,label);}
 for(const v of [null,{},[],{slug:'unknown'},45]){const f=fixture();f.data.tARX8tnm=v;assert.equal(parseFormalooRow(f).status,'new');}
 assert.equal(parseFormalooRow({}),null);assert.equal(parseFormalooRow(fixture({data:{}})).name,'');assert.equal(parseFormalooRow(fixture({created_at:'invalid'})),null);
 const f=fixture({updated_at:'2026-11-14T12:00:00Z'});f.data.tARX8tnm='WwIRTQ8F';assert.equal(parseFormalooRow(f).contactedAt,new Date(f.updated_at).toISOString());
});
test('prior-year boundary is midnight August 1 in Chicago',()=>{assert.equal(parseFormalooRow(fixture({created_at:'2026-08-01T04:59:00Z'})).priorYear,true);assert.equal(parseFormalooRow(fixture({created_at:'2026-08-01T05:00:00Z'})).priorYear,false);});
test('contact types reflect website reasons and legacy sources',()=>{assert.equal(CONTACT_TYPES.length,6);for(const [source,interest,type]of [['formaloo_interview','','interview'],['interview','','interview'],['interested','','inquiry'],['newsletter','','newsletter'],['contact','enrolling','inquiry'],['contact','learning','inquiry'],['contact','visiting','visit'],['contact','teaching','teaching'],['contact','other','other'],['visit','','visit'],['teaching','','teaching']])assert.equal(contactType(source,interest),type);});
test('Formaloo fetch uses one token and paginated API with bounded requests and no payload leakage',async()=>{
 const calls=[];const rows=await fetchFormalooRows({key:'fixture-key',secret:'fixture-secret',pause:async()=>{},fetch:async(url,init)=>{calls.push([url,init]);if(calls.length===1)return Response.json({authorization_token:'fixture-jwt'});return Response.json({data:{rows:[fixture({slug:'row-'+calls.length})],next:calls.length===2?'untrusted-next':null,page_count:2}});}});assert.equal(rows.length,2);assert.equal(calls.length,3);assert.equal(calls[0][1].headers.Authorization,'Basic fixture-secret');assert.equal(calls[0][1].body.get('grant_type'),'client_credentials');assert.equal(calls[1][1].headers.Authorization,'JWT fixture-jwt');assert.match(calls[2][0],/page=2/);assert.ok(calls.every(c=>c[1].signal instanceof AbortSignal));
});
test('Netlify signature verifies issuer, HS256, signature, exact body hash and secret',()=>{const body='{"id":"synthetic"}';assert.equal(verifyNetlifySignature(body,signed(body),'synthetic-secret'),true);for(const [b,t,s]of [[body,signed(body),'wrong'],[body+' ',signed(body),'synthetic-secret'],[body,signed(body,'synthetic-secret',{iss:'other'}),'synthetic-secret'],[body,signed(body).slice(0,-4),'synthetic-secret'],[body,'bad','synthetic-secret'],[body,signed(body),'']])assert.equal(verifyNetlifySignature(b,t,s),false);assert.equal(tokenAuthorized('synthetic','synthetic'),true);for(const value of ['','bad','synthetic-long',null])assert.equal(tokenAuthorized('synthetic',value),false);assert.equal(tokenAuthorized('',''),false);});
test('Netlify parsing derives type, rejects spam and keeps only permitted submission fields',()=>{const p={id:'submission',form_name:'contact',created_at:'2026-11-19T15:00:00Z',data:{name:'Nora',email:'NORA@example.com',interest:'visiting',message:'Hello',phone:'555',private:'never'}};assert.equal(parseNetlifySubmission(p).contactType,'visit');assert.equal(parseNetlifySubmission(p).email,'nora@example.com');assert.doesNotMatch(JSON.stringify(parseNetlifySubmission(p)),/never/);assert.equal(parseNetlifySubmission({...p,data:{...p.data,'bot-field':'bot'}}),null);assert.equal(parseNetlifySubmission({...p,form_name:'newsletter'}).contactType,'newsletter');assert.equal(parseNetlifySubmission({...p,form_name:'unknown'}),null);});
test('ingest, importer, digest and preview refuse outside production before dependencies',async()=>{
 const env={CONTEXT:'deploy-preview',FORMALOO_WEBHOOK_TOKEN:'token',NETLIFY_FORMS_WEBHOOK_SECRET:'secret'};let calls=0;const nope=()=>{calls++;throw Error('must not call');};const deps={env,sync:nope,digest:nope,upsert:nope};
 for(const fn of [handleFormaloo,handleNetlifyForms,handleDigestPreview]){const r=await fn(new Request('http://localhost/api',{method:'POST'}),deps);assert.equal(r.status,200);assert.deepEqual(await r.json(),{skipped:'not-production'});}
 assert.deepEqual(await syncFormaloo({env,fetch:nope}),{skipped:'not-production'});assert.deepEqual(await runIncomingDigest({env,load:nope}),{skipped:'not-production'});assert.equal(calls,0);
 assert.equal(incomingWritesAllowed({INCOMING_PRODUCTION:'yes'}),true);assert.equal(incomingWritesAllowed({INCOMING_PRODUCTION:'no',CONTEXT:'deploy-preview'}),false);for(const context of [undefined,'','branch-deploy','dev'])assert.equal(incomingWritesAllowed({CONTEXT:context}),false);assert.equal(incomingWritesAllowed({CONTEXT:'production'}),true);assert.equal(incomingWritesAllowed({DEV_LOCAL:'1',DATABASE_URL:'postgres://tca:tca@127.0.0.1/test'}),true);assert.equal(incomingWritesAllowed({...env,DEV_LOCAL:'1',DATABASE_URL:'postgres://localhost/test'}),false);
});
test('endpoint auth, missing config, count-only dry run, trigger body ignored and signed replay',async()=>{
 const base={CONTEXT:'production',FORMALOO_WEBHOOK_TOKEN:'token',FORMALOO_API_KEY:'fixture',FORMALOO_API_SECRET:'fixture',NETLIFY_FORMS_WEBHOOK_SECRET:'secret'};let calls=0;
 const request=(path,headers={},body='not-json')=>new Request('http://localhost'+path,{method:'POST',headers,body});
 const deps={env:base,sync:async options=>{calls++;assert.equal(options.full,true);assert.equal(options.dry,true);return {rows:2,wouldInsert:1,wouldUpdate:1};}};
 assert.equal((await handleFormaloo(request('/?dry=1&mode=full',{authorization:'Bearer token'}),deps)).status,200);assert.equal(calls,1);
 assert.equal((await handleFormaloo(request('/',{'X-Formaloo-Token':'bad'}),deps)).status,401);
 assert.equal((await handleFormaloo(request('/'),{...deps,env:{CONTEXT:'production'}})).status,503);
 const body=JSON.stringify({id:'synthetic',form_name:'newsletter',created_at:'2026-11-19T12:00:00Z',data:{email:'test@example.com'}});let saved=0;
 const n={env:base,upsert:async()=>{saved++;}};assert.equal((await handleNetlifyForms(request('/',{'X-Webhook-Signature':signed(body,'secret')},body),n)).status,200);assert.equal(saved,1);assert.equal((await handleNetlifyForms(request('/',{'X-Webhook-Signature':signed(body,'wrong')},body),n)).status,401);assert.equal(saved,1);
});
const contact=(id,days=0,extra={})=>({id,name:id,email:id+'@example.com',contactType:'inquiry',createdAt:new Date(Date.parse('2026-11-19T13:00:00Z')-days*86400000).toISOString(),status:'new',priorYear:false,alreadyFamily:false,...extra});
test('digest content excludes history/families/newsletters, bounds overdue, and skips empty',()=>{
 const now=new Date('2026-11-19T13:00:00Z');const rows=[contact('New'),contact('Overdue',14),contact('Old',61),contact('Contacted',20,{status:'contacted'}),contact('History',0,{priorYear:true}),contact('Family',0,{alreadyFamily:true}),contact('Newsletter',0,{contactType:'newsletter'})];const text=buildDigest(rows,'2026-11-18T13:00:00Z',now,'https://portal.example.com');assert.match(text,/New since last digest/);assert.match(text,/Overdue/);assert.match(text,/Waiting 14\+ days with no contact/);assert.match(text,/11\/19\/2026/);assert.match(text,/1 newsletter signups/);assert.match(text,/https:\/\/portal.example.com\/admin\/families\?family=/);assert.doesNotMatch(text,/History|Family|Contacted|Old/);assert.equal(buildDigest([rows.at(-1)],'2026-11-18T13:00:00Z',now),null);assert.equal(buildDigest([],null,now),null);
});
test('Chicago schedule gates across 2027 DST transitions and weekdays',()=>{for(const day of ['2027-03-14','2027-11-07']){const summer=day.includes('03');assert.equal(digestDue(new Date(day+(summer?'T12:00:00Z':'T13:00:00Z')),false),true);assert.equal(digestDue(new Date(day+(summer?'T13:00:00Z':'T12:00:00Z')),false),false);assert.equal(digestDue(new Date(day+(summer?'T12:00:00Z':'T13:00:00Z'))),false);}assert.equal(digestDue(new Date('2027-03-15T12:00:00Z')),true);assert.equal(digestDue(new Date('2027-11-08T13:00:00Z')),true);});
test('digest serializes sends, records only delivered days, obeys both kill switches',async()=>{
 let sent=0,last=null;const now=new Date('2026-11-19T13:00:00Z');const run=extra=>runIncomingDigest({env:{CONTEXT:'production'},now,load:async()=>({rows:[contact('New')],lastSent:last,enabled:true}),send:async()=>{sent++;return {delivered:true};},record:async value=>{last=value;},...extra});assert.equal((await run()).sent,true);assert.equal((await run()).skipped,'already-sent');assert.equal(sent,1);assert.equal((await run({env:{CONTEXT:'production',INCOMING_DIGEST:'off'}})).skipped,'disabled');assert.equal((await run({load:async()=>({rows:[contact('New')],lastSent:null,enabled:'off'})})).skipped,'disabled');
});
test('DB migration twice, backfill, idempotent import, staff edits, family email variants and activity',async t=>{
 if(!process.env.DATABASE_URL)return t.skip('DATABASE_URL is not set');
 const {db,dbReady}=await import('@tca/school');const {INCOMING_SCHEMA_SQL,INCOMING_BACKFILL_SQL}=await import('../packages/school/src/incoming/schema.ts');const {upsertIncoming,markContacted,addIncomingNote}=await import('../packages/school/src/incoming/repository.ts');await dbReady();const sql=db();const ids=[];const fam=randomUUID();const suffix=randomUUID();const env={DEV_LOCAL:'1',DATABASE_URL:process.env.DATABASE_URL};
 try {
 await sql.unsafe(INCOMING_SCHEMA_SQL);await sql.unsafe(INCOMING_SCHEMA_SQL);
 await sql`insert into families(id,name,email,password_hash,roles) values (${fam},'Fixture',${suffix+'@example.com'},'',${['guardian']})`;
 await sql`insert into family_emails(id,family_id,email) values (${randomUUID()},${fam},${suffix+'-second@example.com'})`;
 await sql`insert into classreach_guardians(classreach_id,email,payload) values (${suffix},${suffix+'-cr@example.com'},'{}')`;
 for(const [source,interest,type]of [['interview','','interview'],['interested','','inquiry'],['contact','visiting','visit'],['contact','teaching','teaching'],['newsletter','','newsletter']]){const id=randomUUID();ids.push(id);await sql`insert into inquiries(id,email,source,details)values(${id},'fixture@example.com',${source},${sql.json({interest})})`;await sql.unsafe(INCOMING_BACKFILL_SQL);assert.equal((await sql`select contact_type from inquiries where id=${id}`)[0].contact_type,type);}
 for(const email of [suffix+'@example.com',suffix+'-second@example.com',suffix+'-cr@example.com']){const f=fixture({slug:randomUUID()});f.data.WYuab4Hy=email;const p=parseFormalooRow(f);const first=await upsertIncoming(p,{env});ids.push(first.id);await upsertIncoming(p,{env});assert.equal((await sql`select * from inquiries where id=${first.id}`)[0].already_family,true);assert.equal((await sql`select * from inquiry_activity where inquiry_id=${first.id}`).length,1);await markContacted(first.id,'staff@example.com','contacted',{env});await addIncomingNote(first.id,'staff@example.com','Follow up',{env});await sql`update inquiries set status='cancelled',details=details || '{"staff":"keep"}'::jsonb where id=${first.id}`;p.status='contacted';p.contactedBy='Formaloo';await upsertIncoming(p,{env});const stored=(await sql`select * from inquiries where id=${first.id}`)[0];assert.equal(stored.status,'cancelled');assert.equal(stored.contacted_by,'staff@example.com');assert.equal(stored.details.staff,'keep');assert.equal((await sql`select * from inquiries where external_source='formaloo' and external_id=${p.externalId}`).length,1);}
 const f=fixture({slug:randomUUID()});f.data.WYuab4Hy=suffix+'-later@example.com';const p=parseFormalooRow(f);const first=await upsertIncoming(p,{env});ids.push(first.id);await sql`insert into family_emails(id,family_id,email)values(${randomUUID()},${fam},${p.email})`;await upsertIncoming(p,{env});assert.equal((await sql`select already_family from inquiries where id=${first.id}`)[0].already_family,true);await sql`delete from family_emails where email=${p.email}`;await upsertIncoming(p,{env});assert.equal((await sql`select already_family from inquiries where id=${first.id}`)[0].already_family,false);
 const no=await upsertIncoming(p,{env:{CONTEXT:'branch-deploy'}});assert.deepEqual(no,{skipped:'not-production'});
 }finally{await sql`delete from inquiries where id in ${sql(ids)}`;await sql`delete from classreach_guardians where classreach_id=${suffix}`;await sql`delete from families where id=${fam}`;}
});
test('portal inquiry writes retain existing shape and derive an interview type without notifications',async t=>{
 if(!process.env.DATABASE_URL)return t.skip('DATABASE_URL is not set');
 const {createInquiry,listInquiries,db}=await import('@tca/school');const previous=process.env.INQUIRY_AUTOREPLY;process.env.INQUIRY_AUTOREPLY='off';
 const result=await createInquiry({email:`pb-${randomUUID()}@example.com`,name:'Portal fixture',phone:'',grades:['K'],message:'Fixture',source:'interview',notify:false});
 try {assert.equal(result.ok,true);const row=(await listInquiries()).find(r=>r.id===result.id);assert.equal(row.name,'Portal fixture');assert.equal(row.source,'interview');assert.equal((await db()`select contact_type from inquiries where id=${result.id}`)[0].contact_type,'interview');}finally{await db()`delete from inquiries where id=${result.id}`;if(previous===undefined)delete process.env.INQUIRY_AUTOREPLY;else process.env.INQUIRY_AUTOREPLY=previous;}
});
test('prospect account mail records one unconfirmed contact without emailing guardians or staff',async t=>{
 if(!process.env.DATABASE_URL)return t.skip('DATABASE_URL is not set');
 const {db,dbReady}=await import('@tca/school');const {markProspectEmailed}=await import('../packages/school/src/incoming/repository.ts');await dbReady();const id=randomUUID(),env={DEV_LOCAL:'1',DATABASE_URL:process.env.DATABASE_URL};
 try {await db()`insert into families(id,name,email,password_hash,roles)values(${id},'Prospect account',${id+'@example.com'},'',${['prospect']})`;await markProspectEmailed(id,'staff@example.com',{env});await markProspectEmailed(id,'staff@example.com',{env});const rows=await db()`select * from inquiries where external_source='portal-account' and external_id=${id}`;assert.equal(rows.length,1);assert.deepEqual([rows[0].status,rows[0].contacted_at,rows[0].contacted_by],['new',null,null]);await db()`update families set roles=${['guardian']} where id=${id}`;assert.ok('error' in await markProspectEmailed(id,'staff@example.com',{env}));}finally{await db()`delete from inquiries where external_source='portal-account' and external_id=${id}`;await db()`delete from families where id=${id}`;}
});
test('additive migration works twice on fresh and legacy schemas with existing inquiries',async t=>{
 if(!process.env.DATABASE_URL)return t.skip('DATABASE_URL is not set');
 const url=new URL(process.env.DATABASE_URL);if(!['127.0.0.1','localhost'].includes(url.hostname))throw Error('Local database required');
 const {default:postgres}=await import('postgres');const {SCHEMA_SQL}=await import('../packages/school/src/schema.ts');const {INCOMING_SCHEMA_SQL,INCOMING_BACKFILL_SQL}=await import('../packages/school/src/incoming/schema.ts');
 const admin=postgres(url.toString(),{onnotice:()=>{}}),name='tca_pb_migration_'+process.pid;let sql;
 try{await admin.unsafe(`create database ${name}`);url.pathname='/'+name;sql=postgres(url.toString(),{onnotice:()=>{}});await sql.unsafe(SCHEMA_SQL);
 const id=randomUUID();await sql`insert into inquiries(id,email,source,details)values(${id},'legacy@example.com','contact','{"interest":"visiting"}')`;
 for(let run=0;run<2;run++){await sql.unsafe(INCOMING_SCHEMA_SQL);await sql.unsafe(INCOMING_BACKFILL_SQL);assert.equal((await sql`select contact_type from inquiries where id=${id}`)[0].contact_type,'visit');}
 const fresh=randomUUID();await sql`insert into inquiries(id,email)values(${fresh},'fresh@example.com')`;assert.equal((await sql`select contact_type from inquiries where id=${fresh}`)[0].contact_type,'inquiry');
 }finally{if(sql)await sql.end();await admin.unsafe(`drop database if exists ${name} with (force)`);await admin.end();}
});
test('all new mutation helpers refuse preview writes before validating inputs or touching DB',async()=>{
 const {markContacted,markProspectEmailed,addIncomingNote,setIncomingCursor}=await import('../packages/school/src/incoming/repository.ts');const options={env:{CONTEXT:'deploy-preview',DEV_LOCAL:'1',DATABASE_URL:'postgres://localhost/test'}};
 for(const run of [()=>markContacted('bad','staff','contacted',options),()=>markProspectEmailed('bad','staff',options),()=>addIncomingNote('bad','staff','note',options),()=>setIncomingCursor('key','value',options)])assert.deepEqual(await run(),{skipped:'not-production'});
});

test('digest claims the day in a locked transaction and sends outside it; an undelivered digest puts the marker back',{timeout:20000},async t=>{
 if(!process.env.DATABASE_URL)return t.skip('DATABASE_URL is not set');
 const {db,dbReady,createInquiry}=await import('@tca/school');await dbReady();const sql=db();
 const marker=async()=>(await sql`select value from settings where key='incoming_digest_last_sent'`)[0]?.value ?? null;
 const saved=await marker();const [enabled]=await sql`select value from settings where key='incoming_digest_enabled'`;
 // The next 7:00 Chicago weekday after now, so a contact created now counts as new.
 let now=new Date(Math.ceil(Date.now()/3600000)*3600000);while(!digestDue(now))now=new Date(now.getTime()+3600000);
 const within=(promise,ms=5000)=>Promise.race([promise,new Promise((_,reject)=>setTimeout(()=>reject(Error(`digest still waiting after ${ms} ms: is the send inside the transaction?`)),ms).unref())]);
 // Like the real sendEmail: it checks for duplicates and logs through the same single connection.
 const sends=[];const send=delivered=>async input=>{await sql`select 1`;sends.push(input);return {delivered,reason:delivered?undefined:'test-undelivered'};};
 const contact=await createInquiry({email:`digest-${randomUUID()}@example.com`,name:'Digest Example',phone:'',grades:[],message:'',source:'portal',notify:false});
 try{
  await sql`insert into settings(key,value)values('incoming_digest_last_sent',${sql.json('2020-01-01T00:00:00.000Z')}) on conflict(key)do update set value=excluded.value`;
  await sql`delete from settings where key='incoming_digest_enabled'`;
  const env={INCOMING_PRODUCTION:'yes'};
  assert.equal((await within(runIncomingDigest({env,now,send:send(false)}))).skipped,'test-undelivered');
  assert.equal(await marker(),'2020-01-01T00:00:00.000Z');
  assert.equal((await within(runIncomingDigest({env,now,send:send(true)}))).sent,true);
  assert.equal(await marker(),now.toISOString());
  assert.equal((await within(runIncomingDigest({env,now,send:send(true)}))).skipped,'already-sent');
  assert.equal(sends.length,2);
  assert.match(sends[1].text,/Digest Example/);
 }finally{
  await sql`delete from inquiries where id=${contact.id}`;
  if(saved===null)await sql`delete from settings where key='incoming_digest_last_sent'`;
  else await sql`update settings set value=${sql.json(saved)} where key='incoming_digest_last_sent'`;
  if(enabled)await sql`insert into settings(key,value)values('incoming_digest_enabled',${sql.json(enabled.value)}) on conflict(key)do update set value=excluded.value`;
 }
});
