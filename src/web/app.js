/** First-run wizard — SPEC §6.1, §8.8. No framework: M1 brings the grid in React. */

const $ = (sel, root = document) => root.querySelector(sel)
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  let json = null
  try { json = await res.json() } catch { /* empty body */ }
  if (!res.ok) throw new Error(json?.error?.message ?? `${res.status} ${res.statusText}`)
  return json
}

function msg(kind, html) {
  return `<div class="msg ${kind}">${html}</div>`
}

let state = null

async function refresh() {
  state = await api('/api/setup/state')
  try { state.demo = (await api('/api/demo/state')).demo } catch { state.demo = false }
  render()
  try {
    const h = await api('/healthz')
    $('#healthline').innerHTML =
      `schema v${h.schemaVersion} · ${h.jira.configured ? `Jira ${esc(h.jira.jiraVersion ?? '?')}` : 'Jira not connected'}` +
      ` · ${h.unresolvedPlaceholders} unresolved Jira ids`
  } catch { /* health is best-effort in the footer */ }
}

function render() {
  const app = $('#app')
  if (state.complete || state.demo) return renderDone(app)
  app.innerHTML = `
    ${cardJira()}
    ${cardAdmin()}
    ${cardSkip()}
  `
  wire()
}

function cardSkip() {
  return `
  <div class="card">
    <h2><span class="step">→</span> Or skip, and look around first</h2>
    <p class="hint">
      Loads a demo workbook into the local database — three epics, 20 rows with real
      dependencies, computed dates and a cross-epic link — so you can walk the sheet,
      commit board, Kanban, Gantt and admin dashboard without a Jira connection.
      Nothing is pushed to Jira, and you can connect a real instance or reset at any time.
    </p>
    <button id="skip" class="primary">Skip setup &amp; explore the UI</button>
    <div id="skipMsg"></div>
  </div>`
}

function cardJira() {
  const done = state.jiraConfigured
  return `
  <div class="card">
    <h2><span class="step ${done ? 'done' : ''}">${done ? '✓' : '1'}</span> Jira connection</h2>
    <p class="hint">
      One Personal Access Token does every Jira call. It is verified before it is saved,
      encrypted at rest, and never readable back — not by any route, at any role.
    </p>
    ${done ? msg('ok', `Connected to <code>${esc(state.baseUrl)}</code> as
        <strong>${esc(state.jiraDisplayName ?? state.jiraName)}</strong> · Jira ${esc(state.jiraVersion ?? '?')}.
        Rotate it later in the admin dashboard.`) : `
      ${state.bootstrapTokenPresent ? msg('warn', 'A bootstrap token was supplied by env or flag — press Verify &amp; save to consume it.') : ''}
      <label for="baseUrl">Base URL</label>
      <input id="baseUrl" type="url" placeholder="https://jira.corp.example.com"
             value="${esc(state.bootstrapUrl ?? '')}" autocomplete="off">
      <label for="token">Personal Access Token</label>
      <input id="token" type="password" placeholder="${state.bootstrapTokenPresent ? 'using the supplied bootstrap token' : 'paste your Jira DC PAT'}" autocomplete="off">
      <label for="projectKey">Project key <span style="font-weight:400;color:var(--fg-mute)">(optional, seeds discovery)</span></label>
      <input id="projectKey" placeholder="PROJ" autocomplete="off" style="max-width:180px">
      <div class="row">
        <button id="verify">Verify only</button>
        <button id="saveJira" class="primary">Verify &amp; save</button>
      </div>
      <div id="jiraMsg"></div>
    `}
  </div>`
}

