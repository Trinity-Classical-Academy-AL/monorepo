import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';
import { closesInPlace, dialogAttributes, dialogLocal, dialogMatches, dialogsInOverlays, syncDialogs } from '../portal/src/lib/dialogs.ts';
const url=path=>new URL(path,'http://portal.test');
test('sheet query state also matches nested confirmation URLs but never another resource or route',()=>{
 const open=url('/admin/tours?slot=one');
 assert.equal(dialogMatches(url('/admin/tours?slot=one&confirm=one'),open),true);
 for(const path of ['/admin/tours','/admin/tours?slot=two','/admin/events?slot=one'])assert.equal(dialogMatches(url(path),open),false);
 assert.equal(dialogMatches(new URL('https://other.test/admin/tours?slot=one'),open),false);
});
test('SSR and client use the same URL rules, including an error fallback without its query key',()=>{
 const attrs=dialogAttributes(url('/admin/tours'),{openUrl:'/admin/tours?sheet=add',closeUrl:'/admin/tours',hidden:false});
 assert.equal(attrs.hidden,false);assert.equal(attrs['data-dialog-fallback-url'],'http://portal.test/admin/tours');
 const closed=dialogAttributes(url('/admin/tours'),{openUrl:'/admin/tours?sheet=add',closeUrl:'/admin/tours'});
 assert.equal(closed.hidden,true);
});
test('initialization, close, history traversal and nested confirmation update every responsive copy',()=>{
 const {document}=parseHTML('<html><body>'+[1,2].map(()=>'<div data-instant-dialog-url="/admin/tours?slot=one"><input value="typed draft"></div><div data-instant-dialog-url="/admin/tours?slot=one&confirm=one"></div><div data-instant-dialog-url="/admin/tours?sheet=add"></div>').join('')+'</body></html>');
 const state=()=>[...document.querySelectorAll('[data-instant-dialog-url]')].map(el=>el.hidden);
 for(const [path,expected]of [
  ['/admin/tours',[true,true,true,true,true,true]],
  ['/admin/tours?slot=one',[false,true,true,false,true,true]],
  ['/admin/tours?slot=one&confirm=one',[false,false,true,false,false,true]],
  ['/admin/tours?slot=one',[false,true,true,false,true,true]],
  ['/admin/tours',[true,true,true,true,true,true]],
  ['/admin/tours?sheet=add',[true,true,false,true,true,false]],
 ]){syncDialogs(document,url(path));assert.deepEqual(state(),expected);}
 assert.equal(document.querySelector('input').value,'typed draft');
});

const page=(...nodes)=>parseHTML('<html><body>'+nodes.map(([open,close])=>`<div data-instant-dialog-url="${open}" data-instant-dialog-close="${close}"></div>`).join('')+'</body></html>').document;
test('closing a sheet, Back out of it and reopening a rendered one need nothing from the server',()=>{
 const doc=page(['/admin/families?tab=prospects&family=a','/admin/families?tab=prospects']);
 // Close (and Back): the list beneath, with client state the sheet never had.
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects&family=a'),url('/admin/families?tab=prospects')),true);
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects&family=a&q=smi'),url('/admin/families?tab=prospects&q=smi')),true);
 // Reopen the hidden sheet (Forward, or a row click).
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects'),url('/admin/families?tab=prospects&family=a')),true);
 // Another family, another tab, another page, or the same URL: the server renders it.
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects'),url('/admin/families?tab=prospects&family=b')),false);
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects&family=a'),url('/admin/families')),false);
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects&family=a'),url('/admin/applications')),false);
 assert.equal(dialogLocal(doc,url('/admin/families?tab=prospects'),url('/admin/families?tab=prospects')),false);
});
test('a nested sheet closing to a parent the page has not rendered asks the server; a rendered parent does not',()=>{
 const child=page(['/admin/families?family=a&child=new','/admin/families?family=a']);
 assert.equal(dialogLocal(child,url('/admin/families?family=a&child=new'),url('/admin/families?family=a')),false);
 const confirm=page(['/admin/tours?slot=one','/admin/tours'],['/admin/tours?slot=one&confirm=one','/admin/tours?slot=one']);
 assert.equal(dialogLocal(confirm,url('/admin/tours?slot=one&confirm=one'),url('/admin/tours?slot=one')),true);
 assert.equal(dialogLocal(confirm,url('/admin/tours?slot=one&confirm=one'),url('/admin/tours')),true);
});
test('an Ark dialog closes in place only when closing just drops its dialog keys',()=>{
 assert.equal(closesInPlace(url('/account?dialog=name'),url('/account')),true);
 assert.equal(closesInPlace(url('/account?dialog=notify&category=tours'),url('/account')),false);
 assert.equal(closesInPlace(url('/account?dialog=name'),url('/account?tab=x')),false);
 assert.equal(closesInPlace(url('/account'),url('/account')),false);
});
test('only the overlay boxes are swapped when every dialog is in them; one in the page content needs the full swap',()=>{
 const doc=body=>parseHTML(`<html><body>${body}</body></html>`).document;
 const dialog='<div data-instant-dialog-url="/account?dialog=remove&id=1" data-instant-dialog-close="/account"></div>';
 const box=inner=>`<div data-portal-overlays>${inner}</div>`;
 assert.equal(dialogsInOverlays(doc(`<main></main>${box('')}<main></main>${box('')}`)),true);
 assert.equal(dialogsInOverlays(doc(`<main></main>${box(dialog)}<main></main>${box(dialog)}`)),true);
 // Settings renders its dialogs in the page content (AccountDialogs.astro).
 assert.equal(dialogsInOverlays(doc(`<main>${dialog}</main>${box('')}`)),false);
 assert.equal(dialogsInOverlays(doc(`<main>${dialog}</main>${box(dialog)}`)),false);
});
