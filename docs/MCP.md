# Chia — MCP (Model Context Protocol)

Chia speaks MCP, so Claude Code, Claude Desktop, and any other MCP host can
drive the planner directly — read sheets, create tasks, move stages, commit,
schedule, comment, export — through typed tools instead of raw HTTP.

Two transports, one identical tool registry (`src/mcp/tools.ts`):

| Transport | Where | Best for |
|---|---|---|
| **HTTP** | `POST /mcp` on the running app | anything that can reach the app's port — zero extra processes |
| **stdio** | `npm run mcp` (spawns `src/mcp/server.ts`) | hosts that prefer launching a local process; set `CHIA_URL` to point it at the app |

Both are zero-dependency, like the rest of the project.

## Connect

**Claude Code — HTTP (recommended):**

```bash
claude mcp add --transport http chia http://127.0.0.1:9100/mcp
```

**Claude Code — stdio:**

```bash
claude mcp add chia --env CHIA_URL=http://127.0.0.1:9100 \
  -- npm --prefix /path/to/jira-sheets run mcp
```

**Claude Desktop** (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "chia": {
      "command": "npm",
      "args": ["--prefix", "/path/to/jira-sheets", "run", "mcp"],
      "env": { "CHIA_URL": "http://127.0.0.1:9100" }
    }
  }
}
```

Then ask things like *"what's overdue on the Unified Auth epic?"*, *"commit
every task labeled JAN-2027"*, or *"mark PROJ-460 done with this PR link and
spawn the follow-ups"*.

## Protocol details

- JSON-RPC 2.0; protocol version `2024-11-05`; capability: `tools`.
- **HTTP**: stateless streamable-HTTP flavor. POST one message (or a batch)
  to `/mcp`, get `application/json` back; notifications answer `202` with no
  body. No sessions, no server-initiated streams (`GET /mcp` → 405).
- **stdio**: newline-delimited JSON-RPC on stdin/stdout.
- Tool results return the API's JSON pretty-printed as `text` content;
  API failures come back as `isError: true` tool results carrying the server's
  human-readable message (e.g. the nesting rule or the named dependency
  cycle) — never as protocol errors, so the model can read and react.

## Addressing by Jira key

Every tool that targets a row or sheet accepts a **Jira key instead of an
internal id** — resolved case-insensitively through `GET /api/resolve`:

- rows: `key` (issue key, e.g. `PROJ-460`) anywhere a `rowId` is accepted;
  `parentKey` on `create_row`; `succKey`/`predKey` on `add_dependency`
- sheets: `key` takes an epic issue key (`PROJ-450`), a sheet short code
  (`UA`) or the sheet name (`Unified Auth`) anywhere a `sheetId` is accepted
- `resolve_key` shows what any key points at (kind, ids, level, summary)

So `set_stage {key: "PROJ-460", stage: "done"}` works without ever listing
rows first. An unknown key returns a readable `isError` result ("Nothing
matches…"), never a protocol error.

## Tool registry (42 tools)

### Discover
| Tool | Does |
|---|---|
| `resolve_key` | What does `PROJ-460` / `UA` / a sheet name point at? → kind, ids, level, summary |
| `list_sheets` | Sheets (epics), stage pipeline, people, label catalog, KPIs, custom fields, nesting rules — the starting point |
| `get_rows` | Fully hydrated row tree of one sheet (stages, tri-state commit, dates, predecessors with the driving one flagged, labels, comment status, overdue flags, inheritance) |
| `get_close_gate` | May this row be marked Done? Each gate rule's pass/fail |
| `get_predecessor_candidates` | Legal predecessors, grouped; ancestors/descendants pre-excluded |

### Sheets
`create_sheet` (born with its EPIC row + inherited component) · `rename_sheet` · `delete_sheet`

### Rows
| Tool | Does |
|---|---|
| `create_row` | Nesting law enforced: EPIC→FEAT, FEAT→TASK/SUBTASK, TASK→SUBTASK; FEATs take no duration |
| `delete_row` | Soft delete |
| `update_text` | Summary / description |
| `update_cell` | Any column (priority, owner, component, KPI, custom); `null` resumes inheritance |
| `set_stage` | Six-stage pipeline; `done` is close-gated and returns the Testing/Automation spawn offer |
| `set_commit` | Tri-state: committed / deferred / blank — only committed reaches the kanban |
| `set_blocked` · `pin_row` | Red state; pinned board membership |
| `set_labels` | Catalog-only; rejects reported, not applied |
| `add_link` | Close-gate evidence (gerrit/commit/pr/design) |
| `spawn_followups` | Create Testing/Automation tickets — idempotent via the spawn ledger |
| `skip_followups` | Record a deliberate "no follow-ups" so the offer stops |

### Comments / standup
`add_comment` (always authored as the Jira token user) · `get_comments` ·
`clear_comment_status` (the non-destructive standup tick; one sheet or all)

### Scheduling
| Tool | Does |
|---|---|
| `set_schedule` | Start/end/duration; inclusive working-day math, end derives duration |
| `add_dependency` | Smartsheet semantics: implicit FS on predecessor **end**; latest of several drives; cycles refused with the loop named |
| `remove_dependency` | By the id each `predecessors[]` entry carries |
| `recompute_schedule` | Full forward pass |

### Boards / Gantt / story
`get_board` (kanban or `pinned: true`; `sheetIds`/`featIds` with `"-1"` =
explicitly none; `commit: "committed,deferred,blank"` overrides the
committed-only default; response carries the dashboard `summary`) ·
`get_commit_board` (same filters) · `get_gantt` (`scope: sheet` full tree /
`scope: global` FEAT rollup; `featIds`, `committedOnly`) · `get_story` ·
`add_story_line` (max 4) · `edit_story_line`

### Export / Jira / Git
`export_data` (json/csv/tsv/md/html; `view=board|pinned|commit` per-tab with
the same `commit` filter; `save: true` also writes to `~/Downloads` on the
host) ·
`get_jira_payloads` (the local diff compiled into grouped, ordered Jira DC
REST v2 calls — one Chia change may be several calls — with a skipped-fields
report) · `get_jira_mapping` (the per-type Chia→Jira field contract) ·
`get_required_fields` (mandatory-at-creation fields per level; `create_row`
and `create_sheet` take a `fields` object and are refused without them) ·
`get_git_status` (fingerprint/expiry only — never the token) · `get_git_commits` ·
`push_to_jira` (live replay; refused in demo) · `pull_from_jira` ·
`git_sync` (poll one watched repo for commits and merged PRs)

## What is deliberately NOT exposed

Admin mutations — KPI/label/people/field/calendar management, Jira PAT and
GitHub token rotation. Those sit behind the admin session (the app's one
enforced auth boundary), and the MCP surface is unauthenticated like the rest
of the app. No tool returns credential material in any form.

## Try it raw

```bash
curl -s -X POST http://127.0.0.1:9100/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 600
```

```bash
curl -s -X POST http://127.0.0.1:9100/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_sheets","arguments":{}}}'
```

## Tests

`tests/mcp.test.mjs` boots a throwaway app and exercises **both** transports:
handshake, tool listing with schemas, live round-trips (list → read → create),
API errors surfacing as `isError` results with the real message, JSON-RPC
error codes, 405 on GET, and registry parity between stdio and HTTP.
