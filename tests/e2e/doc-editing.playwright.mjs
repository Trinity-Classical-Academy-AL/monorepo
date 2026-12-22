// Editing a document draft feels like a word processor (portal/src/scripts/doc-editor.ts, Tiptap): a battery of
// everyday editing moves, each checked against the Markdown the page saves (read back from the database) and the
// page itself. It runs against a dev server on a scratch document it creates and deletes.
//   DATABASE_URL=postgres://… PORTAL_E2E_URL=http://127.0.0.1:3510 node tests/e2e/doc-editing.playwright.mjs
// Sign-in is the dev server's /dev/login (local dev only), or with PERF_SEED the e2e seed's sessions. PLAYWRIGHT_MODULE points at playwright when it isn't
// installed here; CHROME_PATH (or HS) at a Chromium. ONLY=<words>[|<words>…] runs the scenarios whose names contain them.
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { createDoc, db, docsReady } = await import('@tca/school');

const base = process.env.PORTAL_E2E_URL || 'http://127.0.0.1:3510';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const only = process.env.ONLY;
const sql = db();
await docsReady();
const doc = await createDoc({ title: `Editing battery ${Date.now()}`, audience: 'staff', by: 'e2e@example.com' });
assert.ok(doc.ok, 'scratch document');
const url = `${base}/staff/documents/${doc.slug}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || process.env.HS || undefined });
const errors = [];
let current = '';
// PERF_SEED: run against the e2e seed rather than a dev-seeded database (/dev/login needs `npm run dev:seed`).
const e2eSeed = process.env.PERF_SEED ? JSON.parse((await import('node:fs')).readFileSync(process.env.PERF_SEED, 'utf8')) : null;
const results = [];

async function signedIn(role, options = {}) {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options });
	if (e2eSeed) {
		// The e2e seed (tests/e2e/seed.mjs) has no dev accounts: its office (Admin) and teacher (Staff) sessions instead.
		await context.addCookies([{ name: 'tca_family_session', value: e2eSeed.cookies[{ admin: 'office', staff: 'teacher' }[role]], url: base }]);
	} else {
		const response = await context.request.post(`${base}/dev/login`, { form: { role }, headers: { origin: base }, maxRedirects: 0 });
		assert.ok(response.status() < 400, `${role} signs in`);
	}
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	page.on('pageerror', (error) => errors.push(`${role}: ${error.message}`));
	// Console errors too (a hydration mismatch is one), but not the dev server's own (Vite's re-optimized deps).
	page.on('console', (message) => { if (message.type() === 'error' && !/Outdated Optimize Dep/.test(message.text())) errors.push(`${role} console: ${message.text().slice(0, 200)}`); });
	// A refused save says why (a conflict names the revisions it was based on).
	page.on('response', async (response) => { if (response.status() === 409) errors.push(`${role} 409 in “${current}”: ${(await response.text().catch(() => '')).slice(0, 160)} base=${response.request().postDataBuffer()?.toString().match(/name="base"\r\n\r\n([^\r]*)/)?.[1]}`); });
	return { context, page };
}

const body = async () => String((await sql`select body_markdown from document_versions where id = ${doc.versionId}`)[0].body_markdown);
const setBody = (markdown) => sql`update document_versions set body_markdown = ${markdown} where id = ${doc.versionId}`;

/** A page on the scratch document, its editor mounted. `shell`: .shell-d (desktop) or .shell-m (phone). */
async function load(page, markdown, shell = '.shell-d') {
	if (markdown !== undefined) await setBody(markdown);
	await page.goto(url);
	await page.waitForFunction((s) => document.querySelector(`${s} .de-page`)?.editor, shell, { timeout: 20000 });
	return makeTools(page, shell);
}

function makeTools(page, shell) {
	const ed = `${shell} .de-page`;
	const tools = {
		ed,
		/** Wait for the autosave to land, then the saved Markdown. */
		saved: async () => { await page.waitForFunction((s) => document.querySelector(`${s} [data-de-status]`)?.dataset.state === 'saved', shell, { timeout: 10000 }); return body(); },
		/** Put the caret just before or after `text` (first match), focused. */
		caret: (text, where = 'after') => page.evaluate(([ed, text, where]) => {
			const editor = document.querySelector(ed).editor;
			let at = null;
			editor.state.doc.descendants((node, pos) => {
				if (at !== null) return false;
				if (!node.isTextblock) return true;
				const index = node.textContent.indexOf(text);
				if (index >= 0) at = pos + 1 + index + (where === 'after' ? text.length : 0);
				return false;
			});
			if (at === null) throw new Error(`no "${text}"`);
			editor.chain().focus().setTextSelection(at).run();
			// Tiptap focuses on the next frame.
			return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		}, [ed, text, where]),
		/** Select from just before `from` to just after `to` (texts in the document). */
		select: (from, to = from) => page.evaluate(([ed, from, to]) => {
			const editor = document.querySelector(ed).editor;
			const find = (text, after) => {
				let at = null;
				editor.state.doc.descendants((node, pos) => {
					if (at !== null) return false;
					if (!node.isTextblock) return true;
					const index = node.textContent.indexOf(text);
					if (index >= 0) at = pos + 1 + index + (after ? text.length : 0);
					return false;
				});
				if (at === null) throw new Error(`no "${text}"`);
				return at;
			};
			editor.chain().focus().setTextSelection({ from: find(from, false), to: find(to, true) }).run();
			return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		}, [ed, from, to]),
		/** Paste as a browser would: a paste event carrying HTML and/or plain text. */
		paste: (data) => page.evaluate(([ed, data]) => {
			const transfer = new DataTransfer();
			for (const [type, value] of Object.entries(data)) transfer.setData(type, value);
			document.querySelector(ed).dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
		}, [ed, data]),
		/** The top-level blocks as tag + attributes + text, e.g. "h2[data-n=1.]:Title". */
		blocks: () => page.evaluate((ed) => [...document.querySelector(ed).children].map((node) => {
			const attrs = [...node.attributes].filter((attr) => !['class', 'id'].includes(attr.name)).map((attr) => `${attr.name}=${attr.value}`);
			if (node.tagName === 'HR') return 'hr';
			return `${node.tagName.toLowerCase()}${attrs.length ? `[${attrs.join(',')}]` : ''}:${node.textContent}`;
		}), ed),
		press: async (keys, times = 1) => { for (let i = 0; i < times; i += 1) await page.keyboard.press(keys); },
		type: (text) => page.keyboard.type(text, { delay: 10 }),
		status: () => page.locator(`${shell} [data-de-status]`).textContent(),
	};
	return tools;
}

async function scenario(name, fn) {
	if (only && !only.split('|').some((part) => name.includes(part))) return;
	current = name;
	try {
		await fn();
		results.push([name, 'ok']);
		console.log(`ok    ${name}`);
	} catch (error) {
		results.push([name, error.message]);
		console.log(`FAIL  ${name}\n      ${error.message.split('\n').join('\n      ')}`);
	}
}

const admin = await signedIn('admin');
const page = admin.page;

try {
	await scenario('paragraphs: Enter splits, Backspace at a start joins, Delete at an end joins', async () => {
		const t = await load(page, 'First line');
		await t.caret('First line');
		await t.press('Enter'); await t.type('Second');
		await t.press('Enter'); await t.type('Third');
		assert.equal(await t.saved(), 'First line\n\nSecond\n\nThird');
		await t.caret('Second', 'before'); await t.press('Backspace');
		assert.equal(await t.saved(), 'First lineSecond\n\nThird');
		await t.caret('First lineSecond'); await t.press('Delete');
		assert.equal(await t.saved(), 'First lineSecondThird');
	});

	await scenario('caret: arrows move between lines right after a click (no key is lost)', async () => {
		const t = await load(page, '# Heading\n\nOne\n\nTwo\n\nThree');
		const where = () => page.evaluate(() => { const s = getSelection(); return `${s.anchorNode.textContent}:${s.anchorOffset}`; });
		await page.locator(`${t.ed} p >> nth=2`).click({ position: { x: 2, y: 5 } });
		assert.equal(await where(), 'Three:0');
		await t.press('ArrowUp'); await t.press('ArrowUp');
		assert.equal(await where(), 'One:0');
		await t.press('ArrowUp');
		assert.equal(await where(), 'Heading:0');
		await t.press('ArrowDown', 3); await t.press('End'); await t.type('!');
		assert.equal(await t.saved(), '# Heading\n\nOne\n\nTwo\n\nThree!');
	});

	await scenario('headings: Enter at the end makes a clean paragraph; in the middle it splits; Backspace joins into the heading', async () => {
		const t = await load(page, '# Title\n\nBody');
		await t.caret('Title'); await t.press('Enter'); await t.type('New para');
		assert.deepEqual(await t.blocks(), ['h2:Title', 'p:New para', 'p:Body'], 'a plain paragraph, nothing carried over');
		assert.equal(await page.locator(`${t.ed} > p >> nth=0`).innerHTML(), 'New para', 'no spans or styles');
		assert.equal(await t.saved(), '# Title\n\nNew para\n\nBody');
		await t.caret('Ti'); await t.press('Enter');
		assert.equal(await t.saved(), '# Ti\n\n# tle\n\nNew para\n\nBody');
		await t.caret('New para', 'before'); await t.press('Backspace');
		assert.equal(await t.saved(), '# Ti\n\n# tleNew para\n\nBody');
	});

	for (const [marker, tag, md] of [['- ', 'ul', '-'], ['1. ', 'ol', '1.']]) {
		await scenario(`lists (${marker.trim()}): make, add, exit, nest, un-nest, lift`, async () => {
			const t = await load(page, 'Intro');
			const n = (i) => md === '-' ? '-' : `${i}.`;
			await t.caret('Intro'); await t.press('Enter');
			await t.type(`${marker}one`); await t.press('Enter'); await t.type('two'); await t.press('Enter'); await t.press('Enter'); await t.type('after');
			assert.equal(await page.locator(`${t.ed} > ${tag} > li`).count(), 2);
			assert.equal(await t.saved(), `Intro\n\n${n(1)} one\n${n(2)} two\n\nafter`);
			await t.caret('two', 'before'); await t.press('Tab');
			assert.equal(await page.locator(`${t.ed} > ${tag} > li > ${tag} > li`).count(), 1, 'nested');
			assert.equal(await t.saved(), `Intro\n\n${n(1)} one\n  ${n(1)} two\n\nafter`);
			await t.press('Shift+Tab');
			assert.equal(await t.saved(), `Intro\n\n${n(1)} one\n${n(2)} two\n\nafter`);
			await t.caret('one', 'before'); await t.press('Backspace');
			assert.equal(await t.saved(), `Intro\n\none\n\n${n(1)} two\n\nafter`);
		});
	}

	await scenario('heading styles: # ## ###, the style select, ⌘⌥ shortcuts, back to Normal text', async () => {
		const t = await load(page, 'Body');
		await t.caret('Body', 'before'); await t.press('Enter'); await t.press('ArrowUp');
		await t.type('# One'); await t.press('Enter'); await t.type('## Two'); await t.press('Enter'); await t.type('### Three');
		assert.equal(await t.saved(), '# One\n\n## Two\n\n### Three\n\nBody');
		assert.deepEqual((await t.blocks()).slice(0, 3), ['h2:One', 'h3:Two', 'h4:Three']);
		await t.caret('Body');
		await page.selectOption(`.shell-d [data-de-style]`, 'h3');
		assert.equal(await t.saved(), '# One\n\n## Two\n\n### Three\n\n## Body');
		await t.caret('Body'); await t.press(`${mod}+Alt+Digit1`);
		assert.equal(await page.locator('.shell-d [data-de-style]').inputValue(), 'h2', 'the select follows');
		assert.equal(await t.saved(), '# One\n\n## Two\n\n### Three\n\n# Body');
		await t.press(`${mod}+Alt+Digit3`);
		assert.equal(await t.saved(), '# One\n\n## Two\n\n### Three\n\n### Body');
		await t.press(`${mod}+Alt+Digit0`);
		assert.equal(await t.saved(), '# One\n\n## Two\n\n### Three\n\nBody');
		await t.caret('Two'); await page.selectOption(`.shell-d [data-de-style]`, 'p');
		assert.equal(await t.saved(), '# One\n\nTwo\n\n### Three\n\nBody');
	});

	await scenario('numbered headings: toggle on and off; numbers follow deletes and moves live', async () => {
		const t = await load(page, '# A\n\nText a\n\n# B\n\nText b\n\n# C\n\nText c');
		const number = page.locator('.shell-d .de-bar [data-de-cmd=number]');
		await t.caret('Text a');
		assert.equal(await number.isDisabled(), true, 'nothing to number outside a heading');
		await t.caret('A'); assert.equal(await number.isDisabled(), false);
		await number.click();
		assert.equal(await t.saved(), '# 1. A\n\nText a\n\n# B\n\nText b\n\n# C\n\nText c');
		await t.select('A', 'C'); await number.click();
		assert.equal(await t.saved(), '# 1. A\n\nText a\n\n# 2. B\n\nText b\n\n# 3. C\n\nText c');
		assert.deepEqual((await t.blocks()).filter((b) => b.startsWith('h2')), ['h2[data-n=1.]:A', 'h2[data-n=2.]:B', 'h2[data-n=3.]:C']);
		// Delete heading B and its text: C becomes 2 at once.
		await t.select('B', 'Text b'); await t.press('Backspace'); await t.press('Backspace');
		assert.deepEqual((await t.blocks()).filter((b) => b.startsWith('h2')), ['h2[data-n=1.]:A', 'h2[data-n=2.]:C'], 'renumbered live');
		assert.equal(await t.saved(), '# 1. A\n\nText a\n\n# 2. C\n\nText c');
		// Move A (and its text) after C: cut, paste at the end.
		await t.select('A', 'Text a');
		const cut = await page.evaluate((ed) => {
			const transfer = new DataTransfer();
			document.querySelector(ed).dispatchEvent(new ClipboardEvent('cut', { clipboardData: transfer, bubbles: true, cancelable: true }));
			return { html: transfer.getData('text/html'), text: transfer.getData('text/plain') };
		}, t.ed);
		await t.press('Backspace');
		await t.caret('Text c'); await t.press('Enter');
		await t.paste({ 'text/html': cut.html, 'text/plain': cut.text });
		assert.deepEqual((await t.blocks()).filter((b) => b.startsWith('h2')), ['h2[data-n=1.]:C', 'h2[data-n=2.]:A'], 'moved: renumbered live');
		assert.equal(await t.saved(), '# 1. C\n\nText c\n\n# 2. A\n\nText a');
		// Off again, from the bar over a selection; "1. " typed at a heading's start numbers it.
		await t.select('C'); await page.keyboard.up('Shift');
		await page.evaluate(() => document.querySelector('.shell-d [data-sd-root]').dispatchEvent(new MouseEvent('mouseup', { bubbles: true })));
		await page.locator('.shell-d .de-float [data-de-cmd=number]').click();
		assert.equal(await t.saved(), '# C\n\nText c\n\n# 1. A\n\nText a');
		await t.caret('C', 'before'); await t.type('1. ');
		assert.equal(await t.saved(), '# 1. C\n\nText c\n\n# 2. A\n\nText a');
		// A new heading after Enter in a numbered heading's text is numbered like its neighbors.
		await t.caret('Text c'); await t.press('Enter'); await t.type('# New');
		assert.equal(await t.saved(), '# 1. C\n\nText c\n\n# 2. New\n\n# 3. A\n\nText a');
	});

	await scenario('dividers: --- then Enter or space; Backspace after one removes it', async () => {
		const t = await load(page, 'Above');
		await t.caret('Above'); await t.press('Enter'); await t.type('---'); await t.press('Enter'); await t.type('Below');
		assert.deepEqual(await t.blocks(), ['p:Above', 'hr', 'p:Below']);
		assert.equal(await t.saved(), 'Above\n\n---\n\nBelow');
		await t.caret('Below', 'before'); await t.press('Backspace');
		assert.equal(await t.saved(), 'Above\n\nBelow');
		await t.caret('Below'); await t.press('Enter'); await t.type('--- '); await t.type('End');
		assert.equal(await t.saved(), 'Above\n\nBelow\n\n---\n\nEnd');
		await t.caret('Above'); await page.locator('.shell-d .de-bar [data-de-cmd=divider]').click(); await t.type('Mid');
		assert.equal(await t.saved(), 'Above\n\n---\n\nMid\n\nBelow\n\n---\n\nEnd');
	});

	await scenario('bold and italic: shortcuts and the selection bar, off again, typing on after them', async () => {
		const t = await load(page, 'make this bold and that italic');
		await t.select('this'); await t.press(`${mod}+b`);
		assert.equal(await t.saved(), 'make **this** bold and that italic');
		assert.equal(await page.locator('.shell-d .de-bar [data-de-cmd=bold]').evaluate((b) => b.classList.contains('on')), true, 'the toolbar shows it');
		await t.press(`${mod}+b`);
		assert.equal(await t.saved(), 'make this bold and that italic');
		await t.caret('bold', 'before'); await t.press('Shift+ArrowRight', 4);
		await page.keyboard.up('Shift');
		await page.locator('.shell-d .de-float [data-de-cmd=bold]').click();
		assert.equal(await t.saved(), 'make this **bold** and that italic');
		await t.caret('that', 'before'); await t.press('Shift+ArrowRight', 4);
		await page.locator('.shell-d .de-float [data-de-cmd=italic]').click();
		assert.equal(await t.saved(), 'make this **bold** and *that* italic');
		await t.select('italic'); await t.press(`${mod}+i`);
		assert.equal(await t.saved(), 'make this **bold** and *that* *italic*');
		// Typing on at the end of italic text stays italic (as in Google Docs); ⌘B starts bold, ⌘B again ends it.
		await t.caret('italic'); await t.type('.'); await t.press(`${mod}+i`); await t.press(`${mod}+b`); await t.type(' Strong'); await t.press(`${mod}+b`); await t.type(' plain');
		assert.equal(await t.saved(), 'make this **bold** and *that* *italic.* **Strong** plain');
	});

	await scenario('links: ⌘K box, paste a URL over a selection, typed URL, remove', async () => {
		const t = await load(page, 'visit our site today');
		await t.select('our site'); await t.press(`${mod}+k`);
		await page.locator('.shell-d [data-de-link-url]').waitFor({ state: 'visible' });
		await page.keyboard.type('example.org'); await page.keyboard.press('Enter');
		assert.equal(await t.saved(), 'visit [our site](https://example.org) today');
		await t.select('today'); await t.paste({ 'text/plain': 'https://tca.example/calendar' });
		assert.equal(await t.saved(), 'visit [our site](https://example.org) [today](https://tca.example/calendar)');
		await t.caret('today'); await t.type(' or see https://tca.example/x ok');
		assert.equal(await t.saved(), 'visit [our site](https://example.org) [today](https://tca.example/calendar) or see [https://tca.example/x](https://tca.example/x) ok');
		await t.caret('our', 'after'); await t.press(`${mod}+k`);
		assert.equal(await page.locator('.shell-d [data-de-link-url]').inputValue(), 'https://example.org', 'the box shows the link');
		await page.locator('.shell-d [data-de-link-remove]').click();
		assert.equal(await t.saved(), 'visit our site [today](https://tca.example/calendar) or see [https://tca.example/x](https://tca.example/x) ok');
		await t.select('visit'); await t.press(`${mod}+k`); await page.keyboard.type('javascript:alert(1)'); await page.keyboard.press('Enter');
		assert.equal((await t.saved()).startsWith('visit our'), true, 'an unsafe link isn’t made');
	});

	await scenario('undo and redo: text and formatting over several steps, and after an autosave', async () => {
		const t = await load(page, 'one');
		await t.caret('one'); await t.type(' two');
		await page.waitForTimeout(600);
		await t.select('two'); await t.press(`${mod}+b`);
		await page.waitForTimeout(600);
		await t.caret('two'); await t.press('Enter'); await t.type('three');
		assert.equal(await t.saved(), 'one **two**\n\n**three**', 'saved before undoing (Enter after bold text keeps bold, as in Google Docs)');
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'one **two**', 'undo after an autosave (the typed word, then the line break)');
		assert.equal(await page.locator(`${t.ed} > p`).count(), 2);
		await t.press(`${mod}+z`);
		assert.equal(await page.locator(`${t.ed} > p`).count(), 1);
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'one two', 'formatting undone');
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'one');
		await t.press(`${mod}+Shift+z`); await t.press(`${mod}+Shift+z`);
		assert.equal(await t.saved(), 'one **two**');
		await t.press(`${mod}+y`); await t.press(`${mod}+y`);
		assert.equal(await t.saved(), 'one **two**\n\n**three**');
	});

	await scenario('paste: Google Docs HTML comes in clean; plain text makes a paragraph a line', async () => {
		const t = await load(page, '');
		await page.locator(t.ed).click();
		const docs = '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1234"><h1 dir="ltr" style="line-height:1.38"><span style="font-size:20pt;font-family:Arial;font-weight:400">2. Costs</span></h1>'
			+ '<p dir="ltr"><span style="font-weight:400">Fees are </span><span style="font-weight:700">due</span><span style="font-weight:400"> in </span><span style="font-style:italic;font-weight:400">August</span><span style="font-weight:400">.</span></p><br>'
			+ '<ul style="margin-top:0"><li dir="ltr" style="list-style-type:disc"><p dir="ltr"><span style="font-weight:400">One</span></p></li><li dir="ltr"><p dir="ltr"><span style="font-weight:400">Two</span></p></li></ul><br>'
			+ '<h2 dir="ltr"><span style="font-size:16pt;text-decoration:underline">Plain heading</span></h2><p dir="ltr"><span style="font-weight:400;color:#ff0000;background-color:yellow">Red text</span> <img src="x.png"></p></b>';
		await t.paste({ 'text/html': docs, 'text/plain': 'ignored' });
		assert.equal(await t.saved(), '# 1. Costs\n\nFees are **due** in *August*.\n\n- One\n- Two\n\n# Plain heading\n\nRed text');
		assert.equal(await page.locator(`${t.ed} [style], ${t.ed} img, ${t.ed} span`).count(), 0, 'no styles, images or spans');
		await t.caret('Red text'); await t.press('Enter');
		await t.paste({ 'text/plain': 'Para one\nstill one\n\nPara two\n\n\nPara three' });
		assert.equal(await t.saved(), '# 1. Costs\n\nFees are **due** in *August*.\n\n- One\n- Two\n\n# Plain heading\n\nRed text\n\nPara one\n\nstill one\n\nPara two\n\nPara three');
	});

	await scenario('selections: bold across paragraphs; select all and delete leaves an empty page with its placeholder', async () => {
		const t = await load(page, 'alpha one\n\nbeta two');
		await t.select('one', 'beta'); await t.press(`${mod}+b`);
		assert.equal(await t.saved(), 'alpha **one**\n\n**beta** two');
		await t.caret('two'); await t.press(`${mod}+a`); await t.press('Backspace');
		assert.equal(await t.saved(), '');
		assert.equal(await page.locator(t.ed).evaluate((el) => el.classList.contains('de-empty') && getComputedStyle(el, '::before').content), '"Start writing."');
		await t.type('Fresh start');
		assert.equal(await t.saved(), 'Fresh start');
	});

	await scenario('autosave never moves the caret: type, wait for Saved, keep typing', async () => {
		const t = await load(page, 'Hello\n\nSecond paragraph');
		await t.caret('Hello'); await t.type(' world');
		assert.equal(await t.saved(), 'Hello world\n\nSecond paragraph');
		await page.waitForTimeout(300);
		await t.type(', again');
		assert.equal(await t.saved(), 'Hello world, again\n\nSecond paragraph');
		const caret = await page.evaluate(() => { const s = getSelection(); return `${s.anchorNode.textContent}|${s.anchorOffset}`; });
		assert.equal(caret, 'Hello world, again|18');
	});

	await scenario('comments: comment on a passage; the highlight follows text typed before it', async () => {
		const t = await load(page, 'The quick brown fox jumps over the lazy dog.\n\nA brown fox again.');
		await t.caret('brown', 'before'); await t.press('Shift+ArrowRight', 9); await page.keyboard.up('Shift');
		const comment = page.locator('.shell-d .de-float [data-sd-comment]');
		await comment.waitFor({ state: 'visible' });
		assert.deepEqual(await page.locator('.shell-d .de-float button:visible').evaluateAll((buttons) => buttons.map((b) => b.dataset.deCmd || 'comment')), ['bold', 'italic', 'link', 'heading', 'comment'], 'heading numbers only on a heading');
		await comment.click();
		await page.locator('.shell-d [data-sd-composer] textarea').fill('Battery comment');
		await Promise.all([page.waitForURL(/thread=/), page.locator('.shell-d [data-sd-composer] button.sd-primary').click()]);
		await page.waitForFunction(() => document.querySelector('.shell-d .sd-hl'));
		const [thread] = await sql`select id, quote, quote_occurrence from document_comments where version_id = ${doc.versionId} and parent_id is null`;
		assert.deepEqual([thread.quote, thread.quote_occurrence], ['brown fox', 0]);
		const t2 = makeTools(page, '.shell-d');
		assert.deepEqual(await page.locator('.shell-d .sd-hl').allTextContents(), ['brown fox']);
		await t2.caret('The', 'before'); await t2.type('Very ');
		assert.deepEqual(await page.locator('.shell-d .sd-hl').allTextContents(), ['brown fox'], 'the highlight moved with its text');
		await t2.caret('quick'); await t2.type(' quick');
		assert.deepEqual(await page.locator('.shell-d .sd-hl').allTextContents(), ['brown fox']);
		assert.equal(await t2.saved(), 'Very The quick quick brown fox jumps over the lazy dog.\n\nA brown fox again.');
		await page.reload();
		await page.waitForFunction(() => document.querySelector('.shell-d .sd-hl'));
		assert.deepEqual(await page.locator('.shell-d .sd-hl').allTextContents(), ['brown fox'], 'after a reload too');
		// A click on the passage activates its card.
		await page.locator('.shell-d .sd-card.on').evaluateAll((cards) => cards.forEach((card) => card.classList.remove('on')));
		await page.locator('.shell-d .sd-hl').click();
		assert.equal(await page.locator('.shell-d .sd-card.on').count(), 1);
		await sql`delete from document_comments where version_id = ${doc.versionId}`;
	});

	await scenario('staff: the same document, read-only; a selection offers Comment only', async () => {
		await setBody('# Rules\n\nStaff read this paragraph.');
		const staff = await signedIn('staff');
		const t = await load(staff.page, undefined);
		assert.equal(await staff.page.locator(t.ed).getAttribute('contenteditable'), 'false');
		assert.equal(await staff.page.locator('.shell-d .de-bar').count(), 0, 'no toolbar');
		await staff.page.locator(`${t.ed} p`).dblclick({ position: { x: 20, y: 10 } });
		await staff.page.locator('.shell-d .de-float').waitFor({ state: 'visible' });
		assert.deepEqual(await staff.page.locator('.shell-d .de-float button:visible').allTextContents(), ['Comment']);
		await staff.page.keyboard.type('xyz');
		await staff.page.waitForTimeout(500);
		assert.equal(await staff.page.locator(t.ed).textContent(), 'RulesStaff read this paragraph.');
		assert.equal(await body(), '# Rules\n\nStaff read this paragraph.');
		await staff.context.close();
	});

	await scenario('dividers: ↑/↓ step over a divider (typing never replaces it); a divider at the end gets a line', async () => {
		const t = await load(page, 'Above\n\n---\n\n---\n\nBelow');
		await t.caret('Above'); await page.waitForTimeout(50); await t.press('ArrowDown'); await t.type('X');
		assert.deepEqual(await t.blocks(), ['p:Above', 'hr', 'hr', 'p:BelowX'], '↓ goes past both dividers');
		await t.press('ArrowUp'); await t.type('Y');
		assert.deepEqual(await t.blocks(), ['p:AboveY', 'hr', 'hr', 'p:BelowX'], '↑ too');
		assert.equal(await t.saved(), 'AboveY\n\n---\n\n---\n\nBelowX');
		const t2 = await load(page, 'Text\n\n---');
		await t2.caret('Text'); await page.waitForTimeout(50); await t2.press('ArrowDown'); await t2.type('After');
		assert.equal(await t2.saved(), 'Text\n\n---\n\nAfter');
	});

	await scenario('lists: Backspace after a list joins its last item; Delete at the last item pulls the next line up', async () => {
		const t = await load(page, '- one\n  - two\n\nafter\n\nnext');
		await t.caret('after', 'before'); await page.waitForTimeout(50); await t.press('Backspace');
		assert.equal(await t.saved(), '- one\n  - twoafter\n\nnext');
		await t.caret('twoafter'); await page.waitForTimeout(50); await t.press('Delete');
		assert.equal(await t.saved(), '- one\n  - twoafternext');
	});

	await scenario('selection: a triple click selects the paragraph (typing replaces just it); ⌘A shows no bar', async () => {
		const t = await load(page, 'Alpha beta gamma.\n\n# Heading here\n\nSecond para here.');
		await page.locator(`${t.ed} p >> nth=0`).click({ clickCount: 3, position: { x: 60, y: 10 } });
		await t.type('Replaced');
		assert.equal(await t.saved(), 'Replaced\n\n# Heading here\n\nSecond para here.');
		// A double click, then more clicks (a fast fourth and fifth): still just the heading.
		await page.locator(`${t.ed} h2`).dblclick({ position: { x: 30, y: 10 } });
		await page.locator(`${t.ed} h2`).click({ clickCount: 3, position: { x: 30, y: 10 } });
		await t.type('New');
		assert.equal(await t.saved(), 'Replaced\n\n# New\n\nSecond para here.');
		await t.press(`${mod}+a`); await page.waitForTimeout(150);
		assert.equal(await page.locator('.shell-d .de-float').isHidden(), true, 'no bar over the whole document');
		await t.select('Second'); await page.waitForTimeout(100);
		await page.locator('.shell-d .de-float').waitFor({ state: 'visible' });
		await t.press('Escape');
		assert.equal(await page.locator('.shell-d .de-float').isHidden(), true, 'Escape puts the bar away');
	});

	await scenario('undo: a word at a time, not the whole burst of typing; Enter is its own step', async () => {
		const t = await load(page, 'Start');
		await t.caret('Start'); await page.keyboard.type(' one two three', { delay: 30 });
		await t.press('Enter'); await page.keyboard.type('four five', { delay: 30 });
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'Start one two three\n\nfour');
		await t.press(`${mod}+z`); await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'Start one two three');
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), 'Start one two');
	});

	await scenario('paste: Word lists come in as lists; web pages, tables and inline phrases come in clean', async () => {
		const t = await load(page, '');
		await page.locator(t.ed).click();
		const li = (level, marker, text, n = 0) => `<p class=MsoListParagraph style='margin-left:${level / 2}in;text-indent:-.25in;mso-list:l${n} level${level} lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>${marker}<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]>${text}<o:p></o:p></p>`;
		const word = `<html xmlns:o="urn:schemas-microsoft-com:office:office"><head><style>p.MsoNormal{margin:0}</style></head><body><!--StartFragment--><h1>Attendance<o:p></o:p></h1><p class=MsoNormal>Students <b>arrive</b> by <i>8:00</i>.<o:p></o:p></p><p class=MsoNormal><o:p>&nbsp;</o:p></p>`
			+ li(1, '·', 'First') + li(2, 'o', 'Nested') + li(1, '·', 'Second') + `<p class=MsoNormal>Between<o:p></o:p></p>` + li(1, '1.', 'Step one', 1) + li(1, '2.', 'Step two', 1) + '<!--EndFragment--></body></html>';
		await t.paste({ 'text/html': word, 'text/plain': 'ignored' });
		assert.equal(await t.saved(), '# Attendance\n\nStudents **arrive** by *8:00*.\n\n- First\n  - Nested\n- Second\n\nBetween\n\n1. Step one\n2. Step two');
		await t.caret('Step two'); await t.press('Enter'); await t.press('Enter');
		await t.paste({ 'text/html': '<div><h2 style="color:red">Web <code>title</code></h2><div>Text with <u>underline</u> and <s>strike</s>.</div><table><tr><td>Cell A</td><td>Cell <b>B</b></td></tr></table></div>', 'text/plain': 'x' });
		assert.equal(await t.saved(), '# Attendance\n\nStudents **arrive** by *8:00*.\n\n- First\n  - Nested\n- Second\n\nBetween\n\n1. Step one\n2. Step two\n\n# Web title\n\nText with underline and strike.\n\nCell A · Cell **B**');
		const t2 = await load(page, 'Hello world');
		await t2.caret('Hello '); await t2.paste({ 'text/plain': 'brave new ' });
		await t2.paste({ 'text/html': '<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><span style="font-weight:700">bold </span></b>', 'text/plain': 'bold ' });
		assert.equal(await t2.saved(), 'Hello brave new **bold** world', 'a pasted phrase keeps its spaces');
	});

	await scenario('paste: plain text is a paragraph a line, • bullets are a list; copying gives clean plain text that pastes back', async () => {
		const t = await load(page, '');
		await page.locator(t.ed).click();
		await t.paste({ 'text/plain': 'Line A\nLine B\n\n• bullet one\n• bullet two\n\n1) first\n2) second' });
		assert.equal(await t.saved(), 'Line A\n\nLine B\n\n- bullet one\n- bullet two\n\n1. first\n2. second');
		const t2 = await load(page, '# 1. Head\n\nSome **bold** text.\n\n- a\n  - b\n\n> quote');
		await t2.caret('Head', 'before'); await t2.press(`${mod}+a`);
		const copied = await page.evaluate((ed) => {
			const transfer = new DataTransfer();
			document.querySelector(ed).dispatchEvent(new ClipboardEvent('copy', { clipboardData: transfer, bubbles: true, cancelable: true }));
			return transfer.getData('text/plain');
		}, t2.ed);
		assert.equal(copied, 'Head\nSome bold text.\n- a\n  - b\nquote', 'a line a paragraph, no blank runs');
		await load(page, '');
		await page.locator(t.ed).click();
		await t.paste({ 'text/plain': copied });
		assert.equal(await t.saved(), 'Head\n\nSome bold text.\n\n- a\n  - b\n\nquote');
	});

	await scenario('empty lines: a blank line the author leaves is still there after a reload', async () => {
		const t = await load(page, 'One');
		await t.caret('One'); await t.press('Enter'); await t.press('Enter'); await t.type('Two'); await t.press('Enter');
		assert.equal(await t.saved(), 'One\n\n\\\n\nTwo', 'kept as an empty line; the trailing one drops out');
		await load(page);
		assert.deepEqual(await t.blocks(), ['p:One', 'p:', 'p:Two']);
	});

	await scenario('links: typing after a link doesn’t extend it; a click shows a chip (no navigating away); Escape keeps the selection', async () => {
		const t = await load(page, 'Read [the policy](https://example.com/policy) now.');
		await t.caret('the policy'); await t.type('!');
		assert.equal(await t.saved(), 'Read [the policy](https://example.com/policy)! now.');
		const before = page.url();
		const opened = page.context().waitForEvent('page', { timeout: 800 }).catch(() => null);
		await page.locator(`${t.ed} a`).click();
		assert.equal(await opened, null, 'no new tab');
		assert.equal(page.url(), before, 'still here');
		const chip = page.locator('.shell-d [data-de-chip]');
		await chip.waitFor({ state: 'visible' });
		assert.equal(await chip.locator('a').getAttribute('href'), 'https://example.com/policy');
		assert.equal(await chip.locator('a').textContent(), 'example.com/policy');
		await chip.locator('[data-de-chip-edit]').click();
		assert.equal(await page.locator('.shell-d [data-de-link-url]').inputValue(), 'https://example.com/policy', 'Edit opens the box on the whole link');
		await page.keyboard.press(`${mod}+a`); await page.keyboard.type('https://new.example/p'); await page.keyboard.press('Enter');
		assert.equal(await t.saved(), 'Read [the policy](https://new.example/p)! now.');
		await t.caret('the pol'); await chip.waitFor({ state: 'visible' });
		await chip.locator('[data-de-chip-remove]').click();
		assert.equal(await t.saved(), 'Read the policy! now.');
		assert.equal(await chip.isHidden(), true);
		await t.type('X');
		assert.equal(await t.saved(), 'Read the polXicy! now.', 'the caret stays where it was');
		await t.select('Read'); await page.waitForTimeout(50); await t.press(`${mod}+k`); await t.press('Escape');
		assert.deepEqual(await page.evaluate((ed) => { const { from, to } = document.querySelector(ed).editor.state.selection; return [to - from, document.activeElement === document.querySelector(ed)]; }, t.ed), [4, true], 'the selection and focus come back');
	});

	await scenario('page: Tab outside a list keeps the caret in the page; a click in the paper’s margin or below the text puts the caret there', async () => {
		const t = await load(page, 'One two');
		await t.caret('One'); await t.press('Tab'); await t.type('x');
		assert.equal(await t.saved(), 'Onex two');
		const paper = await page.locator('.shell-d .de-paper').boundingBox();
		await page.mouse.click(paper.x + 10, paper.y + 60); await t.type('<');
		await page.mouse.click(paper.x + 300, paper.y + paper.height - 20); await t.type('>');
		assert.equal(await t.saved(), '<Onex two>');
	});

	await scenario('toolbar: lists over several paragraphs, on and off; the list buttons show the list the caret is in', async () => {
		const t0 = await load(page, 'a\n\nb\n\nc');
		await t0.select('a', 'c');
		await page.locator('.shell-d .de-bar [data-de-cmd=bullets]').click();
		assert.equal(await t0.saved(), '- a\n- b\n- c');
		await page.locator('.shell-d .de-bar [data-de-cmd=numbers]').click();
		assert.equal(await t0.saved(), '1. a\n2. b\n3. c');
		await page.locator('.shell-d .de-bar [data-de-cmd=numbers]').click();
		assert.equal(await t0.saved(), 'a\n\nb\n\nc');
		const t = await load(page, '- a\n  1. b');
		await t.caret('b');
		const on = (name) => page.locator(`.shell-d .de-bar [data-de-cmd=${name}]`).evaluate((button) => button.classList.contains('on'));
		assert.deepEqual([await on('bullets'), await on('numbers')], [false, true]);
		await t.caret('a');
		assert.deepEqual([await on('bullets'), await on('numbers')], [true, false]);
	});

	await scenario('caret: arrowing up never hides it under the sticky toolbar', async () => {
		const t = await load(page, Array.from({ length: 50 }, (_, i) => `Paragraph ${i} with enough words in it to wrap onto a second line of the page at this width, or close.`).join('\n\n'));
		await t.caret('Paragraph 40 ', 'before');
		await page.evaluate(() => { const top = getSelection().getRangeAt(0).getBoundingClientRect().top; document.querySelector('main.main').scrollBy(0, top - 70); });
		for (let i = 0; i < 6; i += 1) {
			await t.press('ArrowUp');
			await page.waitForTimeout(40);
			const [caret, bar] = await page.evaluate(() => [getSelection().getRangeAt(0).getBoundingClientRect().top, document.querySelector('.shell-d .de-bar').getBoundingClientRect().bottom]);
			assert.ok(caret >= bar, `caret at ${caret} under the toolbar (bottom ${bar})`);
		}
	});

	await scenario('page: the version tabs hydrate in both copies with no console errors; the phone copy has its own React ids', async () => {
		const seen = [];
		const listen = (message) => { if (message.type() === 'error' || message.type() === 'warning') seen.push(message.text()); };
		page.on('console', listen);
		await load(page, 'Tabs');
		await page.waitForFunction(() => [...document.querySelectorAll('astro-island')].every((island) => !island.hasAttribute('ssr')));
		await page.waitForTimeout(300);
		page.off('console', listen);
		assert.deepEqual(seen.filter((text) => !/Outdated Optimize Dep/.test(text)), [], 'no hydration or other console errors');
		const ids = await page.evaluate(() => [...document.querySelectorAll('.ptabs [id], .ptabs[id]')].map((node) => node.id));
		assert.ok(ids.length >= 2, 'tabs carry ids');
		assert.equal(new Set(ids).size, ids.length, 'no id twice on the page');
		assert.equal(await page.locator('.shell-m [data-de-status]').count(), 1, 'phone copy rendered');
		assert.equal(await page.locator('.shell-m [data-de-root]').getAttribute('data-de-version'), doc.versionId, 'data-* attributes never get -m');
	});

	await scenario('two tabs on one draft: the second’s save is refused (“Changed elsewhere — Reload”), nothing overwritten; own rapid saves and a lost answer never conflict', async () => {
		const one = await load(page, 'Shared text');
		const tab = await admin.context.newPage();
		tab.on('pageerror', (error) => errors.push(`tab: ${error.message}`));
		const two = await load(tab, undefined);
		// Tab one saves several times in a row (each from the revision its last save answered with).
		await one.caret('Shared text');
		for (const word of [' one', ' two', ' three']) { await one.type(word); await one.saved(); }
		await one.type(' four'); await page.waitForTimeout(900); await one.type(' five');
		assert.equal(await one.saved(), 'Shared text one two three four five');
		// Tab two still has the old page: its save is refused, its status says so, and it stops saving.
		await two.caret('Shared text'); await two.type(' from two');
		await tab.waitForFunction(() => document.querySelector('.shell-d [data-de-status]')?.textContent === 'Changed elsewhere — Reload');
		assert.equal(await body(), 'Shared text one two three four five', 'nothing overwritten');
		await two.type(' more'); await tab.waitForTimeout(1200);
		assert.equal(await two.status(), 'Changed elsewhere — Reload', 'no more saves, the status stays');
		assert.equal(await body(), 'Shared text one two three four five');
		await tab.locator('.shell-d [data-de-status] button').click();
		await tab.waitForFunction(() => document.querySelector('.shell-d .de-page')?.editor?.getText().includes('five'));
		assert.equal(await two.status(), 'Saved', 'after the reload it’s their text and saving again');
		await tab.close();
		// A save whose answer is lost (it went through): the retry is no conflict.
		let dropped = false;
		await page.route('**/staff/documents/**', async (route) => {
			if (route.request().method() !== 'POST' || dropped) return route.fallback();
			dropped = true;
			await route.fetch();
			await route.abort('connectionreset');
		});
		await one.caret('five'); await one.type(' six');
		await page.waitForFunction(() => /Retrying/.test(document.querySelector('.shell-d [data-de-status]')?.textContent ?? ''));
		await one.type(' seven');
		await page.waitForFunction(() => document.querySelector('.shell-d [data-de-status]')?.dataset.state === 'saved', null, { timeout: 15000 });
		await page.unroute('**/staff/documents/**');
		assert.equal(await body(), 'Shared text one two three four five six seven');
		// The dropped answer is the test's own doing, not a page error.
		for (let i = errors.length - 1; i >= 0; i -= 1) if (/ERR_CONNECTION_RESET/.test(errors[i])) errors.splice(i, 1);
		await one.type(' eight');
		assert.equal(await one.saved(), 'Shared text one two three four five six seven eight', 'and saving carries on');
	});

	await scenario('smart punctuation: quotes curl, apostrophes, word--word and spaced -- dashes; not in addresses or at a line’s start; ⌘Z undoes just the conversion', async () => {
		const t = await load(page, 'Start');
		await t.caret('Start'); await t.press('Enter');
		await t.type(`She said "hi" and it's 9--5 here -- really ('ok') see https://a.org/x--y or a@b.org--`);
		assert.equal(await t.saved(), 'Start\n\nShe said “hi” and it’s 9—5 here – really (‘ok’) see [https://a.org/x--y](https://a.org/x--y) or a@b.org--');
		await t.press('Enter'); await t.type('Say "');
		await t.press(`${mod}+z`);
		assert.equal((await t.blocks()).at(-1), 'p:Say "', '⌘Z right after puts back what was typed');
		await t.press(`${mod}+z`);
		assert.ok(!(await t.blocks()).at(-1).includes('"'), 'a second ⌘Z removes it');
		// Markdown habits are untouched: a divider, a list, a quote, bold.
		await t.press('Enter'); await t.type('---'); await t.press('Enter');
		await t.type('- item'); await t.press('Enter'); await t.press('Enter');
		await t.type('> quoted "q"'); await t.press('Enter'); await t.press('Enter');
		await t.type('**bold** text');
		assert.match(await t.saved(), /\n\n---\n\n- item\n\n> quoted “q”\n\n\*\*bold\*\* text$/);
		// A link's text keeps straight quotes.
		const l = await load(page, 'See [the rules](https://example.org) now');
		await l.caret('the'); await l.type('"');
		assert.equal(await l.saved(), 'See [the" rules](https://example.org) now');
	});

	await scenario('list item to heading: it comes out of the list, the list stays around it, numbers count on, no text lost', async () => {
		const cases = [
			['- A\n- B\n- C', 'B', 'h2', '- A\n\n# B!\n\n- C'],
			['1. A\n2. B\n3. C', 'B', 'h2', '1. A\n\n# B!\n\n2. C'],
			['3. A\n4. B\n5. C', 'C', 'h3', '3. A\n4. B\n\n## C!'],
			['- A\n  - A1\n  - A2\n- B', 'A1', 'h2', '- A\n\n# A1!\n\n- A2\n- B'],
			['- A\n  - A1\n  - A2\n- B', 'A', 'h2', '# A!\n\n- A1\n- A2\n- B'],
			['- Go **now** to [the office](https://x.org)\n- B', 'Go', 'h2', '# Go! **now** to [the office](https://x.org)\n\n- B'],
		];
		for (const [md, at, style, expected] of cases) {
			const t = await load(page, md);
			await t.caret(at);
			await page.selectOption('.shell-d [data-de-style]', style);
			await t.type('!');
			assert.equal(await t.saved(), expected, `${JSON.stringify(md)} at ${at}`);
		}
		// ⌘⌥1 and a selection over several items do the same; ⌘Z puts the list back.
		const t = await load(page, '1. A\n2. B\n3. C\n4. D');
		await t.select('B', 'C'); await t.press(`${mod}+Alt+Digit1`);
		assert.equal(await t.saved(), '1. A\n\n# B\n\n# C\n\n2. D');
		await t.press(`${mod}+z`);
		assert.equal(await t.saved(), '1. A\n2. B\n3. C\n4. D');
	});

	await scenario('first-time feel: empty page and empty heading read cleanly; cutting whole lines moves them; deleting a section leaves a line of text; link box and bars say only what applies', async () => {
		const t = await load(page, '');
		assert.equal(await page.locator(t.ed).evaluate((el) => getComputedStyle(el).borderTopStyle), 'none', 'the empty page is just the paper (no empty-state box)');
		assert.equal(await page.locator('.shell-d .de-paper').evaluate((el) => getComputedStyle(el).cursor), 'text', 'the paper’s margin is writable');
		assert.equal(await page.locator('.shell-d .de-bar [data-de-cmd=number]').evaluate((el) => el.previousElementSibling?.matches('[data-de-style]')), true, 'heading numbers sit with the text style');
		// An empty numbered heading: its number and the "Heading" hint on one line.
		await setBody('# 1. Purpose\n\nText.');
		await load(page, undefined);
		await t.caret('Text.'); await t.press('Enter');
		await page.selectOption('.shell-d [data-de-style]', 'h2');
		const [empty, full] = await page.evaluate(() => [...document.querySelectorAll('.shell-d .de-page h2')].map((h) => h.getBoundingClientRect().height).reverse());
		assert.ok(Math.abs(empty - full) < 2, `one line, as tall as a written heading (${empty} vs ${full})`);
		assert.deepEqual((await t.blocks()).slice(1), ['p:Text.', 'h2[data-n=2.]:']);
		// Cut a whole line (triple click) and paste it elsewhere: no empty line left behind.
		await admin.context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
		await load(page, 'Intro.\n\n# Purpose\n\nMove me.\n\n# Costs\n\nPaid by the fee.\n\nEnd.');
		await page.locator(`${t.ed} p`, { hasText: 'Move me.' }).click({ clickCount: 3 });
		await t.press(`${mod}+x`);
		await t.caret('End.'); await t.press('Enter'); await t.press(`${mod}+v`);
		assert.equal(await t.saved(), 'Intro.\n\n# Purpose\n\n# Costs\n\nPaid by the fee.\n\nEnd.\n\nMove me.');
		// Delete a section (its heading through its text): a plain empty line, not an empty heading.
		await t.select('Costs', 'Paid by the fee.'); await t.press('Backspace');
		assert.deepEqual(await t.blocks(), ['p:Intro.', 'h2:Purpose', 'p:', 'p:End.', 'p:Move me.']);
		// A new link's box has no Remove, and the passage stays marked while the address is typed.
		await t.select('End'); await t.press(`${mod}+k`);
		assert.equal(await page.locator('.shell-d [data-de-link-remove]').isVisible(), false);
		assert.equal(await page.evaluate(() => CSS.highlights.get('de-linking')?.size), 1);
		await page.keyboard.type('example.org'); await t.press('Enter');
		assert.equal(await page.evaluate(() => CSS.highlights.has('de-linking')), false);
		await t.caret('En'); await t.press(`${mod}+k`);
		assert.equal(await page.locator('.shell-d [data-de-link-remove]').isVisible(), true, 'an existing link can be removed');
		await t.press('Escape');
		// The bar over a selection offers heading numbers only on a heading.
		await t.select('Intro'); await page.locator('.shell-d .de-float').waitFor({ state: 'visible' });
		assert.equal(await page.locator('.shell-d .de-float [data-de-cmd=number]').isVisible(), false);
		await t.select('Purpose'); await page.waitForTimeout(100);
		assert.equal(await page.locator('.shell-d .de-float [data-de-cmd=number]').isVisible(), true);
		assert.equal(await t.saved(), 'Intro.\n\n# Purpose\n\n\\\n\n[End](https://example.org).\n\nMove me.', 'the link saved before the next page writes the draft');
	});

	await scenario('phone: the toolbar fits and works; typing saves', async () => {
		const phone = await signedIn('admin', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
		const t = await load(phone.page, 'Phone text', '.shell-m');
		const bar = await phone.page.locator('.shell-m .de-bar').boundingBox();
		assert.ok(bar && bar.x >= 0 && bar.width <= 390, 'toolbar within the screen');
		const bold = await phone.page.locator('.shell-m .de-bar [data-de-cmd=bold]').boundingBox();
		assert.ok(bold && bold.x + bold.width <= 390, 'bold reachable');
		await phone.page.locator(`${t.ed} p`).tap();
		await t.caret('Phone text'); await t.type(' typed');
		await phone.page.locator('.shell-m .de-bar [data-de-cmd=bold]').tap(); await t.type(' bold');
		assert.equal(await t.saved(), 'Phone text typed **bold**');
		// A selection's bar sits below it, clear of the phone's own copy/paste menu above.
		await phone.page.evaluate((ed) => { const editor = document.querySelector(ed).editor; editor.commands.setTextSelection({ from: 1, to: 6 }); }, t.ed);
		await phone.page.locator(`${t.ed} p`).dispatchEvent('touchend');
		const float = phone.page.locator('.shell-m .de-float');
		await float.waitFor({ state: 'visible' });
		const [selectionBottom, barTop] = await phone.page.evaluate(() => [getSelection().getRangeAt(0).getBoundingClientRect().bottom, document.querySelector('.shell-m .de-float').getBoundingClientRect().top]);
		assert.ok(barTop > selectionBottom, 'below the selection');
		await phone.context.close();
	});
} finally {
	await sql`delete from documents where id = ${doc.id}`;
	await browser.close();
	await sql.end();
}

const failed = results.filter(([, outcome]) => outcome !== 'ok');
console.log(`\n${results.length - failed.length}/${results.length} passed${errors.length ? `; page errors:\n  ${errors.join('\n  ')}` : ''}`);
process.exit(failed.length || errors.length ? 1 : 0);
