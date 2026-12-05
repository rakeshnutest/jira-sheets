# Chia

*formerly JiraSheets — the service name, cookies and data directory keep the old id so existing installs upgrade in place*

A spreadsheet, Kanban board and Gantt chart over **Jira Data Center**.
`Workbook → Sheet (EPIC) → FEAT → TASK → SUBTASK`, with Smartsheet-style
scheduling, commit gating, auto-spawned QA follow-ups, and full export.

Full design: **[docs/SPEC.md](docs/SPEC.md)** (18 sections — §17 as-built,
**§18 is a rebuild blueprint**: file map, schema v10, hydrate contract,
13-invariant catalog, SPA architecture — enough to reimplement from docs
alone, with the test suites as acceptance criteria). API reference: **[docs/API.md](docs/API.md)**. UI guide:
**[docs/UI.md](docs/UI.md)**. MCP integration:
**[docs/MCP.md](docs/MCP.md)**. Section numbers
below refer to it.

---

## Install

```bash
./install.sh --port 8080
```

That is the whole install. The port is a parameter; everything else is a flag
with an interactive fallback. Re-running upgrades in place and leaves your
data and secrets alone.

```bash
./install.sh --help          # all options
./install.sh --dry-run       # print the plan, change nothing
./install.sh --upgrade       # backup, migrate, restart
```

Unattended:

```bash
./install.sh --port 8080 \
  --jira-url https://jira.corp.example.com \
  --jira-pat "$PAT" \
  --admin-password "$ADMIN_PW" \
  --project PROJ \
  --non-interactive
```

**Requirements:** Node >= 22.5 (for the built-in SQLite — JiraSheets has **zero
native dependencies**, so the install cannot fail on a host without build
tools) and a Jira DC >= 8.14 Personal Access Token.

### Running on another machine

Everything needed ships in the repo (lockfile included); nothing is generated
locally that a fresh clone lacks. Three equivalent paths:

```bash
# 1. the installer — auto-detects systemd (Linux) or launchd (macOS)
git clone https://github.com/rkuma238/jira-sheets && cd jira-sheets
./install.sh --port 8080

# 2. bare — any OS with Node >= 22.5
npm ci && PORT=8080 npm start

# 3. Docker — config via env, state in the volume
docker build -t chia . && docker run -d -p 8080:8080 -v chia-data:/app/data chia
```

A fresh `git clone` → `npm ci` → `npm test` passes the whole 107-test suite
(verified) — the repo is self-sufficient. To MOVE an existing install, copy
`data/` (the SQLite DB **and `data/.kek`** — without the KEK the stored
tokens are unrecoverable) and re-run the installer.

---

## Current state

| | |
|---|---|
| ✅ **M0** | one-script install, service PAT with envelope encryption + rotation, admin passphrase gate, SQLite + migrations, Jira DC adapter, schema discovery, `jira:doctor`, first-run wizard |
| ✅ **Scheduling engine** | §7.8 — working calendar, FS/SS/FF/SF + lag, topological recompute, cycle refusal, parent rollup, slack and critical path, cross-sheet blast-radius preview |
| ✅ **UI workflow** | Kanban landing page with a collapsible dashboard strip, sheet grid, commit board, pinned board, Gantt, admin dashboard — epic/FEAT/commit filters saved per browser |
| ✅ **Jira write-path design** | per-type field mapping (`config/jira.mapping.ts`) + push compiler: one Chia change → grouped, ordered Jira DC REST v2 calls with a skipped-fields report; mandatory-at-creation fields per type (admin-overridable) |
| ✅ **MCP** | `POST /mcp` (streamable-HTTP) + stdio twin, 42 tools, Jira-key addressing — see `docs/MCP.md` |
| ✅ **Tests** | 118 across seven suites (`npm test`) + headless-Chrome UI smoke (`npm run test:ui`) |
| ✅ **Capacity** | measured ~1,100 req/s/process on the hot endpoints (`npm run load`) → ~21× headroom for 5000 users at 10% concurrency — SPEC §18.10 |
| ✅ **Jira + Git live** | apply engine replays payload groups when a verified connection exists (demo still refuses pushes). Pull is conflict-aware. The git scheduler polls commits and PRs; a merged PR is a close-gate link |

Open `http://localhost:8080/`. The wizard walks through the Jira connection and
the admin password — or press **Skip setup & explore the UI**.

### Demo mode

**Skip** seeds a demo workbook into the local database: three epics, 20 rows
across FEAT / TASK / SUBTASK, real dependencies (including one **across
epics**), computed dates from the live scheduling engine, spawned Testing and
Automation tickets, holidays, KPIs and a label catalog.

Everything you see is driven by the real schema and the real scheduler, not mock
JSON — so the dates, slack and critical path are genuinely computed. Demo mode
**refuses every push**, so demo state can never be mistaken for something that
reached a tracker. Reset or connect a real Jira from the banner at any time.

What's walkable:

