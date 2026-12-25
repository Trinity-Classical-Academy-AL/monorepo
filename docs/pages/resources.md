# Resources — `/resources` and sub-pages

Documentation, policies, and reference material for current and
prospective families. This is the Phase 4 work per `roadmap.md` — lower
priority than the core content pages but important once families are in
the pipeline.

## What goes here

Pulled from the existing site's `About Us` and `Admissions` dropdowns:

- **Tuition & Fee Policy** — board-approved PDF hosted on this site
- **Uniform Policy** — Issuu flipbook of a PDF
- **FAQ** — expandable Q&A from the existing site
- **Calendar** — school calendar (Google Calendar embed or static)

## Route structure

Two options:

### Option A — one page per resource

```
/resources                (index page, links to each sub-page)
/resources/tuition        (self-hosted 2027-2028 PDF)
/resources/uniform        (Issuu embed)
/resources/faq            (native expandable Q&A)
/resources/calendar       (calendar embed)
```

### Option B — one combined page

```
/resources                (all content on one scrollable page with anchor links)
```

**Recommendation: Option A.** Individual pages are easier to share (link
directly to tuition when a family asks), easier to index for search,
and let each page have its own OG image. The index page is a simple
directory.

## The Issuu embed pattern

The existing site uses Issuu's embeddable flipbook viewer for long-form
PDF documents. It's a reasonable choice — Issuu handles the paginated,
zoomable reading experience that PDFs need, and the embed is a simple
iframe.

### How Issuu embeds work

Issuu provides an embed URL like:
```
https://e.issuu.com/embed.html?d=<DOCUMENT_ID>&u=<USER_ID>
```

Placed inside an `<iframe>` it renders a full flipbook reader.

### Tradeoffs

**Pros**
- Zero maintenance — Issuu handles rendering, mobile support, zoom, search
- Matches what families expect from a policy document viewer
- Owner already has these documents uploaded to Issuu

**Cons**
- Third-party dependency with privacy implications
- Can look visually disconnected from the surrounding page design
- Page load hit — Issuu's player is not lightweight
- Doesn't work offline / is harder to archive

### Native PDF pages

`/resources/tuition` hosts the board-approved 2027-2028 policy at
`/TCA-Tuition-and-Fee-Policy-2027-2028.pdf`. The page shows the policy
pages as images inside the same framed viewer, with fullscreen and
download actions. Images are used because many phone browsers do not
render a PDF inside an iframe. Last year's 2026-2027 Issuu document
stays available as a small secondary link.

**Recommendation**: Keep Issuu for the uniform policy flipbook.
Tuition is self-hosted so the public site does not depend on a new
Issuu upload.

## Resources index page structure

```
────────────────────────────────────────────
HERO
  Eyebrow:  RESOURCES
  Headline: "Policies, fees, and answers." (italic Cormorant)
  Lead:     Short paragraph — "Everything you need as a prospective or
            current Trinity family, in one place."

GRID OF RESOURCE CARDS
  (Similar to the HowItWorks program-card grid pattern)
  ┌─────────────────┐ ┌─────────────────┐
  │ TUITION & FEES  │ │ UNIFORM POLICY  │
  │ Short pitch…    │ │ Short pitch…    │
  │ Read →          │ │ Read →          │
  └─────────────────┘ └─────────────────┘
  ┌─────────────────┐ ┌─────────────────┐
  │ FREQUENTLY      │ │ CALENDAR        │
  │ ASKED QUESTIONS │ │                 │
  │ Short pitch…    │ │ Short pitch…    │
  │ View all →      │ │ See the year →  │
  └─────────────────┘ └─────────────────┘
────────────────────────────────────────────
```

## Sub-page structures

### `/resources/tuition`

```
HERO
  Eyebrow:  POLICY DOCUMENT
  Headline: "Tuition & fee policy."
  Lead:     2027-2028 overview of tuition, fees, and payment schedules.

KEY DATES
  First payment May 1; $200 pay-in-full discount; full, biannual,
  or monthly options.

POLICY VIEWER
  Framed, scrollable page images of the 2027-2028 PDF
  Actions: [View Fullscreen] [Download PDF]
  Secondary link: 2026-2027 (previous Issuu document)
```

### `/resources/uniform`

```
HERO
  Eyebrow:  POLICY DOCUMENT
  Headline: "Uniform policy."
  Lead:     Short paragraph about the uniform requirements.

ISSUU EMBED
  Full-width iframe with the flipbook viewer
```

### `/resources/faq`

Native rendering — no external dependency. Simple expandable Q&A using
`<details>` / `<summary>` or a JS-toggled accordion.

```
HERO
  Eyebrow:  RESOURCES · FAQ
  Headline: "Questions we hear a lot."

Q&A LIST
  Grouped by category:
    - About the School
    - Admissions & Enrollment
    - Daily Life
    - Finances
    - Faith & Philosophy
  Each question is a <details> element; open one at a time or
  free-toggle (TBD).

STILL HAVE A QUESTION?
  CTA: "Contact us" → /contact
```

### `/resources/calendar`

Two options:
1. **Google Calendar embed** — iframe with the school's public calendar.
   Quickest to set up, auto-updates.
2. **Static calendar** — hand-maintained in `src/data/events.ts` and
   rendered by Astro. More design control but manual updates.

**Recommendation**: Google Calendar embed. Low maintenance and families
already know how to read a Google Calendar.

## Blockers

- Uniform Policy Issuu document URL (tuition is already self-hosted)
- Existing site FAQ content — need to pull it to
  `src/data/faq.ts`
- Calendar decision (Google Calendar ID if we embed)
- Owner confirms Option A vs B for route structure

## Implementation checklist

- [ ] Decide: sub-pages (A) vs combined (B) — recommend A
- [x] Tuition 2027-2028 PDF is hosted on the site
- [ ] Owner provides Issuu document URL for Uniform
- [ ] Owner provides FAQ content (or confirm to pull from existing site)
- [ ] Build `src/pages/resources/index.astro`
- [x] Build `src/pages/resources/tuition.astro` with the self-hosted 2027-2028 PDF
- [ ] Build `src/pages/resources/uniform.astro` with Issuu embed
- [ ] Build `src/pages/resources/faq.astro` with native accordion
- [ ] (Later) Build `src/pages/resources/calendar.astro`
- [ ] Nav: add `Resources` to navigation (see `navigation.md` Option B)
- [ ] Open Graph images for each sub-page