function cardAdmin() {
  const done = state.adminConfigured
  return `
  <div class="card">
    <h2><span class="step ${done ? 'done' : ''}">${done ? '✓' : '2'}</span> Admin password</h2>
    <p class="hint">
      Gates the admin dashboard, which holds the Jira token and the KPI, label and
      holiday catalogs. This is the only enforced boundary in v1 — restrict network
      access too.
    </p>
    ${done ? msg('ok', 'Admin password is set. Change it from the admin dashboard.') : `
      <label for="pw">Password <span style="font-weight:400;color:var(--fg-mute)">(10+ characters)</span></label>
      <input id="pw" type="password" autocomplete="new-password">
      <label for="pw2">Confirm</label>
      <input id="pw2" type="password" autocomplete="new-password">
      <button id="saveAdmin" class="primary">Set password</button>
      <div id="adminMsg"></div>
    `}
  </div>`
}

function renderDone(app) {
  app.innerHTML = `
  <div class="card">
    <h2><span class="step done">✓</span> ${state.demo && !state.jiraConfigured ? 'Demo mode' : 'Setup complete'}</h2>
    <p class="hint">
      ${state.jiraConfigured
        ? `Connected to <code>${esc(state.baseUrl)}</code> as <strong>${esc(state.jiraDisplayName ?? state.jiraName)}</strong> · Jira ${esc(state.jiraVersion ?? '?')}.`
        : 'Running on seeded demo data in the local database. Nothing is pushed to Jira.'}
    </p>
    <div class="row">
      <button id="open" class="primary">Open the workspace →</button>
      <button id="discover">Run Jira schema discovery</button>
      <button id="reset">Re-check setup</button>
    </div>
    <div id="discMsg"></div>
    <div id="discTable"></div>
  </div>
  <div class="card">
    <h2>Next</h2>
    <p class="hint">
      Milestone M0 is in place: install, connection, encryption, migrations, discovery.
      The grid, boards and Gantt arrive in M1 onward — see <code>docs/SPEC.md</code>.
    </p>
  </div>`
  $('#open')?.addEventListener('click', () => { location.href = '/app' })
  $('#discover')?.addEventListener('click', runDiscover)
  $('#reset')?.addEventListener('click', () => void refresh())
}

function wire() {
  $('#skip')?.addEventListener('click', () => void doSkip())
  $('#verify')?.addEventListener('click', () => void doJira(false))
  $('#saveJira')?.addEventListener('click', () => void doJira(true))
  $('#saveAdmin')?.addEventListener('click', () => void doAdmin())
}

async function doSkip() {
  const box = $('#skipMsg')
  const btn = $('#skip')
  btn.disabled = true
  box.innerHTML = msg('warn', 'Seeding the demo workbook and running the scheduler…')
  try {
    const r = await api('/api/setup/skip', { method: 'POST' })
    box.innerHTML = msg('ok', `Seeded. Scheduled ${r.scheduled ?? 0} rows, ${r.criticalPath ?? 0} on the critical path. Opening…`)
    setTimeout(() => { location.href = '/app' }, 700)
  } catch (e) {
    btn.disabled = false
    box.innerHTML = msg('err', esc(e.message))
  }
}

async function doJira(save) {
  const box = $('#jiraMsg')
  const body = {
    baseUrl: $('#baseUrl').value.trim(),
    token: $('#token').value,
    projectKey: $('#projectKey').value.trim() || undefined,
  }
  box.innerHTML = msg('warn', save ? 'Verifying, then saving…' : 'Verifying…')
  try {
    const r = await api(save ? '/api/setup/jira' : '/api/setup/verify', { method: 'POST', body })
    box.innerHTML = msg('ok',
      `${save ? 'Saved' : 'Verified'} — <strong>${esc(r.jiraDisplayName)}</strong> (<code>${esc(r.jiraName)}</code>) · Jira ${esc(r.jiraVersion)}`)
    if (save) setTimeout(() => void refresh(), 600)
  } catch (e) {
    box.innerHTML = msg('err', esc(e.message))
  }
}

