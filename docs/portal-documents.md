# Portal documents

A document is a document. Its content is either written in the portal (a **page**: table
`documents`, versioned, reviewed with staff) or an **uploaded file** (table `school_documents`).
Format is a property shown as a small tag (`Page`, `PDF`, `File`), never a place.

| Where | What |
|---|---|
| `/admin/documents` | Admin › Documents: every page and file in one list (Document, Category, Who can see it, Status, Updated), filter by category. **New document** → *Write it here* or *Upload a file*. |
| `/staff/documents/<slug>` | A page's review workspace (edit, comment, publish). Opened from either list; keeps the area it was opened from. Only the **draft** takes comments; published and archived versions read clean; the Draft tab leads to the open draft (or admins use *New draft*). |
| `/staff/documents` | Teacher's list of pages in review ("Review drafts"). Admins in the Admin area are sent to `/admin/documents`. |
| `/admin/forms` | Admin › Forms (families' "To do"). `/admin/documents?tab=forms…` redirects here (301). |
| `/documents` | Everyone's reading page (families, teachers, admins, prospects): "For your family" first, then by category. Pages open the reader `/documents/<slug>`; files open a preview (`?doc=<id>`). Staff only rows carry a small "Staff only" tag. |
| `/documents/<slug>` | The reader: the published version only. Signed out, a **Public** document reads in a plain public page (no portal sidebar, no staff links); anything else redirects to sign-in. |
| `/documents/<slug>/v/<number>` | A previous year (see below): a version that was once published, read-only, with a banner back to the current one. Read by exactly who may read the document today. |
| `/handbook` | 302 to `/documents/student-handbook` (portal middleware). `trinityclassical.academy/handbook` 302s to the portal's copy (root `netlify.toml`); the website never keeps its own. |
| `/documents/file/<id>` | A file's download (`?inline=1` previews a PDF). A **Public** file opens without sign-in. `/g/documents/file?id=` still works for families. |
| `/g/documents`, `/g/documents/<id>` | Redirect to `/documents` (keeping `?doc=` and `?q=`). |

## Writing a draft

A version is **one Markdown document**, not a list of sections: `document_versions.body_markdown`.
Every version is the same page
(`DocPage.astro`): an outline (the Heading 1s), the paper (the title is the page header's), and on
a draft the comments beside it. The version tabs carry each version's number and label (hover one
for its date). The header has one button, **Publish** on a draft (or **New draft** when none is
open), and for admins a **⋯** menu: the version's date, *Who can see it*, *Add label*/*Edit label*
and, on a draft, *Delete draft*; each opens a dialog.
Published and archived versions read clean: the Draft tab leads to the open draft. On a draft,
staff select text to comment; admins can also click anywhere in the text and type, like a Google Doc. There is no Save button: it saves
itself a moment after typing stops ("Saving…", then "Saved", at the right of the toolbar),
and leaving the page waits for a pending save. Saving never touches the page, the caret or undo.
Each save names the revision the page last knew (`docRevision`: a hash of how the body renders); when
another tab or admin saved the draft since, the save is refused and the status reads "Changed elsewhere —
Reload": the page stops saving rather than overwrite their work.

The draft's page is a [Tiptap](https://tiptap.dev) (ProseMirror) editor (`scripts/doc-editor.ts`, loaded
only on a draft; read-only for staff); published and archived versions are plain HTML. Its schema
(`scripts/doc-schema.ts`) holds exactly what the Markdown does: paragraphs, Heading 1–3 (drawn as
h2–h4; `numbered` per heading), bold, italic, links (http(s), mailto, tel, #), bulleted and numbered
lists (nested), quotes, dividers and line breaks. Undo/redo (⌘Z, ⌘⇧Z, ⌘Y) is the editor's own.
`prosemirror-view` is pinned to 1.42.9 in `portal/package.json`: 1.43+ handles mouse selection itself
and drops an arrow key pressed right after a click.

The toolbar along the top (admins only) has the text style (Normal text, Heading 1, Heading 2,
Heading 3, Quote) with **1.** beside it, bold, italic, link, bulleted and numbered lists and **Divider** (—). **1.**
numbers a heading (it toggles numbering on the heading(s) at the caret or in the selection; pressed
when the caret is in a numbered heading, disabled outside headings). Selecting text shows
a small bar over it: **Comment** for staff; for admins also bold, italic, link, a Heading 1
on/off (**H**) and, on a heading, **1.** first. Shortcuts: ⌘B, ⌘I, ⌘K, ⌘⇧8, ⌘⇧7, ⌘⌥1/2/3 (headings), ⌘⌥0 (normal text),
⌘\ (clear bold/italic/link), Tab/⇧Tab in a list (nest, un-nest); Enter on an empty list item ends the list,
and Backspace at the start of an item takes it out of the list. Backspace at the start of the line after a
list joins it to the last item, and Delete at the end of the last item pulls the next line up. ↑/↓ step over
a divider to the line past it. Undo goes back about a word at a time (a step at each space, Enter and paste).
A triple click selects the paragraph; cutting whole lines takes the lines away (no empty line is left),
and deleting from a heading's start into the text after it leaves a plain empty line. Making a list item a
heading takes it out of the list (Markdown can't hold a heading in a list): the list stays around it and a
numbered list counts on (`3. ` starts a list at 3). Typing curls quotes and apostrophes and turns
word--word into — and a spaced -- into –, except in links and addresses; ⌘Z right after undoes just that. The caret stays clear of the sticky toolbar as the keys move it.
A caret in a link shows a small chip under it: the address (opens in a new tab), **Edit**, **Remove**;
clicking a link while writing never leaves the page. Typing right after a link doesn't extend it.
Markdown habits typed at the start of a line: `# `, `## `, `### `, `- `, `1. `, `> `, and `---`
then Enter or space for a divider; Backspace at the start of the line after a divider removes it.
`1. ` (or `2.1 `) typed at the start of a heading numbers it; in a paragraph `1. ` starts a numbered
list. A new heading is numbered like the nearest heading at its level before it (after it, if none),
so headings come numbered in a numbered document and plain in a plain one. Paste keeps headings (h1/h2 become Heading 1, h3 Heading 2, h4–h6 Heading 3), dividers, lists,
bold, italic and links (from Google Docs too; a pasted heading starting with a number comes in
numbered; Word's list paragraphs come in as real lists, nested by level; a table's rows become lines)
and drops everything else, empty pasted paragraphs included. Pasted plain text reads as Markdown habits,
each line its own paragraph (list and quote lines stay together; •-style bullets are list items); a few
words pasted into a line keep their spaces. Copied text (plain) is a line per paragraph with lists marked.
A URL pasted over selected text links it, and typed or pasted addresses link themselves.

The Markdown: `#` Heading 1, `##` Heading 2, `###` Heading 3 (rendered h2/h3/h4; the page title
is the h1), `---` (or `***`, `___`) a divider, plus paragraphs, lists (a list inside an item is
indented two spaces), quotes, bold, italic, links and line breaks (a line ending in `\`)
(`doc-text.ts`, `renderMarkdown`). A backslash keeps a character literal (`\*`), so text typed in
the editor that would read as Markdown is saved escaped. An empty line the author leaves between blocks is
a line holding just `\` (an empty paragraph; empty lines at the start and end of the document drop out). Dividers are only where the author puts them.

**Numbered headings** are per heading: a heading whose text starts with a number (`# 1. Purpose`,
`## 2.1 Forms`, `### 3.1.2 Who signs`; the number needs a dot, so `# 2026 Calendar` is just a
title) is numbered. The written number is only a marker: the renderer takes it off the text and
recomputes it from where the heading sits (`headingNumberer`), putting it on the heading as
`data-n="2.1"`, and CSS draws it (`::before`), so it's never part of the text: not in
`docPlainText` (comment quotes), slugs and anchors (`s-purpose`), or the outline/contents titles. The rule: only numbered headings count; Heading 1s are 1., 2., …; a
numbered Heading 2 is "1.1" under a numbered Heading 1, else just "1."; a Heading 3 likewise one
level deeper ("1.1.1"); each heading restarts the count below it. The editor runs the same function
on every change (live, as decorations), and `docJsonToMarkdown` writes each numbered heading with its computed number,
so the raw Markdown reads right (`saveDocDraft` also puts stale written numbers right). The outline
and the reader's contents show the number only for numbered Heading 1s. Nothing else is stored per heading: `docHeadings`
splits the body on Heading 1s for the outline, the reader's contents, the `id="s-<slug>"` anchors
(`?at=<slug>`). `docJsonToMarkdown`
writes the editor's document back into Markdown; `saveDocDraft` stores the whole body (drafts only, row lock,
300,000 characters at most), keeping the stored Markdown when the new text renders the same, so
opening and saving never changes a document.

The comments rail's header (it stays in view, level with the toolbar) steps through open comments
(↑/↓; the title reads "2 of 5" while one is active), **Show N resolved** / **Hide resolved**
(`filter=all`), and **×** hides the cards; a **Comments** button (bottom right) brings them back
(the browser remembers which); on a phone that button opens them as a side sheet. Clicking a card
or its passage makes it active: only then does it show **Resolve**/**Reopen** and a reply box
(**Reply** appears once something is typed; ⌘/Ctrl+Enter sends). A comment is anchored to its
version (`document_comments.version_id`), the quoted text and which occurrence of it in the whole
document's text (`docPlainText`: the rendered text, every block a space, whitespace collapsed; the
editor reads its own document by the same rule, `docText`); a thread whose quote is no longer found
shows "Passage not found" at the top. Commented passages are editor decorations, not `<mark>`s, so
highlights never get into the text the editor saves, and they follow the text as it's edited.
Commenting on a passage saves the draft first, because the server checks the quote against the
saved text.

### From sections to one body

Versions used to be lists of sections (`document_sections`). The change is additive: `docsReady()`
(`school-docs.ts`, which every docs function awaits) converts, once per process and under an
advisory lock, every version whose `body_markdown` is null: `# {section title}` then the section's
text with its headings one level down, sections joined by `---`, `numbered` on, so documents read
exactly as before. Then (`convertNumberedDocs`, same lock) every version still marked `numbered`
gets its Heading 1s' numbers written into the body (`# 1. Purpose`) and `numbered = false`:
numbering used to be per version (every Heading 1 or none). Comment anchors don't move (numbers
aren't text). Nothing reads `numbered` after that; the column stays (additive schema), and new
versions are inserted with it false. Each comment gets the version's id, and each thread's occurrence is recounted
over the whole text (the match its section's occurrence pointed to; null when that can't be told).
`document_sections` and `document_comments.section_id` are kept as they were (nothing reads them
after the conversion). The dev seed (`scripts/dev/seed-docs.mjs`) still writes sections and runs
the same conversion (`convertSectionDocs`).

## Previous years

Every publish archives the version it replaces, so a written document's history is its archived
versions that were once published. When it has any, the reader shows a quiet **Previous years**
disclosure above the text: the last version published under each label (for example "2025–26
School Year"), newest first, leaving out the current version's label (`previousYears` /
`docPreviousYears` in `school-docs.ts`; an unlabeled version stands on its own as "Version N").
Each opens `/documents/<slug>/v/<number>` (`pastDoc`): that version's text with the banner "This is
the 2025–26 handbook. See the current one." linking to `/documents/<slug>`, which always reads the
current published version. Never a draft, never comments, no Review link. A past version opens only
while the document has a published version, and only to the people `canSee` allows for the
document's audience today: signed out only when it is Public (`publicPastDocExists` in middleware);
anything else at that path goes to sign-in like the reader. No schema change: labels and versions
are the existing `document_versions` rows.

## Comments are for drafts

Staff comment on a draft only. Published and archived versions refuse every comment change
(new comment, reply, resolve, reopen, import) in `school-docs.ts` (`commentLock`) and in the
review page's actions, and don't load their comments at all. Readers (`/documents`,
`/documents/<slug>`) never load comments.

## Who can see it

One field, **Who can see it**, identical for both kinds, with "Admins always see everything."
under it. One rule, `canSee(document, viewer)` in `packages/school/src/document-access.ts`, decides
for both kinds; `viewer` is `null` for someone signed out. Access is the union of a person's roles
(a teacher who is also a parent sees both sides).

| Label | Helper | Page stores | File stores | Who sees it |
|---|---|---|---|---|
| Public | Anyone with the link. No sign-in. Can be linked from trinityclassical.academy. | `public` | `public` | everyone, signed in or not |
| Families and staff | Every family and all staff, after signing in. Not on the public website. | `families` | `everyone` | guardians, staff (and students, pages only) |
| Staff only | Teachers and admins, after signing in. Families cannot see it. | `staff` | `staff` | staff |
| One grade (uploads) | Families with a student in this grade, plus staff. | | `grade` | guardians with a student in that grade, staff |
| One family (uploads) | Only this family, plus admins. No other families or teachers. | | `family` | that household's guardians |

Admins see everything. Prospects, applicants and other sign-ins without one of those roles see
**Public only**. New documents start at Families and staff; Public is always a choice. A written
document's visibility is changed from its review page (*Who can see it*, admins); an upload's in
its sheet. Changing it never emails. The reading page leaves out other households' files for
admins (`inReadingList`): admins manage those from Admin › Documents.

Stored values were kept (`families` and `everyone` both read "Families and staff"). The schema
change is additive: `documents.audience`'s check (`documents_audience_check`) is widened in place
to allow `public`, once, by a guarded block in `school-docs-schema.ts`; `school_documents.audience`
never had a check, so `public` and `staff` needed no schema change there (the app writes only the
five values above; anything else is saved as `everyone`).

### Signed out

Middleware lets a signed-out `GET` through to exactly two paths, and only while the document is
published and Public: `/documents/<slug>` (`publicDocExists`) and `/documents/file/<id>`
(`publicFileExists`). Everything else there (Families and staff, Staff only, a draft, a document
that doesn't exist) redirects to sign-in the same way, so nothing about it leaks. The page and the
file route check `canSee` again. Drafts are never public. Public pages are sent `private, no-cache`
with no CDN copy, so a visibility change takes effect at once.

## Email is opt-in, at publish

Visibility and notification are separate. Publishing (a written document's *Publish* confirm, or
an upload's *Publish*) states both facts, for example "Anyone with the link can read it. No one is
emailed." Under it is one checkbox, **off by default**: "Email families that it's available"
("Email staff that it's available" for Staff only), with the exact number it would reach for the
current choice ("Would email 12 families and 4 staff."). Recipients follow visibility
(`pickRecipients`): enrolled households for the family rungs (that grade, or that one family), and
people with staff or admin access for Public, Families and staff, Staff only and One grade. Public
never emails the public. One email per account: a teacher whose household is emailed gets that one.

Nothing else emails: not saving, drafts, unpublishing, visibility changes, the schema change or
seeds. The email is the `document.new` template (Developer › Emails), logged in the email audit
log; locally (`DEV_LOCAL=1`) it is logged and never sent.

## Categories

Uploaded files keep their stored category; pages have no category column yet and are filed
under Handbooks & policies.

| Stored value | Label |
|---|---|
| `Handbooks and policies` | Handbooks & policies |
| `Calendars` | Calendars |
| `Supply lists` | Supply lists |
| `Report cards` | Report cards |
| `Letters` | Letters |
| `Forms and info` | General info |
| anything else | General info (near matches such as `Handbook` or `Newsletters` map to their category) |