| View | |
|---|---|
| **Sheet** (`§8.2`) | four-level tree, vertical epic rail, serial / predecessor / duration / computed-end columns, stage and tri-state commit dropdowns, per-row ⋮ menu, close-gate lock |
| **Commit board** (`§8.3`) | three columns — Undecided / Deferred / Committed — drag between them, label filter from the admin catalog, capacity strip |
| **Kanban** (`§8.4`) | six stages, committed-only by default with a flagged override, drag to transition |
| **Gantt** (`§8.5`) | per-FEAT bar colours, dependency arrows with type and lag, critical path, slack, holidays shaded, per-epic and **global FEAT-activity** scope with cross-epic edges |
| **Admin** (`§8.8`) | Jira connection, KPI and label CRUD with the safe-delete dialogs, stage colours, people, calendar, health |

Things worth trying: move a row to **Done** without links (the close gate blocks
it, then offers an override, then prompts **separately** for the Testing and
Automation tickets); click a **Commit** cell three times to cycle blank → ✓ → ○;
edit a **Duration** and press *Preview blast radius* to see which other epics
would move; switch the Gantt to **Global (FEATs)** to see the cross-epic
dependency.

---

## Commands

```bash
npm start                      # run (reads .env)
npm run dev                    # run with --watch
npm run migrate                # apply pending migrations
npm run jira:doctor            # validate instance config against live Jira
npm run jira:doctor -- --write # auto-fill everything detectable
npm run backup                 # VACUUM INTO data/backups/
npm run typecheck              # tsc --noEmit
npm test                       # unit + API suite (boots a throwaway server)
npm run test:ui                # renders the SPA in headless Chrome, asserts the shell
npm run test:all               # both
npm run mcp                    # MCP stdio server (or just POST /mcp on the app)
npm run load                   # capacity benchmark (throwaway instance, SPEC §18.10)
./uninstall.sh                 # stop + remove .env, KEEPS data/
./uninstall.sh --purge         # also delete data/ (asks for confirmation)
```

---

## Wiring it to your Jira

Every instance-specific id is a named placeholder in **one file**,
`config/jira.instance.ts` (§14).

```bash
grep -rn '__TODO_' config/     # the complete checklist
npm run jira:doctor -- --write # resolves most of them automatically
```

`doctor` matches Greenhopper fields on `schema.custom` rather than a hardcoded
`customfield_*` id, because those differ per instance — so Epic Link, Epic
Name, Sprint and Flagged are detected for you. It prints candidates for what it
cannot guess (issue types, link type names) and warns which default columns
will fall back to local-only.

To push and pull for real: set the service PAT and base URL (installer flags
or the admin dashboard), set the project key, then `npm run jira:doctor -- --write`
until `grep -rn '__TODO_' config/` is empty for the fields you map. Demo mode
keeps refusing pushes until that connection is verified. GitHub: put a token
in the Git tab and watch `owner/name`; the scheduler polls commits and pull
requests, and a merged PR shows as **merged** and satisfies the close gate.

Values set in the admin dashboard are stored in SQLite and **override** this
file. The file is the reproducible bootstrap; the database is the source of
truth once set.

---

## Security notes

Three things worth knowing before you expose this (§6.1, §12.1):

1. **v1 has no app login.** Anyone who can reach the URL can act on your Jira
   through your PAT. Deploy on the internal network and put it behind your
   reverse proxy's existing auth. `install.sh` prints a ready-to-paste nginx and
   Caddy block — with SSE buffering disabled, the one setting that silently
   breaks live updates. The **admin dashboard** is the one enforced boundary, and
   it is passphrase-gated because it holds the token.
2. **One token means one author.** Every Jira change is attributed to the PAT's
   owner, not to the person who made it. Comments are prefixed with the real
   author, and the app's own `audit_log` records the true actor — but Jira's
   history will show your name. Per-user PATs are a contained change if that
   matters (§15 Q3).
3. **Back up `data/.kek`.** It wraps the key that encrypts the stored PAT. Losing
   it means re-entering the token. Keep it off the database volume.

The PAT is never returned by any route at any role, never written to a log (the
redactor matches registered secret values exactly, so paths and issue keys stay
readable), and exists in plaintext only in process memory for the duration of
one outbound Jira request.

---

## Layout

```
install.sh  uninstall.sh          one-script install (§15)
config/jira.instance.ts           every instance-specific id (§14)
docs/SPEC.md                      the design (+ §17 as-built)
docs/API.md                       API reference (every endpoint)
docs/UI.md                        per-tab UI guide
docs/MCP.md                       MCP integration (HTTP + stdio)
src/mcp/                          MCP tool registry + stdio server
tests/                            unit + API suites, UI smoke
src/server/
  index.ts                        boot, CSP, graceful shutdown
  env.ts                          flag → env → .env → default
  log.ts                          logging + secret redactor
  crypto/envelope.ts              AES-256-GCM envelope, scrypt passwords
  db/index.ts                     node:sqlite adapter + tx boundary
  db/migrations/001_init.sql       schema (§4.1)
  jira/client.ts                  Jira DC REST v2 adapter
  jira/credential.ts              the service PAT
  jira/discover.ts                special-field auto-detect (§6.3)
  routes/{health,setup,admin,static}.ts
src/cli/{doctor,backup}.ts
src/web/                          first-run wizard
```