async function doAdmin() {
  const box = $('#adminMsg')
  const pw = $('#pw').value
  if (pw !== $('#pw2').value) { box.innerHTML = msg('err', 'Passwords do not match.'); return }
  if (pw.length < 10) { box.innerHTML = msg('err', 'Use at least 10 characters.'); return }
  box.innerHTML = msg('warn', 'Saving…')
  try {
    await api('/api/setup/admin', { method: 'POST', body: { password: pw } })
    box.innerHTML = msg('ok', 'Admin password set.')
    setTimeout(() => void refresh(), 600)
  } catch (e) {
    box.innerHTML = msg('err', esc(e.message))
  }
}

function resolvedRow(label, value, note) {
  const ok = !!value
  return `<tr>
    <td>${esc(label)}</td>
    <td class="mono">${ok ? esc(value) : '<span style="color:var(--fg-mute)">—</span>'}</td>
    <td><span class="pill ${ok ? 'ok' : 'todo'}">${ok ? 'resolved' : 'unset'}</span></td>
    <td style="color:var(--fg-mute)">${esc(note ?? '')}</td>
  </tr>`
}

async function runDiscover() {
  const box = $('#discMsg')
  const tbl = $('#discTable')
  box.innerHTML = msg('warn', 'Querying /field, /issuetype, /issueLinkType…')
  tbl.innerHTML = ''
  try {
    const d = await api('/api/setup/discover', { method: 'POST', body: {} })
    const sf = d.specialFields, cf = d.customFieldGuesses, it = d.issueTypeGuesses, lt = d.linkTypeGuesses
    const rows = [
      resolvedRow('Epic Link', sf.epicLink, 'gh-epic-link'),
      resolvedRow('Epic Name', sf.epicName, 'gh-epic-label — required when creating epics'),
      resolvedRow('Sprint', sf.sprint, 'gh-sprint'),
      resolvedRow('Flagged', sf.flagged, 'Blocked flag'),
      resolvedRow('Story Points', sf.storyPoints, ''),
      resolvedRow('Issue type: Epic', it.epic?.id, it.epic?.name ?? ''),
      resolvedRow('Issue type: FEAT', it.feat?.id, it.feat?.name ?? 'Feature or Story'),
      resolvedRow('Issue type: TASK', it.task?.id, it.task?.name ?? ''),
      resolvedRow('Issue type: SUBTASK', it.subtask?.id, it.subtask?.name ?? 'needs subtask:true'),
      resolvedRow('Co-owner field', cf.coOwner?.id, cf.coOwner?.name ?? 'local-only if unset'),
      resolvedRow('Reviewer field', cf.reviewer?.id, cf.reviewer?.name ?? 'local-only if unset'),
      resolvedRow('Start date field', cf.startDate?.id, cf.startDate?.name ?? 'local-only if unset'),
      resolvedRow('End date field', cf.endDate?.id, cf.endDate?.name ?? 'falls back to duedate'),
      resolvedRow('KPI field', cf.kpi?.id, cf.kpi?.name ?? 'local-only if unset'),
      resolvedRow('Link type: blocks', lt.blocks, 'Gantt dependencies'),
      resolvedRow('Link type: tested by', lt.testedBy, 'auto-spawn link'),
    ]
    const unset = rows.filter((r) => r.includes('todo')).length
    box.innerHTML = msg(unset ? 'warn' : 'ok',
      `${d.fieldCount} Jira fields scanned · ${rows.length - unset} resolved · <strong>${unset} still unset</strong>` +
      (d.projectKey ? ` · project <code>${esc(d.projectKey)}</code>, ${d.statuses.length} statuses, ${d.boards.length} boards` : ' · no project key given, so statuses and boards were skipped'))
    tbl.innerHTML = `<table><thead><tr><th>Target</th><th>Value</th><th>State</th><th>Note</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
  } catch (e) {
    box.innerHTML = msg('err', esc(e.message))
  }
}

refresh().catch((e) => { $('#app').innerHTML = msg('err', esc(e.message)) })
