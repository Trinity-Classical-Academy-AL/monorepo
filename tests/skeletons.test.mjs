import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { delayedSkeleton, pageKind, showDestinationSkeleton, showSheetSkeleton } from '../portal/src/scripts/skeletons.ts';

test('fast navigation never mounts a skeleton; slow navigation mounts and restores once', t => {
 t.mock.timers.enable({apis:['setTimeout']});
 let shown=0,restored=0;
 const show=()=>{shown++;return ()=>restored++;};
 const fast=delayedSkeleton(show);t.mock.timers.tick(149);fast();t.mock.timers.tick(1);assert.equal(shown,0);
 const slow=delayedSkeleton(show);t.mock.timers.tick(150);assert.equal(shown,1);slow();slow();assert.equal(restored,1);
});

test('a page loads in the shape of where it is going, titled by the link that was clicked', () => {
 const {document}=parseHTML('<html><body><nav class="nav"><a class="on" href="/admin/families">Families</a><a href="/admin/calendar" title="Calendar">Calendar</a></nav><div class="awrap" aria-busy="false"><header class="ahead"><h1>Families</h1></header><div class="atabs"><nav class="ptabs"><a href="?tab=all">All</a></nav></div><input value="Draft"></div></body></html>');
 for(const el of document.querySelectorAll('*')) {el.getClientRects=()=>[{}];el.getBoundingClientRect=()=>({left:0,top:0,bottom:118,width:100,height:52});}
 const scope=document.querySelector('.awrap'),input=document.querySelector('input'),[families,calendar]=document.querySelectorAll('.nav a');
 assert.equal(pageKind('/admin/calendar'),'calendar');assert.equal(pageKind('/admin/families'),'list');assert.equal(pageKind('/admin/families/abc'),'detail');assert.equal(pageKind('/staff/documents/handbook'),'doc');
 let restore=showDestinationSkeleton(document,new URL('http://x/admin/calendar'),calendar);
 assert.equal(scope.getAttribute('aria-busy'),'true');assert.equal(scope.querySelector('.sk-title').textContent,'Calendar');assert.ok(scope.querySelector('.sk-calendar .sk-cal'));
 assert.ok(calendar.classList.contains('on'));assert.ok(!families.classList.contains('on'));assert.equal(scope.querySelector('input'),input);
 restore();assert.equal(scope.getAttribute('aria-busy'),'false');assert.equal(scope.querySelector('[data-skeleton]'),null);assert.ok(families.classList.contains('on'));assert.ok(!calendar.classList.contains('on'));
 // A tab on the same page keeps the real header and tabs; only what's below them loads.
 restore=showDestinationSkeleton(document,new URL('http://x/admin/families?tab=all'),document.querySelector('.ptabs a'),true);
 assert.equal(scope.querySelector('.sk-band'),null);assert.ok(scope.querySelector('.ahead').classList.contains('sk-keep'));assert.equal(scope.querySelector('.sk-page').style.top,'118px');
 restore();assert.ok(!scope.querySelector('.ahead').classList.contains('sk-keep'));
});

test('sheet skeleton mounts only in a visible shell and removes only its own nodes', () => {
 const {document}=parseHTML('<html><body><template data-sheet-skeleton><div data-loading-sheet><div class="sh-b"></div></div></template><div class="shell-d"><div class="ov">Existing sheet</div></div><div class="shell-m"></div></body></html>');
 document.querySelector('.shell-d').getClientRects=()=>[{}];document.querySelector('.shell-m').getClientRects=()=>[];
 const restore=showSheetSkeleton(document);assert.equal(document.querySelectorAll('[data-loading-sheet]').length,1);
 restore();assert.equal(document.querySelector('[data-loading-sheet]'),null);assert.equal(document.querySelector('.ov').textContent,'Existing sheet');
});
