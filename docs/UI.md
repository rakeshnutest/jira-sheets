# Chia — UI Guide

Chia is a Google-Sheets-style planning surface over Jira Data Center.
One **workbook** holds vertical **sheet tabs**; each sheet is one **EPIC**.
Inside a sheet: FEAT rows, with TASK and SUBTASK rows beneath them — and the
app will physically refuse any other nesting.

Open the app at `http://<host>:<port>/app` — it lands on the **Kanban board**
(the sheets are one click away in the left rail). Everything except the Admin tab
is login-free; Admin asks for the credentials set at install
(default `panacea` / `panacea`).

---

## The sheet (grid) tab

The left rail lists every epic as a tab (scrollable when they grow); the grid
shows the selected epic's tree.

Rows:
- **＋ FEAT / ＋ Task / ＋ Subtask** — creation follows the nesting law.
  Creating a FEAT asks only for a description — no duration (FEATs roll up
  from their children).
- **Summary / Description** — click to edit in place; every item is editable.
- **Stage** — per-row dropdown through the six-stage pipeline:
  *To start → In progress → Done → Testing pending → Testing done → Automation done*.
  Moving to **Done**:
  1. asks for a GitHub/code link if none is attached yet (the close gate:
     one Gerrit/commit/PR **or** design link is required — override is explicit);
  2. then offers to spawn the **Testing** and **Automation** follow-ups, each
     with its own prompt (own summary/owner). Spawned once, ever — the ledger
     blocks duplicates; "skip" is remembered too.
- **Commit** — tri-state: blank → committed → deferred → blank. Only
  *committed* rows reach the kanban board.
- **Blocked** — red state, shown everywhere the row appears.
- **📌 Pin** — on every card/row; pinned items float and populate the Pinned board.
- **Dates** — Start and End are editable; editing End recalculates Duration
  (inclusive working days: Mon + 5d = Fri). Weekends and admin holidays are
  skipped automatically. Duration takes **every form**: `5` or `5d`
  (working days), `12h` (hours), `3ed` (elapsed days — weekends count), and
  combined `1d4h` — in the Dates dialog and when creating a row. Hours span
  the calendar at the working-day length set in Admin → Calendar (default
  8h/day, so 12h covers 2 days; `1d4h` folds to 12h) and the grid chip shows
  the unit.
- **Predecessors** — Smartsheet-style: type the predecessor's serial number
  (e.g. `3`, `3SS+2d`). The picker groups candidates: same FEAT, same EPIC,
  other epics. Implicit relationship is finish-to-start on the predecessor's
  **end date**; with several predecessors the **latest** one drives (it is
  marked in the row). Cycles are refused with the loop spelled out; nothing
  moves.
- **Component / Sub-component** — blank inherits from the epic/sheet level
  (inherited values are shown muted); set a value to override.
- **Labels** — from the admin catalog only (e.g. `JAN-2027`).
- **💬 Comment** — on every row and card. Comments are always authored as the
  Jira token user (that is how Jira DC attributes them — there is no
  "posted as" choice). Hovering a card shows description + latest comment.

Standup flow: **Clear status** (sheet header, or on the kanban board) resets
the "updated" tick without deleting anything; when someone comments after
that, the row shows *updated* — walk those in standup. One click, no
confirmation (it is not destructive).

Overdue rows get a red *date missed* accent; near-due rows a soft warning.

## Kanban board

Six stage columns of **committed** cards. This is the landing page.

A **dashboard strip** sits above the columns: Total, a tile per stage
(To start / In progress / Done / Testing pending / Testing done / Automation
done, each with its stage color), a Done-% tile (done + testing done +
automation done over what is shown), and red tiles for Blocked and Date
missed when any exist. The numbers always describe the *filtered* view, so
narrowing to JAN-2027 gives you January's summary. The strip is collapsible
(like Top items) — collapsed it keeps a one-line peek ("10 total · 60% done ·
1 blocked"), and the choice is remembered per browser.

Controls at the top:
- **Epics ▾** and **FEATs ▾** — checkbox dropdowns; any subset. *Uncheck all*
  genuinely means none (the board goes empty; it never silently falls back to
  "all"). The same FEAT dropdown exists on the Pinned and Commit boards, and
  per-tab exports honor it.
- **Commit ▾** — pick any mix of ✓ Committed / ○ Deferred / — Blank. An
  explicit choice overrides each board's default (the kanban's committed-only,
  the pinned board's "any state"); it exists on all three boards and exports
  follow it.
- Label / owner filters; all filter choices — commit included — persist per
  browser (localStorage) — your JAN-2027 view is still the JAN-2027 view
  tomorrow. *clear all* resets everything to defaults.
- **Top items** — the executive story: up to 4 hand-written lines, collapsible,
  edited only by hand (it is deliberately not generated from the data).
- **Clear status** for the standup tick, **⬇ Export** for this tab only.
- The stage tick on a card is read-only here — a card can never vanish from a
  click; stage changes happen via the dropdown with an undo toast.

**Per-epic kanban**: every sheet has its own board scoped to that epic.

## Commit board

Three lanes — *Undecided / Deferred / Committed* — grouped by epic inside each
lane, with the same epic/FEAT/commit/label/owner filters. This is where weekly commitment
triage happens; the kanban board then only shows what survived triage.

## Pinned board

The hand-picked set: every pinned card, regardless of commit state or stage.

## Gantt

- **Per-epic**: full task tree, one color per FEAT (children inherit).
- **Global**: FEAT rollup bars across epics, one color per epic; task-level
  dependencies are lifted to the FEATs and labeled "via task".
- Critical path and slack are computed dependency-type-aware; holidays appear
  as shaded non-working days; overdue bars are flagged.
- **Toolbar**: deliberately small — a Dependencies overlay toggle and
  day/week/month zoom. Critical-path highlighting is always on (information,
  not a mode), and bar colour follows the scope automatically: per FEAT
  inside one epic, per EPIC in the global rollup, legend matching.
- **Filter bar (bottom, always visible)**: Epics ▾ and FEATs ▾ checkbox
  dropdowns, plus label and owner filters and a live bar count. Checking
  exactly one epic switches to that epic's detailed tree. The bar stays
  visible even when filters produce zero bars — a filter you cannot see is a
  filter you cannot clear.

## Git tab

Recent commits and merges from the watched repos, linked to rows by issue key.
The GitHub token is **never shown** and has no UI field while healthy: it is
installed by the setup script and rotated from the Admin dashboard; only when
it is absent, expired, or rejected does a one-shot entry field appear.

## Admin tab

The only place with a login. Manage: KPIs, the label catalog (single or bulk
— paste `JAN-2027 FEB-2027 …` in one go — plus **Auto month labels**: switch
it on with a prefix like `pan` and every task/subtask automatically carries
`pan-dec-2026` for its START month (or end month, selectable), following the
date when the schedule moves — no prefix set means nothing is stamped), people, custom fields (they ride
along in exports automatically), working calendars (weekends off by default,
add holidays or working weekends), the Jira connection (PAT update at expiry —
write-only), GitHub token rotation, health and audit.

## Downloads / exports

**⬇ Export** downloads exactly what the current tab shows — grid, kanban,
commit board, or pinned board — in CSV/TSV/JSON/MD/HTML. Nothing is lost:
descriptions, full comment text, dates, *date missed*, tested state, labels,
tri-state commit, predecessors, links, and every custom column (inherited
values marked). The server also drops the file into `~/Downloads` and shows
the absolute path, so the download works even where the browser's own
download pipeline is blocked.

**Push to Jira** produces plain Jira DC REST v2 JSON payloads (one object per
operation) for easy integration — downloadable the same way.

## Keyboard

`⌘K` — command palette (jump to a sheet or tab).
