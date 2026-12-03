/* JiraSheets workspace — SPEC §8. Every control here performs a real mutation. */

const $ = (s, r = document) => r.querySelector(s)
const el = (t, cls, txt) => { const n = document.createElement(t); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  })
  let j = null
  try { j = await res.json() } catch {}
  if (!res.ok) { const e = new Error(j?.error?.message ?? `${res.status} ${res.statusText}`); e.payload = j?.error; e.status = res.status; throw e }
  return j
}

const STAGES = ['to_start', 'in_progress', 'done', 'testing_pending', 'testing_done', 'automation_done']
const STAGE_LABEL = { to_start: 'To start', in_progress: 'In progress', done: 'Done', testing_pending: 'Testing pending', testing_done: 'Testing done', automation_done: 'Automation done' }
const STAGE_ICON = { to_start: '○', in_progress: '◐', done: '✔', testing_pending: '⧗', testing_done: '⧗✔', automation_done: '⚙✔' }
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low', 'Lowest']
const PRI_ICON = { Highest: '⇑', High: '↑', Medium: '≡', Low: '↓', Lowest: '⇓' }
const LINK_TYPES = [['gerrit', 'Gerrit change'], ['design', 'Design doc'], ['pr', 'Pull request'], ['test', 'Test report'], ['other', 'Other']]
const DEP_TYPES = [['FS', 'Finish → Start'], ['SS', 'Start → Start'], ['FF', 'Finish → Finish'], ['SF', 'Start → Finish']]

const S = {
  boot: null, view: 'sheet', sheetId: null, rows: [], collapsed: new Set(),
  ganttScope: 'sheet', ganttColor: 'feat', ganttZoom: 'week',
  showDeps: true, showCrit: true, showSlack: false,
  filters: { labels: new Set(), owners: new Set(), kpis: new Set() },
  boardShowAll: false, boardScope: 'workbook', admPanel: 'jira', admin: false, sheetFilter: '',
}

/* ---------- chips ---------- */
function stageChip(stage, blocked, gateLocked) {
  const s = stage ?? 'to_start'
  const n = el('span', 'stage')
  if (blocked) {
    // Blocked reads as Blocked, in red, with the underlying stage kept as
    // secondary text so "blocked while in progress" is still visible.
    n.style.background = 'var(--blocked-bg)'
    n.style.color = 'var(--blocked-fg)'
    n.style.borderColor = 'var(--blocked-br)'
    n.append(el('span', null, '⛔'), el('span', null, 'Blocked'))
    const sub = el('span', null, `· ${STAGE_LABEL[s] ?? s}`)
    sub.style.opacity = '0.75'
    n.append(sub)
  } else {
    n.style.background = `var(--s-${s}-bg)`; n.style.color = `var(--s-${s}-fg)`
    n.style.borderColor = `var(--s-${s}-br, var(--border))`
    n.append(el('span', null, STAGE_ICON[s] ?? '○'), el('span', null, STAGE_LABEL[s] ?? s))
  }
  if (gateLocked) { const l = el('span', 'lock', '🔒'); l.title = 'Close gate: needs a Gerrit or design link'; n.append(l) }
  return n
}
function commitChip(v) {
  const b = el('button', 'cmt ' + (v === 1 ? 'yes' : v === 0 ? 'no' : 'blank'), v === 1 ? '✓' : v === 0 ? '○' : '')
  b.title = v === 1 ? 'Committed — click to defer' : v === 0 ? 'Deferred — click to clear to blank' : 'Blank — click to commit'
  return b
}
const labChip = (name) => el('span', 'chip lab', name)
const featColorVar = (r) => r.barColor ? `var(--${r.barColor})` : 'var(--border)'
const epicColorVar = (r) => r.epicColor ? `var(--${r.epicColor})` : 'var(--accent)'

const COLOR_MODES = [
  ['feat', 'per FEAT'],
  ['epic', 'per EPIC'],
  ['stage', 'per stage'],
  ['owner', 'per owner'],
]
/** One place that decides a bar's colour, so grid dots and Gantt bars agree. */
function barColorFor(b) {
  if (S.ganttColor === 'epic') return epicColorVar(b)
  if (S.ganttColor === 'stage') return `var(--s-${b.stage ?? 'to_start'}-br, var(--border))`
  if (S.ganttColor === 'owner') {
    const name = b.values?.owner?.name
    const i = name ? (S.boot.people.findIndex((p) => p.username === name) + 1) : 0
    return i > 0 ? `var(--feat-${((i - 1) % 8) + 1})` : 'var(--border)'
  }
  return featColorVar(b)
}
const rowName = (r) => `${r.issueKey ?? '#' + (r.serial ?? r.id)} ${r.summary}`

/* ---------- overlays ---------- */
function popover(anchor, build) {
  closePop()
  const scrim = el('div'); scrim.id = 'scrim'; scrim.onclick = closePop
  const p = el('div', 'pop'); p.id = 'pop'
  build(p, closePop)
  document.body.append(scrim, p)
  const r = anchor.getBoundingClientRect()
  p.style.left = Math.max(6, Math.min(r.left, innerWidth - p.offsetWidth - 10)) + 'px'
  p.style.top = Math.max(6, Math.min(r.bottom + 4, innerHeight - p.offsetHeight - 10)) + 'px'
  document.addEventListener('keydown', escClose)
}
const closePop = () => { $('#pop')?.remove(); if (!$('#modal')) $('#scrim')?.remove(); document.removeEventListener('keydown', escClose) }
function escClose(e) { if (e.key === 'Escape') { closePop(); closeModal() } }
function modal(build) {
  closeModal()
  if (!$('#scrim')) { const s = el('div'); s.id = 'scrim'; s.style.zIndex = 55; document.body.append(s) }
  const m = el('div', 'modal'); m.id = 'modal'
  build(m, closeModal)
  document.body.append(m)
  document.addEventListener('keydown', escClose)
  m.querySelector('input,textarea,select,button')?.focus()
}
const closeModal = () => { $('#modal')?.remove(); if (!$('#pop')) $('#scrim')?.remove() }

function toast(msg, kind = 'ok', ms = 4200) {
  $('#toast')?.remove()
  const t = el('div', `note ${kind}`, msg); t.id = 'toast'
  Object.assign(t.style, { position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)', zIndex: 70, maxWidth: '640px' })
  document.body.append(t)
  setTimeout(() => t.remove(), ms)
}
/** A toast that can be taken back — for any action that removes something from view. */
function toastUndo(msg, undoFn, ms = 9000) {
  $('#toast')?.remove()
  const t = el('div', 'note warn'); t.id = 'toast'
  Object.assign(t.style, {
    position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)',
    zIndex: 70, maxWidth: '680px', display: 'flex', gap: '12px', alignItems: 'center',
  })
  t.append(el('span', null, msg))
  const u = el('button', 'tb', 'Undo')
  u.style.cssText = 'padding:2px 10px;flex:none'
  u.onclick = async () => { t.remove(); await undoFn() }
  t.append(u)
  document.body.append(t)
  setTimeout(() => t.remove(), ms)
}

async function guard(fn, okMsg) {
  try { const r = await fn(); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r }
  catch (e) { toast(e.message, 'err', 7000); throw e }
}

/* ---------- boot ---------- */
async function boot() {
  S.boot = await api('/api/app/bootstrap')
  if (!S.boot.workbook) { $('#view').innerHTML = '<div class="empty">No workbook. <a href="/">Run setup</a>.</div>'; return }
  if (S.boot.demo) {
    const b = $('#demobar'); b.hidden = false
    b.innerHTML = `<b>Demo mode</b><span>Local SQLite. Edits are real; pushes are simulated, never sent to Jira.</span>
      <span class="spacer"></span><button id="dreset">Reset data</button><button id="dsetup">Connect Jira</button>`
    $('#dreset').onclick = () => modal((m, close) => {
      m.append(el('h3', null, 'Reset demo data?'))
      m.append(el('div', 'step', 'Deletes every workbook, sheet, row and dependency, then reseeds the original demo set.'))
      const a = el('div', 'acts')
      const c = el('button', 'tb', 'Cancel'); c.onclick = close
      const y = el('button', 'tb primary', 'Reset and reseed')
      y.onclick = async () => { close(); await api('/api/demo/reset', { method: 'POST' }); await api('/api/setup/skip', { method: 'POST' }); location.reload() }
      a.append(c, y); m.append(a)
    })
    $('#dsetup').onclick = () => { location.href = '/' }
  }
  $('#wbname').textContent = S.boot.workbook.name
  $('#wbkey').textContent = S.boot.workbook.projectKey
  S.sheetId = S.boot.sheets[0]?.id ?? null
  try { S.admin = (await api('/api/admin/session')).admin } catch {}
  renderRail()
  await go('sheet')
}

function renderRail() {
  const box = $('#sheets'); box.innerHTML = ''
  const all = S.boot.sheets
  const q = (S.sheetFilter ?? '').trim().toLowerCase()

  // Once there are enough epics to scroll past, give the rail a filter and a
  // count so navigating is not a hunt.
  const hdr = $('#railhdr')
  if (hdr) {
    hdr.innerHTML = ''
    if (all.length > 6) {
      const f = el('input')
      f.placeholder = `Filter ${all.length} epics…`
      f.value = S.sheetFilter ?? ''
      f.style.cssText = 'width:100%;font-size:12px;padding:4px 7px'
      f.oninput = () => {
        S.sheetFilter = f.value
        const pos = f.selectionStart
        renderRail()
        const nf = $('#railhdr input')
        if (nf) { nf.focus(); nf.setSelectionRange(pos, pos) }
      }
      hdr.append(f)
      hdr.hidden = false
    } else hdr.hidden = true
  }

  const shown = q
    ? all.filter((s) => `${s.name} ${s.epic_issue_key ?? ''} ${s.short_code ?? ''}`.toLowerCase().includes(q))
    : all
  if (q && !shown.length) {
    box.append(el('div', 'empty', `No epic matches "${S.sheetFilter}"`))
  }
  for (const s of shown) {
    const wrap = el('div')
    const scoped = S.view === 'sheet' || (S.view === 'gantt' && S.ganttScope === 'sheet') || (S.view === 'kanban' && S.boardScope === 'sheet')
    const b = el('button', 'sheetitem' + (s.id === S.sheetId && scoped ? ' active' : ''))
    const nm = el('div', 'nm')
    nm.append(el('span', 't', s.name))
    if (s.dirty) nm.append(el('span', 'badge', `⇧${s.dirty}`))
    const meta = el('div', 'meta')
    meta.append(el('span', 'key', s.epic_issue_key ?? '—'))
    meta.append(stageChip(s.stage, false, false))
    meta.append(el('span', null, `${s.done}/${s.total}`))
    const k = el('button', 'tb', '⊞')
    k.title = `Kanban for ${s.name}`; k.style.cssText = 'padding:0 5px;margin-left:auto'
    k.onclick = (e) => { e.stopPropagation(); S.sheetId = s.id; S.boardScope = 'sheet'; go('kanban') }
    const g = el('button', 'tb', '▭')
    g.title = `Gantt for ${s.name}`; g.style.cssText = 'padding:0 5px'
    g.onclick = (e) => { e.stopPropagation(); S.sheetId = s.id; S.ganttScope = 'sheet'; go('gantt') }
    meta.append(k, g)
    b.append(nm, meta)
    b.onclick = () => { S.sheetId = s.id; go('sheet') }
    b.oncontextmenu = (e) => { e.preventDefault(); sheetMenu(e.currentTarget, s) }
    wrap.append(b)
    box.append(wrap)
  }
  const foot = $('#navfoot'); foot.innerHTML = ''
  for (const [id, ic, label] of [['commit', '◫', 'Commit board'], ['kanban', '⊞', 'Kanban'], ['gantt', '▭', 'Gantt'], ['admin', '🛡', 'Admin dashboard']]) {
    const b = el('button', 'navbtn' + (S.view === id ? ' active' : ''))
    b.append(el('span', 'ic', ic), el('span', null, label))
    b.onclick = () => go(id)
    foot.append(b)
  }
}

function sheetMenu(anchor, s) {
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', s.name))
    const add = (label, fn) => { const b = el('button', null, label); b.onclick = () => { close(); fn() }; p.append(b) }
    add('Open sheet', () => { S.sheetId = s.id; go('sheet') })
    add('Gantt for this epic', () => { S.sheetId = s.id; S.ganttScope = 'sheet'; go('gantt') })
    add('Rename epic…', () => modal((m, c) => {
      m.append(el('h3', null, 'Rename epic'))
      m.append(el('div', 'step', 'Renames the sheet and its epic row together.'))
      const i = el('input'); i.value = s.name
      m.append(i)
      const a = el('div', 'acts'); const x = el('button', 'tb', 'Cancel'); x.onclick = c
      const y = el('button', 'tb primary', 'Rename')
      y.onclick = async () => { c(); await guard(() => api(`/api/sheets/${s.id}`, { method: 'PATCH', body: { name: i.value } }), 'Renamed'); await reload() }
      a.append(x, y); m.append(a)
    }))
    p.append(el('div', 'sep'))
    add('Delete epic…', () => modal((m, c) => {
      m.append(el('h3', null, `Delete "${s.name}"?`))
      m.append(el('div', 'note err', `This removes the sheet and all ${s.total} rows under it from the local database. Irreversible.`))
      const a = el('div', 'acts'); const x = el('button', 'tb', 'Cancel'); x.onclick = c
      const y = el('button', 'tb', 'Delete')
      y.onclick = async () => { c(); await guard(() => api(`/api/sheets/${s.id}`, { method: 'DELETE' }), 'Deleted'); S.sheetId = null; await reload() }
      a.append(x, y); m.append(a)
    }))
  })
}

async function go(view) {
  S.view = view
  renderRail()
  $('#epic').hidden = true; $('#subbar').hidden = true
  $('#subbar').style.background = ''; $('#subbar').style.color = ''
  $('#view').innerHTML = '<div class="empty">Loading…</div>'
  try {
    if (view === 'sheet') await viewSheet()
    else if (view === 'commit') await viewCommit()
    else if (view === 'kanban') await viewKanban()
    else if (view === 'gantt') await viewGantt()
    else if (view === 'admin') await viewAdmin()
  } catch (e) {
    // Surface the stack: a bare message in the view tells neither the user nor
    // us which call failed.
    console.error(`view "${view}" failed`, e)
    $('#view').innerHTML = `<div class="empty">${esc(e.message)}</div>`
  }
}
async function reload() {
  S.boot = await api('/api/app/bootstrap')
  if (!S.sheetId) S.sheetId = S.boot.sheets[0]?.id ?? null
  renderRail()
  await go(S.view)
}

function topbar(items) {
  const bar = $('#topbar'); bar.innerHTML = ''
  for (const it of items) {
    if (it === 'spacer') { bar.append(el('div', 'spacer')); continue }
    if (typeof it === 'string') { bar.append(el('span', 'title', it)); continue }
    if (it.el) { bar.append(it.el); continue }
    const b = el('button', 'tb' + (it.primary ? ' primary' : ''), it.label)
    if (it.pressed !== undefined) b.setAttribute('aria-pressed', String(it.pressed))
    if (it.title) b.title = it.title
    if (it.onClick) b.onclick = (e) => it.onClick(e, b)
    bar.append(b)
  }
}

/* ======================= SHEET ======================= */
async function viewSheet() {
  if (!S.sheetId) { $('#view').innerHTML = '<div class="empty">No epics yet — use + in the rail.</div>'; return }
  const sheet = S.boot.sheets.find((s) => s.id === S.sheetId)
  if (!sheet) { S.sheetId = S.boot.sheets[0]?.id ?? null; return viewSheet() }
  const { rows } = await api(`/api/sheets/${S.sheetId}/rows`)
  S.rows = rows
  const epicRow = rows.find((r) => r.level === 'epic')

  topbar([
    sheet.name, { el: el('span', 'ekey', sheet.epic_issue_key ?? 'not in Jira') }, 'spacer',
    { label: `⇧ Push${sheet.dirty ? ' ' + sheet.dirty : ''}`, primary: true, onClick: () => pushDialog({ sheetId: S.sheetId, label: sheet.name }) },
    { label: '💬', title: 'Comments across this epic', onClick: (e) => popover(e.currentTarget, (p, close) => {
        p.append(el('div', 'hd', 'Comments — this epic'))
        const total = S.rows.reduce((n, x) => n + (x.comments || 0), 0)
        const info = el('div'); info.style.cssText = 'padding:3px 9px;font-size:11.5px;color:var(--fg-mute)'
        info.textContent = `${total} comment${total === 1 ? '' : 's'} across ${S.rows.filter((x) => x.comments).length} rows`
        p.append(info)
        p.append(el('div', 'sep'))
        const clr = el('button', null, 'Clear all comments in this epic')
        clr.disabled = !total
        clr.onclick = () => {
          close()
          modal((m2, c2) => {
            m2.append(el('h3', null, `Clear ${total} comments?`))
            m2.append(el('div', 'note warn', 'Removes them from this app only — Jira keeps its own copies, and a refresh pulls them back.'))
            const a2 = el('div', 'acts')
            const x2 = el('button', 'tb', 'Cancel'); x2.onclick = c2
            const y2 = el('button', 'tb', 'Clear all')
            y2.onclick = async () => {
              c2()
              const res = await guard(() => api(`/api/sheets/${S.sheetId}/comments`, { method: 'DELETE' }), null)
              toast(`${res.removed} comment${res.removed === 1 ? '' : 's'} cleared locally.`, 'warn', 5500)
              await refresh()
            }
            a2.append(x2, y2); m2.append(a2)
          })
        }
        p.append(clr)
      }) },
    { label: '⊞ Kanban', onClick: () => { S.boardScope = 'sheet'; go('kanban') } },
    { label: '▭ Gantt', onClick: () => { S.ganttScope = 'sheet'; go('gantt') } },
    { label: '⬇ Export', onClick: (e) => exportMenu(e, { sheetId: S.sheetId }) },
  ])

  const ep = $('#epic'); ep.hidden = false; ep.innerHTML = ''
  const l1 = el('div', 'l1')
  l1.append(el('span', 'key', sheet.epic_issue_key ?? '—'))
  const h = el('h2', null, sheet.name)
  h.title = 'Double-click to rename'; h.style.cursor = 'text'
  h.ondblclick = () => sheetMenu(h, sheet)
  l1.append(h)
  if (epicRow) {
    const sc = stageChip(epicRow.stage, epicRow.blocked, false)
    sc.style.cursor = 'pointer'; sc.onclick = (e) => stageMenu(e.currentTarget, epicRow)
    l1.append(sc)
    const cc = commitChip(epicRow.committed); cc.onclick = () => cycleCommit(epicRow); l1.append(cc)
    const pv = epicRow.values?.priority?.value
    const pb = el('button', 'tb', pv ? `${PRI_ICON[pv]} ${pv}` : 'Priority ▾')
    pb.style.padding = '1px 7px'; pb.onclick = (e) => pickOne(e.currentTarget, 'Priority', PRIORITIES.map((x) => [x, `${PRI_ICON[x]} ${x}`]), pv, (v) => setCell(epicRow, 'priority', v ? { id: v, value: v } : null))
    l1.append(pb)
    const ob = el('button', 'tb', epicRow.values?.owner?.displayName ?? 'Owner ▾')
    ob.style.padding = '1px 7px'; ob.onclick = (e) => pickUser(e.currentTarget, epicRow, 'owner')
    l1.append(ob)
    const predB = el('button', 'tb', epicRow.predecessors.length ? `Pred: ${epicRow.predecessors.map((x) => x.token).join(', ')}` : '+ Predecessor')
    predB.style.padding = '1px 7px'; predB.title = 'An epic can depend on another epic'
    predB.onclick = (e) => predEditor(e.currentTarget, epicRow)
    l1.append(predB)
  }
  ep.append(l1)
  const l2 = el('div', 'l2')
  l2.append(el('span', null, `${rows.filter((r) => r.level === 'feat').length} FEAT · ${rows.filter((r) => r.level === 'task').length} TASK · ${rows.filter((r) => r.level === 'subtask').length} SUBTASK`))
  l2.append(el('span', null, `${sheet.committed} committed`))
  if (epicRow?.start) l2.append(el('span', null, `${epicRow.start} → ${epicRow.end}`))
  const crit = rows.filter((r) => r.critical).length
  if (crit) l2.append(el('span', 'critmark', `${crit} on critical path`))
  ep.append(l2)

  const t = el('table', 'grid')
  const BUILTIN = ['summary', 'description', 'priority', 'kpi_alignment', 'owner', 'links', 'labels']
  // Any column added in the admin dashboard shows up here automatically.
  const custom = (S.boot.fields ?? []).filter((f) => !BUILTIN.includes(f.key) && !f.hidden)
  const cols = ['#', 'Summary', 'Key', 'Stage', 'Cmt', 'Predecessors', 'Dur', 'Start', 'End', 'Slack',
    'Priority', 'KPI', 'Owner', '🔗', 'Labels', ...custom.map((f) => f.label), '⇧', '']
  const thead = el('thead'); const htr = el('tr')
  cols.forEach((c, i) => htr.append(el('th', i === 0 ? 'num' : null, c)))
  thead.append(htr); t.append(thead)
  const tb = el('tbody')
  const visible = (r) => { let p = r.parentId; while (p) { if (S.collapsed.has(p)) return false; p = rows.find((x) => x.id === p)?.parentId } return true }
  for (const r of rows) if (visible(r)) tb.append(rowTr(r, rows, custom))
  t.append(tb)

  const wrap = el('div'); wrap.append(t)
  const addBar = el('div', 'inline'); addBar.style.padding = '6px 10px'
  if (epicRow) {
    const b = el('button', 'addrow', '+ Add FEAT')
    b.onclick = () => addRow('feat', epicRow.id)
    addBar.append(b)
  }
  wrap.append(addBar)
  $('#view').innerHTML = ''; $('#view').append(wrap)
}

function rowTr(r, rows, custom = []) {
  const tr = el('tr', `lvl-${r.level}`)
  const hasKids = rows.some((x) => x.parentId === r.id)
  // Only flag the gate where closing is actually in play — a 🔒 on every
  // not-started row is noise, not information.
  const gateLocked = ['in_progress', 'testing_pending'].includes(r.stage)
    && r.level !== 'epic' && !((r.values?.links ?? []).length)
  let depth = 0
  for (let p = r.parentId, guard = 0; p && guard < 10; guard++) {
    depth++
    p = rows.find((x) => x.id === p)?.parentId
  }

  tr.append(el('td', 'num', String(r.serial ?? '')))

  const sum = el('td', 'sum')
  const tree = el('div', 'tree'); tree.style.paddingLeft = (depth * 15) + 'px'
  const tw = el('span', 'tw', hasKids ? (S.collapsed.has(r.id) ? '▸' : '▾') : '')
  if (hasKids) tw.onclick = () => { S.collapsed.has(r.id) ? S.collapsed.delete(r.id) : S.collapsed.add(r.id); viewSheet() }
  tree.append(tw)
  const dot = el('span', 'bar-dot'); dot.style.background = featColorVar(r); tree.append(dot)
  if (r.spawnTemplate) { const s = el('span', null, '⤷'); s.title = `auto-created ${r.spawnTemplate} ticket`; tree.append(s) }
  const txt = el('span', null, r.summary)
  txt.style.fontWeight = r.level === 'epic' ? '700' : r.level === 'feat' ? '600' : '400'
  txt.title = 'Double-click to edit'; txt.style.cursor = 'text'
  txt.ondblclick = () => editSummary(r, txt)
  tree.append(txt)
  const cb = el('button', 'chip' + (r.comments ? '' : ' blank'), `💬${r.comments || ''}`)
  cb.title = 'Comments'; cb.onclick = () => commentsModal(r); tree.append(cb)
  sum.append(tree); tr.append(sum)

  const k = el('td'); k.append(el('span', 'key' + (r.issueKey ? '' : ' none'), r.issueKey ?? 'push to create')); tr.append(k)

  const st = el('td'); const sc = stageChip(r.stage, r.blocked, gateLocked)
  sc.style.cursor = 'pointer'; sc.onclick = (e) => stageMenu(e.currentTarget, r); st.append(sc); tr.append(st)

  const cm = el('td'); const cc = commitChip(r.committed); cc.onclick = () => cycleCommit(r); cm.append(cc); tr.append(cm)

  const pd = el('td', 'mono')
  const pb = el('button', 'chip' + (r.predecessors.length ? '' : ' blank'), r.predecessors.length ? r.predecessors.map((p) => p.token + (p.type === 'FS' ? '' : p.type) + (p.lag ? `+${p.lag}d` : '')).join(', ') : '+')
  pb.title = 'Add or remove predecessors'
  if (r.predecessors.some((p) => p.crossSheet)) { pb.style.color = 'var(--accent)'; pb.style.borderColor = 'var(--accent)' }
  pb.onclick = (e) => predEditor(e.currentTarget, r)
  pd.append(pb); tr.append(pd)

  const du = el('td', 'dur')
  const db = el('button', 'chip' + (r.duration != null ? '' : ' blank'), r.duration != null ? `${r.duration}${r.durationUnit === 'ed' ? 'ed' : 'd'}` : '—')
  db.title = 'Edit duration and start'; db.onclick = () => scheduleModal(r); du.append(db); tr.append(du)

  tr.append(el('td', 'mono', r.start ?? '—'))
  const endTd = el('td', 'mono', r.end ?? '—')
  if (r.end) endTd.title = 'Computed: Start + Duration over working days'
  tr.append(endTd)
  const sl = el('td', 'dur')
  if (r.slack != null) { sl.textContent = `${r.slack}d`; if (r.critical) { sl.className = 'dur critmark'; sl.title = 'On the critical path' } }
  tr.append(sl)

  const pv = r.values?.priority?.value
  const pt = el('td'); const pbtn = el('button', 'chip' + (pv ? '' : ' blank'), pv ? `${PRI_ICON[pv]} ${pv}` : '—')
  pbtn.onclick = (e) => pickOne(e.currentTarget, 'Priority', PRIORITIES.map((x) => [x, `${PRI_ICON[x]} ${x}`]), pv, (v) => setCell(r, 'priority', v ? { id: v, value: v } : null))
  pt.append(pbtn); tr.append(pt)

  const kpis = (r.values?.kpi_alignment ?? []).map((x) => x.id).join(', ')
  const kp = el('td'); const kbtn = el('button', 'chip' + (kpis ? '' : ' blank'), kpis || '—')
  kbtn.onclick = (e) => pickKpi(e.currentTarget, r); kp.append(kbtn); tr.append(kp)

  const ow = el('td'); const obtn = el('button', 'chip' + (r.values?.owner?.displayName ? '' : ' blank'), r.values?.owner?.displayName ?? '—')
  obtn.onclick = (e) => pickUser(e.currentTarget, r, 'owner'); ow.append(obtn); tr.append(ow)

  const ln = el('td'); const links = r.values?.links ?? []
  const lbtn = el('button', 'chip' + (links.length ? '' : ' blank'), links.length ? `🔗 ${links.length}` : '+')
  lbtn.title = links.length ? links.map((l) => `${l.type}: ${l.url}`).join('\n') : 'Add a link'
  lbtn.onclick = () => linksModal(r); ln.append(lbtn); tr.append(ln)

  const lb = el('td'); const lbb = el('button', 'chip' + (r.labels.length ? '' : ' blank'), '+')
  lbb.title = 'Edit labels'; lbb.onclick = (e) => pickLabels(e.currentTarget, r)
  for (const n of r.labels) lb.append(labChip(n))
  lb.append(lbb); tr.append(lb)

  for (const f of custom) {
    const td = el('td')
    const raw = r.values?.[f.key]
    const shown = raw == null ? '—'
      : Array.isArray(raw) ? raw.map((x) => x.value ?? x.label ?? x.id).join(', ')
      : typeof raw === 'object' ? (raw.displayName ?? raw.value ?? raw.title ?? JSON.stringify(raw))
      : String(raw)
    const b = el('button', 'chip' + (raw == null ? ' blank' : ''), shown)
    b.title = `Edit ${f.label}`
    b.onclick = (e) => editCustom(e.currentTarget, r, f)
    td.append(b); tr.append(td)
  }

  const pu = el('td')
  if (r.dirty) { const b = el('button', 'badge', `⇧${r.dirty}`); b.title = `${r.dirty} unpushed field changes`; b.onclick = () => pushDialog({ rowId: r.id, label: rowName(r) }); pu.append(b) }
  else if (!r.issueKey) { const b = el('button', 'tb', '⟳ Create'); b.style.padding = '1px 6px'; b.onclick = () => pushDialog({ rowId: r.id, label: rowName(r) }); pu.append(b) }
  tr.append(pu)

  const mn = el('td'); const mb = el('button', 'rowmenu', '⋮')
  mb.onclick = (e) => rowMenu(e.currentTarget, r, rows); mn.append(mb); tr.append(mn)
  return tr
}

/* ---------- predecessor editor (§5.7) — dropdowns ---------- */
async function predEditor(anchor, r) {
  const data = await api(`/api/rows/${r.id}/predecessor-candidates`)
  modal((m, close) => {
    m.append(el('h3', null, 'Predecessors'))
    m.append(el('div', 'step', `${r.level.toUpperCase()} · ${rowName(r)} — optional; with none, the row uses its own start date.`))

    if (r.predecessors.length) {
      const t = el('table', 'list')
      t.innerHTML = '<thead><tr><th>Ref</th><th>Waits on</th><th>Ends</th><th>Type</th><th>Lag</th><th></th></tr></thead><tbody></tbody>'
      for (const d of r.predecessors) {
        const tr = el('tr')
        tr.append(el('td', 'mono', d.token))
        const c2 = el('td'); c2.append(el('span', null, d.summary))
        if (d.crossSheet) { const x = el('span', 'chip', 'cross-epic'); x.style.color = 'var(--accent)'; c2.append(x) }
        if (d.driving) {
          const dv = el('span', 'chip', 'drives the date')
          dv.style.cssText = 'border-color:var(--blocked-br);color:var(--blocked-fg)'
          dv.title = 'This is the latest-finishing predecessor, so it sets the start'
          c2.append(dv)
        }
        tr.append(c2, el('td', 'mono', d.implied ?? '—'), el('td', 'mono', d.type), el('td', 'mono', d.lag ? `+${d.lag}d` : '—'))
        const c5 = el('td'); const rm = el('button', 'tb', '✕'); rm.style.padding = '0 6px'; rm.title = 'Remove'
        rm.onclick = async () => {
          close()
          await guard(() => api(`/api/dependencies/${d.id}`, { method: 'DELETE' }), 'Predecessor removed')
          await refresh()
        }
        c5.append(rm); tr.append(c5)
        t.querySelector('tbody').append(tr)
      }
      m.append(t)
      if (r.predecessors.length > 1) {
        m.append(el('div', 'note ok', 'With several predecessors the latest finish wins — the row waits for all of them, so the one marked “drives the date” sets the start.'))
      }
    } else {
      m.append(el('div', 'note warn', 'No predecessors — optional. The row schedules from its own start date, or waits in the undated tray until it has one.'))
    }

    if (!data.groups.length) {
      const a0 = el('div', 'acts'); const c0 = el('button', 'tb', 'Close'); c0.onclick = close; a0.append(c0); m.append(a0)
      return
    }

    m.append(el('h3', null, 'Add a predecessor'))
    const scope = el('select')
    for (const g of data.groups) { const o = el('option', null, `${g.label} (${g.candidates.length})`); o.value = g.id; scope.append(o) }
    const rowSel = el('select')
    const hint = el('div'); hint.style.cssText = 'font-size:11px;color:var(--fg-mute);margin-top:3px'
    const fillRows = () => {
      const g = data.groups.find((x) => x.id === scope.value)
      rowSel.innerHTML = ''
      for (const c of g.candidates) {
        const o = el('option', null, `${c.token}  ${c.level === 'epic' ? '◆' : c.level === 'feat' ? '▸' : '·'} ${c.summary}${c.start ? `  (${c.start} → ${c.end})` : ''}`)
        o.value = String(c.id); rowSel.append(o)
      }
      hint.textContent = g.hint ?? ''
    }
    scope.onchange = fillRows
    fillRows()
    m.append(el('label', null, 'Where to look'), scope, hint)
    m.append(el('label', null, 'Waits on'), rowSel)

    // Finish-to-start is implicit, as in Smartsheet: this row starts after the
    // predecessor's END date. The other relationship types are real but rare,
    // so they live behind Advanced instead of being asked every time.
    const type = el('select')
    for (const [v, label] of DEP_TYPES) { const o = el('option', null, label); o.value = v; type.append(o) }
    type.value = 'FS'
    const lag = el('input'); lag.type = 'number'; lag.value = '0'

    const adv = el('div')
    adv.style.display = 'none'
    const two = el('div', 'inline')
    const tw = el('div'); tw.style.flex = '1'; tw.append(el('label', null, 'Relationship'), type)
    const lw = el('div'); lw.style.flex = '0 0 170px'; lw.append(el('label', null, 'Lag (working days)'), lag)
    two.append(tw, lw); adv.append(two)

    const advBtn = el('button', 'tb', 'Advanced (relationship, lag)')
    advBtn.style.marginTop = '10px'
    advBtn.onclick = () => {
      const open = adv.style.display !== 'none'
      adv.style.display = open ? 'none' : 'block'
      advBtn.textContent = open ? 'Advanced (relationship, lag)' : 'Hide advanced'
    }
    m.append(advBtn, adv)

    const note = el('div', 'note warn', "Starts after the predecessor's end date. Cycles and scope are checked before anything is written; dates recompute immediately.")
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Close'); c.onclick = close
    const y = el('button', 'tb primary', 'Add predecessor')
    y.onclick = async () => {
      try {
        const res = await api('/api/dependencies', {
          method: 'POST',
          body: { succRowId: r.id, predRowId: Number(rowSel.value), type: type.value, lag: Number(lag.value) || 0 },
        })
        close()
        toast(`Predecessor added${res.crossSheet ? ' (cross-epic)' : ''} · ${res.scheduled} rows rescheduled`)
        await refresh()
      } catch (e) { note.className = 'note err'; note.textContent = e.message }
    }
    a.append(c, y); m.append(a)
  })
  void anchor
}

/* ---------- generic pickers ---------- */
function pickOne(anchor, title, options, current, apply) {
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', title))
    for (const [v, label] of options) {
      const b = el('button', null, label)
      if (v === current) b.append(el('span', null, '✓'))
      b.onclick = async () => { close(); await apply(v) }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const c = el('button', null, 'Clear')
    c.onclick = async () => { close(); await apply(null) }
    p.append(c)
  })
}
function pickUser(anchor, r, key) {
  pickOne(anchor, key === 'owner' ? 'Owner' : key, S.boot.people.map((p) => [p.username, p.display_name]),
    r.values?.[key]?.name,
    async (v) => {
      const u = S.boot.people.find((p) => p.username === v)
      await setCell(r, key, u ? { name: u.username, displayName: u.display_name } : null)
    })
}
function pickKpi(anchor, r) {
  const cur = new Set((r.values?.kpi_alignment ?? []).map((x) => x.id))
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', 'KPI alignment — multi-select'))
    for (const k of S.boot.kpis) {
      const b = el('button')
      b.append(el('span', null, cur.has(k.key) ? '☑' : '☐'), el('span', null, k.label))
      b.onclick = async () => {
        cur.has(k.key) ? cur.delete(k.key) : cur.add(k.key)
        const list = [...cur].map((id) => ({ id, value: S.boot.kpis.find((x) => x.key === id)?.label }))
        await setCell(r, 'kpi_alignment', list.length ? list : null, true)
        close(); predRefreshHint()
      }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const c = el('button', null, 'Clear all'); c.onclick = async () => { close(); await setCell(r, 'kpi_alignment', null) }
    p.append(c)
  })
}
const predRefreshHint = () => refresh()

function pickLabels(anchor, r) {
  const cur = new Set(r.labels)
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', 'Labels — from the admin catalog'))
    for (const l of S.boot.labels) {
      const b = el('button')
      b.append(el('span', null, cur.has(l.name) ? '☑' : '☐'), el('span', null, l.name))
      if (l.is_system) b.append(el('span', 'chip', 'system'))
      b.onclick = async () => {
        close()
        const body = cur.has(l.name) ? { remove: [l.name] } : { add: [l.name] }
        await guard(() => api(`/api/rows/${r.id}/labels`, { method: 'PATCH', body }), null)
        await refresh()
      }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const h = el('div'); h.style.cssText = 'padding:3px 9px;font-size:11px;color:var(--fg-faint);white-space:normal'
    h.textContent = 'Off-catalog labels are rejected by default — add them in the admin dashboard first.'
    p.append(h)
  })
}

/** Editor for any admin-defined column, typed by its kind. */
function editCustom(anchor, r, f) {
  const cur = r.values?.[f.key]
  const cfg = typeof f.config === 'string' ? JSON.parse(f.config || '{}') : (f.config ?? {})
  if (f.kind === 'user') return pickUser(anchor, r, f.key)
  if (f.kind === 'checkbox') return setCell(r, f.key, !cur)
  if (f.kind === 'select' || f.kind === 'multiselect') {
    const options = (cfg.options ?? []).map((o) => [o.id, o.label ?? o.id])
    if (!options.length) return toast(`"${f.label}" has no options — add them in the admin dashboard.`, 'warn')
    if (f.kind === 'select') {
      return pickOne(anchor, f.label, options, cur?.id, (v) =>
        setCell(r, f.key, v ? { id: v, value: options.find((o) => o[0] === v)?.[1] } : null))
    }
    const sel = new Set((cur ?? []).map((x) => x.id))
    return popover(anchor, (p, close) => {
      p.append(el('div', 'hd', f.label))
      for (const [v, label] of options) {
        const b = el('button')
        b.append(el('span', null, sel.has(v) ? '☑' : '☐'), el('span', null, label))
        b.onclick = async () => {
          sel.has(v) ? sel.delete(v) : sel.add(v)
          close()
          const list = [...sel].map((id) => ({ id, value: options.find((o) => o[0] === id)?.[1] }))
          await setCell(r, f.key, list.length ? list : null)
        }
        p.append(b)
      }
      p.append(el('div', 'sep'))
      const c = el('button', null, 'Clear'); c.onclick = async () => { close(); await setCell(r, f.key, null) }
      p.append(c)
    })
  }
  modal((m, close) => {
    m.append(el('h3', null, f.label))
    m.append(el('div', 'step', `${rowName(r)} · ${f.kind}${f.jira_field_id ? ` → ${f.jira_field_id}` : ' · local-only'}`))
    const inp = f.kind === 'longtext' ? el('textarea') : el('input')
    if (f.kind === 'number' || f.kind === 'duration') inp.type = 'number'
    if (f.kind === 'date') inp.type = 'date'
    if (f.kind === 'url') { inp.type = 'url'; inp.placeholder = 'https://…' }
    inp.value = cur == null ? '' : (typeof cur === 'object' ? (cur.value ?? '') : String(cur))
    m.append(inp)
    m.append(el('div', 'note warn', 'Leave empty to clear — a blank cell pushes null, which is how Jira unsets a field.'))
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Save')
    y.onclick = async () => {
      close()
      const raw = inp.value.trim()
      const val = raw === '' ? null : (f.kind === 'number' || f.kind === 'duration') ? Number(raw) : raw
      await setCell(r, f.key, val)
    }
    a.append(c, y); m.append(a)
  })
}

async function setCell(r, key, value, quiet) {
  await guard(() => api('/api/cells', { method: 'PATCH', body: { rowId: r.id, key, value } }), null)
  if (!quiet) await refresh()
}

/* ---------- stage / commit / blocked ---------- */
function stageMenu(anchor, r) {
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', 'Stage'))
    for (const s of STAGES) {
      const b = el('button'); b.append(stageChip(s, false, false))
      if (s === r.stage) b.append(el('span', null, '✓'))
      b.onclick = async () => { close(); await setStage(r, s) }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const bl = el('button', null, r.blocked ? '⛔ Unblock' : '⛔ Blocked')
    bl.onclick = async () => {
      close()
      await guard(() => api(`/api/rows/${r.id}/blocked`, { method: 'POST', body: { blocked: !r.blocked } }), r.blocked ? 'Unblocked' : 'Blocked')
      await refresh()
    }
    p.append(bl)
  })
}
async function setStage(r, stage) {
  try {
    const res = await api(`/api/rows/${r.id}/stage`, { method: 'POST', body: { stage } })
    if (res.spawn?.templates?.length) await spawnFlow(r, res.spawn.templates)
    else toast(`${r.issueKey ?? r.summary} → ${STAGE_LABEL[stage]}`)
    await refresh()
    // A filter can hide the row we just moved; point at it rather than leaving
    // the user hunting.
    if (S.view === 'kanban') {
      const stillThere = !!document.querySelector(`.card`)
        && [...document.querySelectorAll('.card')].some((c) => c.textContent.includes(r.summary))
      if (!stillThere) {
        toastUndo(`${rowName(r)} moved to ${STAGE_LABEL[stage]} but is hidden by the active filter.`,
          async () => { S.filters.labels.clear(); S.filters.owners.clear(); S.filters.kpis.clear(); await go('kanban') })
      }
    }
  } catch (e) {
    if (e.payload?.code === 'close_gate') return gateModal(r, e.payload.rules)
    toast(e.message, 'err')
  }
}
const COMMIT_WORD = { true: 'committed', false: 'deferred', null: 'cleared to blank' }

async function cycleCommit(r, nextOverride) {
  const prev = r.committed
  const next = nextOverride !== undefined
    ? nextOverride
    : (prev == null ? true : prev === 1 ? false : null)
  await guard(() => api(`/api/rows/${r.id}/commit`, { method: 'POST', body: { committed: next } }), null)

  // If this takes the row out of the view the user is looking at, say so and
  // offer it back. A card must never just disappear.
  const leavesKanban = S.view === 'kanban' && !S.boardShowAll && prev === 1 && next !== true
  if (leavesKanban) {
    toastUndo(
      `${rowName(r)} is now ${COMMIT_WORD[String(next)]}, so it left the Kanban — that board shows committed work only.`,
      async () => {
        await api(`/api/rows/${r.id}/commit`, { method: 'POST', body: { committed: prev === 1 } })
        await refresh()
      },
    )
  }
  await refresh()
}

/* ---------- close gate (§7.4) ---------- */
function gateModal(r, rules) {
  modal((m, close) => {
    m.append(el('h3', null, 'Cannot close yet'))
    m.append(el('div', 'step', `${rowName(r)} — Done requires evidence links.`))
    const list = el('table', 'list')
    list.innerHTML = '<thead><tr><th></th><th>Rule</th><th>State</th></tr></thead><tbody></tbody>'
    for (const ru of rules) {
      const tr = el('tr'); tr.append(el('td', null, ru.ok ? '✓' : '✗'), el('td', null, ru.label), el('td', null, ru.ok ? 'satisfied' : 'missing'))
      list.querySelector('tbody').append(tr)
    }
    m.append(list)
    m.append(el('label', null, 'Add a link to satisfy the gate'))
    const sel = el('select'); for (const [v, l] of LINK_TYPES) { const o = el('option', null, l); o.value = v; sel.append(o) }
    const url = el('input'); url.placeholder = 'https://gerrit.corp.example.com/c/4821'
    const wrap = el('div', 'inline'); sel.style.flex = '0 0 150px'; url.style.flex = '1'
    wrap.append(sel, url); m.append(wrap)
    const note = el('div', 'note warn', 'Satisfy any one rule, or override — which in a connected deployment posts the reason to Jira as a comment.')
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const addL = el('button', 'tb primary', 'Add link & close')
    addL.onclick = async () => {
      if (!/^https?:\/\/\S+$/.test(url.value.trim())) { note.className = 'note err'; note.textContent = 'Enter an http(s) URL.'; return }
      try {
        await api(`/api/rows/${r.id}/links`, { method: 'POST', body: { type: sel.value, url: url.value.trim() } })
        close(); await setStage(r, 'done')
      } catch (e) { note.className = 'note err'; note.textContent = e.message }
    }
    const ov = el('button', 'tb', 'Close anyway')
    ov.onclick = async () => {
      close()
      const res = await api(`/api/rows/${r.id}/stage`, { method: 'POST', body: { stage: 'done', override: true } })
      if (res.spawn?.templates?.length) await spawnFlow(r, res.spawn.templates)
      await refresh()
    }
    a.append(c, ov, addL); m.append(a)
  })
}

/* ---------- spawn: one prompt per template (§7.6) ---------- */
async function spawnFlow(source, templates) {
  const accepted = []
  const declined = []
  for (let i = 0; i < templates.length; i++) {
    const t = templates[i]
    const d = await new Promise((resolve) => {
      modal((m, close) => {
        m.append(el('h3', null, `Create ${t.id === 'testing' ? 'Testing' : 'Automation'} ticket?`))
        m.append(el('div', 'step', `step ${i + 1} of ${templates.length} · from ${rowName(source)} — now Done`))
        const sm = el('input'); sm.value = t.summary
        const ow = el('select'); { const o = el('option', null, '— unassigned —'); o.value = ''; ow.append(o) }
        for (const p of S.boot.people) { const o = el('option', null, p.display_name); o.value = p.display_name; if (p.display_name === t.owner) o.selected = true; ow.append(o) }
        const st = el('select'); for (const s of STAGES) { const o = el('option', null, STAGE_LABEL[s]); o.value = s; st.append(o) }
        st.value = t.id === 'testing' ? 'testing_pending' : 'to_start'
        const de = el('textarea')
        de.value = t.id === 'testing'
          ? `Test ${source.issueKey ?? ''} — ${source.summary}\n\nh3. Exit criteria\n* Test cases written\n* Manual run recorded\n* Defects filed and linked`
          : `Automate coverage for ${source.issueKey ?? ''} — ${source.summary}\n\nh3. Exit criteria\n* Automated case merged\n* Running in CI`
        m.append(el('label', null, 'Summary'), sm)
        m.append(el('label', null, 'Owner (defaults from Reviewer)'), ow)
        m.append(el('label', null, 'Stage'), st)
        m.append(el('label', null, 'Description (Jira wiki markup)'), de)
        const cmw = el('label'); cmw.style.cssText = 'display:flex;gap:6px;align-items:center'
        const cbx = el('input'); cbx.type = 'checkbox'; cbx.checked = true
        cmw.append(cbx, el('span', null, 'Commit (show on the Kanban)')); m.append(cmw)
        const a = el('div', 'acts')
        const sk = el('button', 'tb', `Skip ${t.id}`); sk.onclick = () => { close(); resolve({ act: 'skip' }) }
        const sa = el('button', 'tb', 'Skip both'); sa.onclick = () => { close(); resolve({ act: 'skipall' }) }
        const ok = el('button', 'tb primary', i + 1 < templates.length ? 'Create & next →' : 'Create')
        ok.onclick = () => {
          close()
          resolve({ act: 'create', payload: { id: t.id, summary: sm.value, description: de.value, owner: ow.value || undefined, stage: st.value, committed: cbx.checked } })
        }
        a.append(sk, sa, ok); m.append(a)
      })
    })
    if (d.act === 'skipall') { declined.push(...templates.slice(i).map((x) => x.id)); break }
    if (d.act === 'skip') { declined.push(t.id); continue }
    accepted.push(d.payload)
  }
  if (declined.length) await api(`/api/rows/${source.id}/spawn-skip`, { method: 'POST', body: { templates: declined } }).catch(() => {})
  if (accepted.length) {
    const res = await guard(() => api(`/api/rows/${source.id}/spawn`, { method: 'POST', body: { templates: accepted } }), null)
    const made = res.created.map((c) => c.key).join(', ')
    const skip = res.skipped.map((s) => `${s.template}: ${s.reason}`).join('; ')
    toast(`Created ${made || 'nothing'}${skip ? ` · skipped — ${skip}` : ''} · ${res.scheduled} rows rescheduled`, 'ok', 6000)
  } else if (declined.length) {
    toast('Follow-ups skipped. Create them later from the row ⋮ menu.', 'warn')
  }
  await refresh()
}

/* ---------- row menu ---------- */
function rowMenu(anchor, r, rows) {
  popover(anchor, (p, close) => {
    const add = (label, fn, opts = {}) => {
      const b = el('button')
      if (opts.dot) b.append(el('span', 'dot'))
      b.append(el('span', null, label))
      b.disabled = !!opts.disabled
      if (opts.title) b.title = opts.title
      b.onclick = () => { close(); fn?.() }
      p.append(b)
    }
    p.append(el('div', 'hd', `${r.level.toUpperCase()} · ${r.issueKey ?? 'unlinked'}`))
    add('Update summary', () => editSummary(r), { dot: r.dirtyFields?.includes('summary') })
    add('Update description', () => editDescription(r))
    add('Update ETA / duration', () => scheduleModal(r))
    add('Update comments', () => commentsModal(r))
    add('Update status', () => stageMenu(anchor, r))
    add('Add predecessor', () => predEditor(anchor, r))
    p.append(el('div', 'sep'))
    for (const childLevel of (S.boot.allowedChildren?.[r.level] ?? [])) {
      add(`+ Add ${childLevel.toUpperCase()}`, () => addRow(childLevel, r.id))
    }
    add('Add link', () => linksModal(r))
    add(r.committed === 1 ? 'Decommit' : r.committed === 0 ? 'Clear commit' : 'Commit', () => cycleCommit(r))
    add('Create follow-ups (testing + automation)', () => spawnFlow(r, [
      { id: 'testing', summary: `[Testing] ${r.summary}`, owner: r.values?.reviewer?.displayName ?? null },
      { id: 'automation', summary: `[Automation] ${r.summary}`, owner: r.values?.reviewer?.displayName ?? null },
    ]), { disabled: r.level === 'epic' })
    p.append(el('div', 'sep'))
    add(`⇧ Push${r.dirty ? ` (${r.dirty} pending)` : ''}`, () => pushDialog({ rowId: r.id, label: rowName(r) }))
    add('Delete row…', () => {
      const kids = rows.filter((x) => x.parentId === r.id).length
      modal((m, c) => {
        m.append(el('h3', null, `Delete ${r.level} "${r.summary}"?`))
        if (kids) m.append(el('div', 'note err', `${kids} child row${kids > 1 ? 's' : ''} will be deleted too, along with every dependency touching them.`))
        else m.append(el('div', 'note warn', 'Dependencies referencing this row are removed too.'))
        const a = el('div', 'acts')
        const x = el('button', 'tb', 'Cancel'); x.onclick = c
        const y = el('button', 'tb', 'Delete')
        y.onclick = async () => { c(); await guard(() => api(`/api/rows/${r.id}`, { method: 'DELETE' }), 'Deleted'); await refresh() }
        a.append(x, y); m.append(a)
      })
    }, { disabled: r.level === 'epic', title: r.level === 'epic' ? 'Delete the epic from the rail instead' : '' })
  })
}

async function addRow(level, parentRowId) {
  // EPIC and FEAT spans roll up from their children, so no duration is asked —
  // only what actually describes the work.
  const derived = level === 'epic' || level === 'feat'
  modal((m, close) => {
    m.append(el('h3', null, `New ${level.toUpperCase()}`))
    const parent = S.rows.find((r) => r.id === parentRowId)
    m.append(el('div', 'step', parent ? `under ${rowName(parent)}` : ''))
    const sm = el('input'); sm.placeholder = `${level} summary`
    m.append(el('label', null, 'Summary'), sm)
    const de = el('textarea'); de.placeholder = 'Jira wiki markup — h3. Goal, bullet lists, {{code}}…'
    m.append(el('label', null, 'Description'), de)
    const dur = el('input'); dur.type = 'number'; dur.min = '0'; dur.value = '5'
    if (!derived) m.append(el('label', null, 'Duration in working days (0 = milestone)'), dur)
    else m.append(el('div', 'note warn', `A ${level.toUpperCase()}'s dates are derived from the work beneath it, so it has no duration of its own.`))
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Create')
    y.onclick = async () => {
      if (!sm.value.trim()) return toast('Give it a summary.', 'err')
      close()
      await guard(() => api('/api/rows', {
        method: 'POST',
        body: {
          sheetId: S.sheetId, level, parentRowId,
          summary: sm.value, description: de.value,
          duration: derived ? null : (dur.value === '' ? null : Number(dur.value)),
        },
      }), `${level.toUpperCase()} added`)
      await refresh()
    }
    a.append(c, y); m.append(a)
  })
}

function editSummary(r, node) {
  if (!node) {
    return modal((m, close) => {
      m.append(el('h3', null, 'Summary'))
      const i = el('input'); i.value = r.summary
      m.append(i)
      const a = el('div', 'acts'); const c = el('button', 'tb', 'Cancel'); c.onclick = close
      const y = el('button', 'tb primary', 'Save')
      y.onclick = async () => { close(); await guard(() => api(`/api/rows/${r.id}/text`, { method: 'POST', body: { summary: i.value } }), 'Saved'); await refresh() }
      a.append(c, y); m.append(a)
    })
  }
  const inp = el('input'); inp.value = r.summary; inp.style.width = '100%'
  node.replaceWith(inp); inp.focus(); inp.select()
  let settled = false
  const done = async (save) => {
    if (settled) return
    settled = true
    if (!save) return viewSheet()
    try { await api(`/api/rows/${r.id}/text`, { method: 'POST', body: { summary: inp.value } }); await refresh() }
    catch (e) { toast(e.message, 'err'); viewSheet() }
  }
  inp.onkeydown = (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false) }
  inp.onblur = () => done(true)
}

function editDescription(r) {
  modal((m, close) => {
    m.append(el('h3', null, 'Description'))
    m.append(el('div', 'step', `${rowName(r)} · Jira wiki markup`))
    const ta = el('textarea'); ta.value = r.description ?? ''; ta.style.minHeight = '240px'
    m.append(ta)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Save')
    y.onclick = async () => { close(); await guard(() => api(`/api/rows/${r.id}/text`, { method: 'POST', body: { description: ta.value } }), 'Saved'); await refresh() }
    a.append(c, y); m.append(a)
  })
}

function scheduleModal(r) {
  modal((m, close) => {
    m.append(el('h3', null, 'Schedule'))
    m.append(el('div', 'step', `${rowName(r)} · End = Start + Duration over working days`))
    const dur = el('input'); dur.type = 'number'; dur.min = '0'; dur.value = r.duration ?? ''
    const st = el('input'); st.type = 'date'; st.value = r.start ?? ''
    m.append(el('label', null, 'Duration (working days · 0 = milestone · blank = roll up)'), dur)
    m.append(el('label', null, 'Start date (start-no-earlier-than)'), st)
    const info = el('div', 'note warn', 'Changing this recomputes every downstream row. Preview first to see whether other epics move.')
    m.append(info)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const pv = el('button', 'tb', 'Preview blast radius')
    pv.onclick = async () => {
      if (!st.value) { info.className = 'note err'; info.textContent = 'Set a start date to preview.'; return }
      const res = await api(`/api/rows/${r.id}/schedule`, { method: 'PATCH', body: { preview: true, start: st.value, end: r.end ?? st.value } })
      if (!res.ok) { info.className = 'note err'; info.textContent = 'Could not preview.'; return }
      info.className = 'note ' + (res.crossSheet ? 'warn' : 'ok')
      info.textContent = res.moved.length
        ? `${res.moved.length} row${res.moved.length > 1 ? 's' : ''} would move — ${res.sheets.map((s) => `${s.name}: ${s.count}${s.crossSheet ? ' (other epic)' : ''}`).join(', ')}`
        : 'Nothing else would move.'
    }
    const y = el('button', 'tb primary', 'Apply')
    y.onclick = async () => {
      close()
      const res = await guard(() => api(`/api/rows/${r.id}/schedule`, {
        method: 'PATCH', body: { duration: dur.value === '' ? undefined : Number(dur.value), start: st.value || undefined },
      }), null)
      if (res.cycles?.length) toast('Refused: that would create a dependency cycle. No dates changed.', 'err')
      else toast(`Rescheduled ${res.scheduled} rows.`)
      await refresh()
    }
    a.append(c, pv, y); m.append(a)
  })
}

function linksModal(r) {
  modal((m, close) => {
    const render = async () => {
      m.innerHTML = ''
      const fresh = (await api(`/api/sheets/${r.sheetId}/rows`)).rows.find((x) => x.id === r.id) ?? r
      const links = fresh.values?.links ?? []
      m.append(el('h3', null, 'Links'))
      m.append(el('div', 'step', `${rowName(r)} · feeds the close gate`))
      if (links.length) {
        const t = el('table', 'list')
        t.innerHTML = '<thead><tr><th>Type</th><th>URL</th><th></th></tr></thead><tbody></tbody>'
        for (const l of links) {
          const tr = el('tr')
          tr.append(el('td', null, l.type))
          const u = el('td'); const a = el('a', null, l.title || l.url); a.href = l.url; a.target = '_blank'; a.rel = 'noreferrer noopener'
          u.append(a); tr.append(u)
          const d = el('td'); const b = el('button', 'tb', '✕'); b.style.padding = '0 6px'
          b.onclick = async () => { await guard(() => api(`/api/rows/${r.id}/links`, { method: 'DELETE', body: { url: l.url } }), 'Link removed'); render(); refresh() }
          d.append(b); tr.append(d)
          t.querySelector('tbody').append(tr)
        }
        m.append(t)
      } else m.append(el('div', 'note warn', 'No links yet — Done is gated until there is a Gerrit change or a design doc.'))
      const sel = el('select'); for (const [v, l] of LINK_TYPES) { const o = el('option', null, l); o.value = v; sel.append(o) }
      const url = el('input'); url.placeholder = 'https://…'
      const row = el('div', 'inline'); sel.style.flex = '0 0 150px'; url.style.flex = '1'
      const add = el('button', 'tb primary', 'Add')
      add.onclick = async () => {
        if (!url.value.trim()) return
        try { await api(`/api/rows/${r.id}/links`, { method: 'POST', body: { type: sel.value, url: url.value.trim() } }); url.value = ''; render(); refresh() }
        catch (e) { toast(e.message, 'err') }
      }
      row.append(sel, url, add); m.append(row)
      const a = el('div', 'acts'); const c = el('button', 'tb', 'Done'); c.onclick = close; a.append(c); m.append(a)
    }
    render()
  })
}

function commentsModal(r) {
  modal((m, close) => {
    const render = async () => {
      m.innerHTML = ''
      const { comments } = await api(`/api/rows/${r.id}/comments`)
      m.append(el('h3', null, `Comments (${comments.length})`))
      m.append(el('div', 'step', rowName(r)))
      if (!comments.length) m.append(el('div', 'note warn', 'No comments yet.'))
      for (const c of comments) {
        const box = el('div'); box.style.cssText = 'border:1px solid var(--border-soft);border-radius:7px;padding:8px 10px;margin:7px 0'
        const hd = el('div'); hd.style.cssText = 'display:flex;gap:8px;align-items:center;font-size:11.5px;color:var(--fg-mute)'
        hd.append(el('strong', null, c.author_display ?? c.author_name ?? '—'))
        hd.append(el('span', null, c.jira_created_at ? new Date(c.jira_created_at).toLocaleString() : ''))
        if (c.post_state === 'pending') hd.append(el('span', 'chip', 'not posted to Jira'))
        const del = el('button', 'tb', '✕'); del.style.cssText = 'padding:0 6px;margin-left:auto'
        del.onclick = async () => { await api(`/api/comments/${c.id}`, { method: 'DELETE' }); render(); refresh() }
        hd.append(del)
        const body = el('div'); body.style.cssText = 'white-space:pre-wrap;font-size:12.5px;margin-top:4px'
        body.textContent = c.body
        box.append(hd, body); m.append(box)
      }
      m.append(el('label', null, 'Add a comment (Jira wiki markup)'))
      const ta = el('textarea'); ta.style.minHeight = '80px'; m.append(ta)
      const row = el('div', 'inline')
      const post = el('button', 'tb primary', 'Post')
      post.onclick = async () => {
        if (!ta.value.trim()) return
        await guard(() => api(`/api/rows/${r.id}/comments`, { method: 'POST', body: { body: ta.value } }), 'Comment added')
        ta.value = ''
        render(); refresh()
      }
      row.append(post); m.append(row)
      m.append(el('div', 'note warn', 'Posted as the Jira token account — one service PAT makes every call, so Jira attributes it there regardless.'))
      const a = el('div', 'acts')
      if (comments.length) {
        const clr = el('button', 'tb', `Clear all (${comments.length})`)
        clr.onclick = () => modal((cm, cclose) => {
          cm.append(el('h3', null, `Clear ${comments.length} comment${comments.length === 1 ? '' : 's'}?`))
          cm.append(el('div', 'note warn', 'Removes them from this app only. Comments that exist in Jira stay there, and a comment refresh will pull them back.'))
          const ca = el('div', 'acts')
          const cc = el('button', 'tb', 'Cancel'); cc.onclick = () => { cclose(); commentsModal(r) }
          const cy = el('button', 'tb', 'Clear all')
          cy.onclick = async () => {
            cclose()
            const res = await guard(() => api(`/api/rows/${r.id}/comments`, { method: 'DELETE' }), null)
            toast(res.note ?? 'Cleared', 'warn', 6000)
            await refresh()
          }
          ca.append(cc, cy); cm.append(ca)
        })
        a.append(clr)
      }
      const c = el('button', 'tb', 'Close'); c.onclick = close
      a.append(c); m.append(a)
    }
    render()
  })
}

/* ---------- push ---------- */
function pushDialog(target) {
  modal((m, close) => {
    m.append(el('h3', null, 'Push to Jira'))
    m.append(el('div', 'step', target.label))
    const note = el('div', 'note warn')
    note.textContent = S.boot.demo
      ? 'Demo mode: there is no Jira instance. This marks the pending changes as pushed and assigns placeholder keys so you can see the state transition — it sends nothing.'
      : 'The Jira write path lands in M4. Nothing will be sent.'
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', S.boot.demo ? 'Simulate push' : 'Try push')
    y.onclick = async () => {
      close()
      const res = await guard(() => api('/api/push/apply', { method: 'POST', body: target.rowId ? { rowId: target.rowId } : { sheetId: target.sheetId } }), null)
      if (res.ok) toast(`Simulated: ${res.created} created, ${res.updated} updated. Nothing was sent to Jira.`, 'warn', 6000)
      else toast(res.note ?? 'Nothing was sent.', 'warn', 6000)
      await refresh()
    }
    a.append(c, y); m.append(a)
  })
}

function exportMenu(e, target) {
  popover(e.currentTarget, (p, close) => {
    p.append(el('div', 'hd', 'Export — downloads immediately'))
    for (const [fmt, label] of [['csv', 'CSV'], ['tsv', 'TSV'], ['json', 'JSON'], ['md', 'Markdown'], ['html', 'HTML (printable)']]) {
      const b = el('button', null, label)
      b.onclick = () => {
        close()
        const qs = new URLSearchParams({ format: fmt, scope: target.scope ?? 'sheet' })
        if (target.sheetId) qs.set('sheetId', target.sheetId)
        location.href = '/api/export?' + qs
      }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const b = el('button', null, 'Whole workbook (all epics)')
    b.onclick = () => { close(); location.href = '/api/export?' + new URLSearchParams({ format: 'csv', scope: 'workbook' }) }
    p.append(b)
  })
}

async function refresh() {
  S.boot = await api('/api/app/bootstrap')
  renderRail()
  await go(S.view)
}

/* ======================= COMMIT BOARD ======================= */
async function viewCommit() {
  const qs = new URLSearchParams()
  if (S.filters.labels.size) qs.set('labels', [...S.filters.labels].join(','))
  if (S.filters.owners.size) qs.set('owners', [...S.filters.owners].join(','))
  if (S.filters.kpis.size) qs.set('kpis', [...S.filters.kpis].join(','))
  const d = await api('/api/commit-board?' + qs)
  topbar(['◫ Commit board', { el: el('span', 'ekey', S.boot.workbook.projectKey) }, 'spacer',
    { label: '⬇ Export', onClick: (e) => exportMenu(e, { scope: 'workbook' }) }])
  filterBar(d.shown, d.total, ['labels', 'owners', 'kpis'])

  const host = el('div', 'cols')
  for (const c of d.columns) {
    const col = el('div', 'col')
    const h = el('h3')
    h.append(el('span', null, c.id === 'undecided' ? '—' : c.id === 'deferred' ? '○' : '✓'), el('span', null, c.label), el('span', 'n', String(c.count)))
    if (c.id === 'committed') { h.style.background = 'var(--s-done-bg)'; h.style.color = 'var(--s-done-fg)' }
    col.append(h)
    const items = el('div', 'items')
    for (const g of c.groups) {
      items.append(el('div', 'grp', `${g.name}${g.epicKey ? ' · ' + g.epicKey : ''}`))
      for (const r of g.rows) items.append(cardFor(r))
    }
    if (!c.count) items.append(el('div', 'empty', 'none'))
    items.ondragover = (e) => e.preventDefault()
    items.ondrop = async (e) => {
      e.preventDefault()
      const id = Number(e.dataTransfer.getData('text/plain'))
      const target = c.id === 'committed' ? true : c.id === 'deferred' ? false : null
      await guard(() => api(`/api/rows/${id}/commit`, { method: 'POST', body: { committed: target } }), null)
      await go('commit')
    }
    col.append(items); host.append(col)
  }
  $('#view').innerHTML = ''; $('#view').append(host)
  const cap = el('div', 'selbar')
  cap.append(el('span', null, `${d.capacity.committed} committed`))
  for (const o of d.capacity.byOwner) cap.append(el('span', 'chip', `${o.name} ${o.n}`))
  cap.append(el('span', null, '· drag between columns to commit, defer, or clear to blank'))
  $('#view').append(cap)
}

function cardFor(r) {
  const c = el('div', 'card' + (r.blocked ? ' blk' : '') + (r.committed !== 1 ? ' ghost' : ''))
  c.style.borderTopColor = featColorVar(r)
  c.draggable = true
  c.ondragstart = (e) => e.dataTransfer.setData('text/plain', String(r.id))
  const t = el('div', 't')
  const mn = el('button', 'rowmenu', '⋮'); mn.style.float = 'right'
  mn.onclick = (e) => { e.stopPropagation(); rowMenu(e.currentTarget, r, S.rows) }
  t.append(mn)
  // Which FEAT this belongs to — on a board the hierarchy is otherwise invisible.
  if (r.feat) {
    const bc = el('div')
    bc.style.cssText = 'font-size:10.5px;color:var(--fg-mute);display:flex;gap:4px;align-items:center;margin-bottom:2px'
    const d = el('span', 'bar-dot')
    d.style.background = r.feat.color ? `var(--${r.feat.color})` : 'var(--border)'
    bc.append(d, el('span', null, r.feat.name))
    bc.title = `FEAT ${r.feat.key ?? ''} ${r.feat.name}`
    c.append(bc)
  }
  if (r.spawnTemplate) t.append(el('span', null, '⤷ '))
  t.append(el('span', null, `${r.issueKey ?? '—'} ${r.summary}`))
  c.append(t)
  const row = el('div', 'r')
  const sc = stageChip(r.stage, r.blocked, false); sc.style.cursor = 'pointer'
  sc.onclick = (e) => { e.stopPropagation(); stageMenu(e.currentTarget, r) }
  row.append(sc)
  const cc = commitChip(r.committed)
  if (S.view === 'kanban' && !S.boardShowAll) {
    // Everything on this board is committed by definition; changing that here
    // would remove the card you just clicked. Decommit on the Commit board.
    cc.title = 'Committed — change this on the Commit board'
    cc.style.cursor = 'default'
    cc.onclick = (e) => {
      e.stopPropagation()
      toastUndo(
        'Commit state is changed on the Commit board, so nothing vanishes from here.',
        async () => { S.boardScope = 'workbook'; await go('commit') },
        7000,
      )
      $('#toast')?.querySelector('button')?.replaceChildren(document.createTextNode('Open Commit board'))
    }
  } else {
    cc.onclick = (e) => { e.stopPropagation(); cycleCommit(r) }
  }
  row.append(cc)
  const pv = r.values?.priority?.value
  if (pv) row.append(el('span', 'pri', `${PRI_ICON[pv]}${pv}`))
  if (r.values?.owner?.displayName) row.append(el('span', null, r.values.owner.displayName))
  for (const k of r.values?.kpi_alignment ?? []) row.append(el('span', 'chip', k.id))
  for (const l of r.labels.filter((x) => x !== 'committed')) row.append(labChip(l))
  if ((r.values?.links ?? []).length) row.append(el('span', 'chip', `🔗${r.values.links.length}`))
  if (r.comments) { const b = el('button', 'chip', `💬${r.comments}`); b.onclick = (e) => { e.stopPropagation(); commentsModal(r) }; row.append(b) }
  c.append(row)
  return c
}

function filterBar(shown, total, which) {
  const bar = $('#subbar'); bar.hidden = false; bar.innerHTML = ''
  const mk = (kind, label, options, keyOf, labelOf) => {
    const sel = S.filters[kind]
    const b = el('button', 'tb', sel.size ? `${label}: ${sel.size}` : `${label} ▾`)
    b.setAttribute('aria-pressed', String(sel.size > 0))
    b.onclick = (e) => popover(e.currentTarget, (p, close) => {
      p.append(el('div', 'hd', label + (kind === 'labels' ? ' — admin catalog' : '')))
      for (const o of options) {
        const k = keyOf(o)
        const btn = el('button')
        btn.append(el('span', null, sel.has(k) ? '☑' : '☐'), el('span', null, labelOf(o)))
        btn.onclick = () => { sel.has(k) ? sel.delete(k) : sel.add(k); close(); go(S.view) }
        p.append(btn)
      }
      if (sel.size) { p.append(el('div', 'sep')); const c = el('button', null, 'Clear'); c.onclick = () => { sel.clear(); close(); go(S.view) }; p.append(c) }
    })
    bar.append(b)
  }
  if (which.includes('labels')) mk('labels', 'Labels', S.boot.labels, (l) => l.name, (l) => l.name + (l.is_system ? ' (system)' : ''))
  if (which.includes('owners')) mk('owners', 'Owner', S.boot.people, (p) => p.username, (p) => p.display_name)
  if (which.includes('kpis')) mk('kpis', 'KPI', S.boot.kpis, (k) => k.key, (k) => k.label)
  bar.append(el('span', null, `${shown} of ${total} shown`))
  if (S.filters.labels.size + S.filters.owners.size + S.filters.kpis.size) {
    const c = el('button', 'tb', 'clear all')
    c.onclick = () => { S.filters.labels.clear(); S.filters.owners.clear(); S.filters.kpis.clear(); go(S.view) }
    bar.append(c)
  }
}

/* ======================= KANBAN ======================= */
async function viewKanban() {
  const qs = new URLSearchParams()
  if (S.filters.labels.size) qs.set('labels', [...S.filters.labels].join(','))
  if (S.filters.owners.size) qs.set('owners', [...S.filters.owners].join(','))
  if (S.boardShowAll) qs.set('showAll', '1')
  if (S.boardScope === 'sheet' && S.sheetId) qs.set('sheetId', S.sheetId)
  const d = await api('/api/board?' + qs)
  const sheetName = S.boot.sheets.find((x) => x.id === S.sheetId)?.name ?? ''
  topbar(['⊞ Kanban',
    { el: el('span', 'ekey', (S.boardScope === 'sheet' ? sheetName + ' · ' : 'all epics · ') + 'committed work only') },
    'spacer',
    { label: 'This epic', pressed: S.boardScope === 'sheet', onClick: () => { S.boardScope = 'sheet'; go('kanban') } },
    { label: 'All epics', pressed: S.boardScope === 'workbook', onClick: () => { S.boardScope = 'workbook'; go('kanban') } },
    { label: S.boardShowAll ? 'Hide not-committed' : 'Show not-committed', pressed: S.boardShowAll, onClick: () => { S.boardShowAll = !S.boardShowAll; go('kanban') } },
    { label: '⬇ Export', onClick: (e) => exportMenu(e, S.boardScope === 'sheet' ? { sheetId: S.sheetId, scope: 'sheet' } : { scope: 'workbook' }) }])
  filterBar(d.shown, d.total, ['labels', 'owners'])
  const bar = $('#subbar')
  if (S.boardShowAll) {
    bar.style.background = 'var(--warn-bg)'; bar.style.color = 'var(--warn-fg)'
    bar.prepend(el('span', null, '⚠ showing not-committed — this is not the real board'))
  } else bar.append(el('span', null, `· ${d.notCommitted} hidden by the locked commit filter`))

  const host = el('div', 'cols')
  for (const c of d.columns) {
    const col = el('div', 'col')
    const h = el('h3')
    h.style.background = `var(--s-${c.id}-bg)`; h.style.color = `var(--s-${c.id}-fg)`
    h.append(el('span', null, STAGE_ICON[c.id]), el('span', null, c.label), el('span', 'n', String(c.rows.length)))
    col.append(h)
    const items = el('div', 'items')
    for (const r of c.rows) items.append(cardFor(r))
    if (!c.rows.length) items.append(el('div', 'empty', '—'))
    items.ondragover = (e) => e.preventDefault()
    items.ondrop = async (e) => {
      e.preventDefault()
      const id = Number(e.dataTransfer.getData('text/plain'))
      const row = d.columns.flatMap((x) => x.rows).find((x) => x.id === id)
      if (row && row.stage !== c.id) await setStage(row, c.id)
    }
    col.append(items); host.append(col)
  }
  $('#view').innerHTML = ''; $('#view').append(host)
}

/* ======================= GANTT ======================= */
const DAYMS = 86400000
async function viewGantt() {
  const qs = new URLSearchParams({ scope: S.ganttScope })
  if (S.ganttScope === 'sheet') { qs.set('sheetId', S.sheetId); qs.set('pull', 'all') } else qs.set('pull', 'feat')
  const d = await api('/api/gantt?' + qs)
  const sheetName = S.boot.sheets.find((s) => s.id === S.sheetId)?.name ?? ''
  topbar(['▭ Gantt', { el: el('span', 'ekey', S.ganttScope === 'global' ? 'global · FEATs across every epic' : sheetName) }, 'spacer',
    { label: 'This epic', pressed: S.ganttScope === 'sheet', onClick: () => { S.ganttScope = 'sheet'; go('gantt') } },
    { label: 'Global (FEATs)', pressed: S.ganttScope === 'global', onClick: () => { S.ganttScope = 'global'; go('gantt') } },
    { label: '⟳ Recompute', onClick: async () => { const r = await api('/api/schedule/recompute', { method: 'POST' }); toast(`Recomputed ${r.updated} rows · ${r.criticalPath.length} critical`); go('gantt') } },
    { label: '⬇ Export', onClick: (e) => exportMenu(e, { sheetId: S.ganttScope === 'sheet' ? S.sheetId : undefined, scope: S.ganttScope === 'global' ? 'workbook' : 'sheet' }) }])

  const bar = $('#subbar'); bar.hidden = false; bar.innerHTML = ''
  for (const [k, label] of [['showDeps', 'Dependencies'], ['showCrit', 'Critical path'], ['showSlack', 'Slack']]) {
    const b = el('button', 'tb', label); b.setAttribute('aria-pressed', String(S[k]))
    b.onclick = () => { S[k] = !S[k]; go('gantt') }; bar.append(b)
  }
  const curMode = COLOR_MODES.find(([v]) => v === S.ganttColor) ?? COLOR_MODES[0]
  const cb = el('button', 'tb', `Colour: ${curMode[1]}`)
  cb.title = 'Cycle: per FEAT → per EPIC → per stage → per owner'
  cb.onclick = (e) => popover(e.currentTarget, (p, close) => {
    p.append(el('div', 'hd', 'Colour bars by'))
    for (const [v, label] of COLOR_MODES) {
      const b = el('button')
      b.append(el('span', null, S.ganttColor === v ? '●' : '○'), el('span', null, label))
      b.onclick = () => { S.ganttColor = v; close(); go('gantt') }
      p.append(b)
    }
  })
  bar.append(cb)
  for (const z of ['day', 'week', 'month']) {
    const b = el('button', 'tb', z); b.setAttribute('aria-pressed', String(S.ganttZoom === z))
    b.onclick = () => { S.ganttZoom = z; go('gantt') }; bar.append(b)
  }
  bar.append(el('span', null, `${d.bars.length} bars · ${d.criticalCount} critical · ${d.undated} undated · ${d.holidays.length} holidays`))

  const bars = d.bars
  const dated = bars.filter((b) => b.start && b.end)
  if (!dated.length) { $('#view').innerHTML = '<div class="empty">Nothing scheduled yet.</div>'; return }
  const min = new Date(Math.min(...dated.map((b) => +new Date(b.start))) - 3 * DAYMS)
  const max = new Date(Math.max(...dated.map((b) => +new Date(b.end))) + 6 * DAYMS)
  const days = Math.ceil((+max - +min) / DAYMS)
  // Fit the span to the pane at the coarsest zoom, so "month" fills the width
  // instead of leaving the chart stranded in a corner.
  const avail = Math.max((document.getElementById('view')?.clientWidth ?? 900) - 340, 320)
  const px = S.ganttZoom === 'day' ? 26 : S.ganttZoom === 'week' ? 11 : Math.max(avail / Math.max(days, 1), 2.6)
  const W = Math.max(days * px, avail), RH = 26, HH = 42
  const x = (iso) => ((+new Date(iso) - +min) / DAYMS) * px
  const holset = new Set(d.holidays.map((h) => h.date))
  const idx = new Map(bars.map((b, i) => [b.id, i]))

  const host = el('div'); host.id = 'gantt'
  const left = el('div'); left.id = 'gleft'
  const right = el('div'); right.id = 'gright'
  const lh = el('div', 'grow head')
  for (const [w, t] of [[30, '#'], [168, 'Summary'], [52, 'Pred'], [38, 'Dur'], [42, 'Slack']]) {
    const c = el('div', 'gcell', t); c.style.cssText = `width:${w}px;flex:none`; lh.append(c)
  }
  left.append(lh)
  for (const b of bars) {
    const r = el('div', 'grow')
    const cell = (w, txt, cls) => { const c = el('div', 'gcell' + (cls ? ' ' + cls : ''), txt); c.style.cssText = `width:${w}px;flex:none`; return c }
    r.append(cell(30, String(b.serial ?? ''), 'mono'))
    const sm = el('div', 'gcell'); sm.style.cssText = 'width:168px;flex:none'
    const dot = el('span', 'bar-dot'); dot.style.cssText = `background:${barColorFor(b)};margin-right:5px`
    sm.append(dot)
    let d = 0
    for (let p = b.parentId, guard = 0; p && guard < 10; guard++) { d++; p = bars.find((x) => x.id === p)?.parentId }
    const mark = b.level === 'epic' ? '◆ ' : b.level === 'feat' ? '▸ ' : '↳ '
    sm.append(el('span', null, '  '.repeat(d) + mark + (b.spawnTemplate ? '⤷' : '') + b.summary))
    sm.title = rowName(b); r.append(sm)
    const pc = cell(52, b.predecessors.map((p) => p.token + (p.type === 'FS' ? '' : p.type)).join(','), 'mono')
    pc.style.cursor = 'pointer'; pc.title = 'Edit predecessors'
    pc.onclick = (e) => predEditor(e.currentTarget, b)
    r.append(pc)
    const dc = cell(38, b.duration != null ? b.duration + 'd' : '', 'mono')
    dc.style.cursor = 'pointer'; dc.onclick = () => scheduleModal(b); r.append(dc)
    const sl = cell(42, b.slack != null ? b.slack + 'd' : '', 'mono')
    if (b.critical) sl.classList.add('critmark')
    r.append(sl)
    r.onclick = (e) => { if (e.target === r) rowMenu(r, b, bars) }
    left.append(r)
  }

  const H = HH + bars.length * RH
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('class', 'tl'); svg.setAttribute('width', String(W)); svg.setAttribute('height', String(H))
  const mk = (tag, attrs = {}, cls) => {
    const n = document.createElementNS(NS, tag)
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v))
    if (cls) n.setAttribute('class', cls)
    return n
  }
  for (let i = 0; i < days; i++) {
    const day = new Date(+min + i * DAYMS), ds = day.toISOString().slice(0, 10), dow = day.getUTCDay()
    if (holset.has(ds)) {
      const rc = mk('rect', { x: i * px, y: HH, width: px, height: H - HH }, 'hol')
      const ti = mk('title'); ti.textContent = d.holidays.find((h) => h.date === ds)?.label ?? 'holiday'
      rc.append(ti); svg.append(rc)
    } else if (dow === 0 || dow === 6) svg.append(mk('rect', { x: i * px, y: HH, width: px, height: H - HH }, 'wk'))
    if (day.getUTCDate() === 1) {
      svg.append(mk('line', { x1: i * px, y1: 0, x2: i * px, y2: H }, 'mgrid'))
      const t = mk('text', { x: i * px + 4, y: 14 })
      t.textContent = day.toLocaleDateString('en', { month: 'short', year: '2-digit', timeZone: 'UTC' }); svg.append(t)
    } else if (dow === 1) {
      svg.append(mk('line', { x1: i * px, y1: HH - 14, x2: i * px, y2: H }, 'grid'))
      if (px >= 8) { const t = mk('text', { x: i * px + 2, y: HH - 4 }); t.textContent = String(day.getUTCDate()); svg.append(t) }
    }
  }
  const tx0 = x(new Date().toISOString().slice(0, 10))
  if (tx0 >= 0 && tx0 <= W) {
    svg.append(mk('line', { x1: tx0, y1: HH - 16, x2: tx0, y2: H }, 'today'))
    const t = mk('text', { x: tx0 + 3, y: HH - 18 }); t.textContent = 'today'; t.setAttribute('fill', 'var(--blocked-br)'); svg.append(t)
  }
  for (const b of bars) {
    const i = idx.get(b.id), y = HH + i * RH + 6
    if (!b.start || !b.end) {
      const t = mk('text', { x: 6, y: y + 10 }); t.textContent = '⚠ undated — set a duration or predecessor'
      t.setAttribute('fill', 'var(--warn-fg)'); svg.append(t); continue
    }
    const x0 = x(b.start), x1 = x(b.end) + px, w = Math.max(x1 - x0, 3)
    const isParent = bars.some((o) => o.parentId === b.id) || b.level === 'epic'
    const derived = isParent && b.duration == null
    const color = barColorFor(b)
    if (S.showSlack && b.slack > 0 && !derived) svg.append(mk('rect', { x: x1, y: y + 4, width: Math.max(b.slack * px, 1), height: 6, rx: 2 }, 'slack'))
    const rect = mk('rect', { x: x0, y, width: w, height: 14, rx: 3 })
    const doneish = ['done', 'testing_done', 'automation_done'].includes(b.stage)
    if (derived) { rect.setAttribute('fill', 'none'); rect.setAttribute('stroke', color); rect.setAttribute('stroke-dasharray', '3 2') }
    else if (b.stage === 'to_start') { rect.setAttribute('fill', 'var(--bg)'); rect.setAttribute('stroke', color) }
    else { rect.setAttribute('fill', color); rect.setAttribute('opacity', doneish ? '1' : '0.82') }
    if (b.committed !== 1) rect.setAttribute('opacity', '0.4')
    rect.setAttribute('stroke-width', b.critical && S.showCrit ? '2.5' : '1')
    if (b.critical && S.showCrit) rect.setAttribute('stroke', 'var(--blocked-br)')
    rect.style.cursor = 'pointer'
    rect.onclick = () => scheduleModal(b)
    const ti = mk('title')
    ti.textContent = `${rowName(b)}\n${b.start} → ${b.end} · ${b.duration ?? '—'}d\nstage ${b.stage} · slack ${b.slack ?? '—'}d${b.critical ? ' · CRITICAL' : ''}${derived ? '\n(derived from children)' : ''}\nclick to edit`
    rect.append(ti); svg.append(rect)
    if (b.blocked) {
      rect.setAttribute('fill', 'var(--blocked-bg)')
      rect.setAttribute('stroke', 'var(--blocked-br)')
      rect.setAttribute('stroke-width', '2')
      rect.setAttribute('opacity', '1')
    }
    let off = 3
    if (b.blocked) { const f = mk('text', { x: x1 + off, y: y + 11 }); f.textContent = '⛔'; f.setAttribute('fill', 'var(--blocked-br)'); svg.append(f); off += 12 }
    if (doneish) { const c = mk('text', { x: x1 + off, y: y + 11 }); c.textContent = '✔'; c.setAttribute('fill', 'var(--s-done-br)'); svg.append(c) }
    if (derived) { const t = mk('text', { x: x0 + 4, y: y + 11 }); t.textContent = 'derived'; t.setAttribute('opacity', '.65'); svg.append(t) }
  }
  if (S.showDeps) {
    for (const e of d.deps) {
      const to = bars.find((b) => b.id === e.to)
      if (!to?.start) continue
      const ty = HH + idx.get(e.to) * RH + 13, txp = x(to.start)
      if (!e.inView) {
        svg.append(mk('path', { d: `M ${Math.max(txp - 24, 2)} ${ty} L ${txp - 3} ${ty}` }, 'dep cross'))
        const t = mk('text', { x: Math.max(txp - 22, 2), y: ty - 4 }); t.textContent = '↗ other epic'
        t.setAttribute('fill', 'var(--accent)'); svg.append(t); continue
      }
      const from = bars.find((b) => b.id === e.from)
      if (!from?.end) continue
      const fy = HH + idx.get(e.from) * RH + 13
      const fx = e.type === 'SS' ? x(from.start) : x(from.end) + px
      const midX = Math.max(fx + 7, txp - 9)
      // The binding predecessor is drawn solid; the others are slack and fade back.
      const drives = (to.predecessors ?? []).some((p) => p.rowId === e.from && p.driving)
      const path = mk('path', { d: `M ${fx} ${fy} L ${midX} ${fy} L ${midX} ${ty} L ${txp - 2} ${ty}` },
        'dep' + (e.crossSheet ? ' cross' : ''))
      if (!drives) { path.setAttribute('opacity', '0.35') }
      else if (!e.crossSheet) { path.setAttribute('stroke-width', '1.8') }
      svg.append(path)
      const head = mk('path', { d: `M ${txp - 2} ${ty} l -5 -3 l 0 6 z` })
      head.setAttribute('fill', e.crossSheet ? 'var(--accent)' : 'var(--fg-mute)')
      if (!drives) head.setAttribute('opacity', '0.35')
      svg.append(head)
      if (e.type !== 'FS' || e.lag || e.lifted) {
        const t = mk('text', { x: midX + 2, y: (fy + ty) / 2 })
        t.textContent = (e.lifted ? 'via task ' : '') + e.type + (e.lag ? `+${e.lag}d` : ''); svg.append(t)
      }
    }
  }
  right.append(svg); host.append(left, right)
  right.onscroll = () => { left.scrollTop = right.scrollTop }
  left.style.cssText = 'height:100%;overflow-y:hidden'
  $('#view').innerHTML = ''; $('#view').append(host)

  const lg = el('div', 'selbar'); const legend = el('div', 'legend')
  const sw = (color, text) => { const s = el('span'); const i = el('i'); i.style.background = color; s.append(i, document.createTextNode(text)); return s }
  if (S.ganttColor === 'feat') {
    legend.append(el('span', null, 'FEAT:'))
    const seen = new Set()
    for (const b of bars.filter((x) => x.level === 'feat')) {
      if (seen.has(b.barColor)) continue
      seen.add(b.barColor)
      legend.append(sw(featColorVar(b), b.summary.slice(0, 20)))
    }
  } else if (S.ganttColor === 'epic') {
    legend.append(el('span', null, 'EPIC:'))
    const seen = new Set()
    for (const b of bars) {
      if (seen.has(b.epicColor)) continue
      seen.add(b.epicColor)
      const sh = (d.sheets ?? []).find((x) => x.id === b.sheetId)
      legend.append(sw(epicColorVar(b), (sh?.name ?? '').slice(0, 20)))
    }
  } else if (S.ganttColor === 'owner') {
    legend.append(el('span', null, 'Owner:'))
    S.boot.people.forEach((p, i) => legend.append(sw(`var(--feat-${(i % 8) + 1})`, p.display_name)))
  } else {
    legend.append(el('span', null, 'Stage:'))
    for (const st of STAGES) legend.append(sw(`var(--s-${st}-br, var(--border))`, STAGE_LABEL[st]))
  }
  legend.append(el('span', null, '· hollow = derived · faded = not committed · red outline = critical · blue dashed = cross-epic · solid arrow = the predecessor driving the date · click a bar to edit'))
  lg.append(legend); $('#view').append(lg)
}

/* ======================= ADMIN ======================= */
async function viewAdmin() {
  try { S.admin = (await api('/api/admin/session')).admin } catch { S.admin = false }
  topbar(['🛡 Admin dashboard',
    { el: el('span', 'ekey', S.admin ? 'signed in' : 'passphrase required') }, 'spacer',
    S.admin
      ? { label: 'Sign out', onClick: async () => { await api('/api/admin/logout', { method: 'POST' }); S.admin = false; viewAdmin() } }
      : { label: 'Sign in', primary: true, onClick: adminLogin }])
  const host = el('div', 'adm')
  const nav = el('div', 'admnav'), body = el('div', 'admbody')
  for (const [id, label] of [['jira', 'Jira connection'], ['kpis', 'KPIs'], ['labels', 'Labels'],
    ['fields', 'Custom fields'], ['colors', 'Stage colours'], ['people', 'People'],
    ['calendar', 'Calendar & holidays'], ['health', 'Health & audit']]) {
    const b = el('button', 'navbtn' + (S.admPanel === id ? ' active' : ''), label)
    b.onclick = () => { S.admPanel = id; viewAdmin() }
    nav.append(b)
  }
  host.append(nav, body)
  $('#view').innerHTML = ''; $('#view').append(host)
  if (!S.admin) {
    body.append(el('h3', null, 'Admin sign-in required'))
    body.append(el('p', 'hint', 'This dashboard holds the Jira token and the shared KPI, label and holiday catalogs, so it is the one enforced boundary in v1. Sign in to edit.'))
    const b = el('button', 'tb primary', 'Sign in'); b.onclick = adminLogin
    body.append(b)
    body.append(el('div', 'note warn', 'In this demo the password is whatever you set during install — the installer used "correct-horse-battery-staple".'))
    return
  }
  await admPanel(body)
}

function adminLogin() {
  modal((m, close) => {
    m.append(el('h3', null, 'Admin sign-in'))
    const pw = el('input'); pw.type = 'password'; pw.placeholder = 'Admin password'
    m.append(pw)
    const note = el('div', 'note warn', 'Separate from the identity cookie, and short-lived — 1h idle.')
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Sign in')
    const submit = async () => {
      try { await api('/api/admin/login', { method: 'POST', body: { password: pw.value } }); close(); S.admin = true; toast('Signed in'); viewAdmin() }
      catch (e) { note.className = 'note err'; note.textContent = e.message }
    }
    pw.onkeydown = (e) => { if (e.key === 'Enter') submit() }
    y.onclick = submit
    a.append(c, y); m.append(a)
  })
}

async function admPanel(body) {
  const H = (t, hint) => { body.append(el('h3', null, t)); if (hint) body.append(el('p', 'hint', hint)) }

  if (S.admPanel === 'jira') {
    H('Jira connection', 'One service PAT performs every Jira call. Verified before saving, encrypted at rest, returned by no route at any role.')
    const c = await api('/api/admin/jira-connection')
    const tbl = el('table', 'list'); tbl.innerHTML = '<tbody></tbody>'
    for (const [k, v] of [['Status', c.configured ? 'connected' : 'not connected (demo)'], ['Base URL', c.baseUrl ?? '—'],
      ['Jira version', c.jiraVersion ?? '—'], ['Account', c.jiraDisplayName ?? '—'],
      ['Token fingerprint', c.fingerprint ?? '—'], ['Expires in', c.daysToExpiry != null ? c.daysToExpiry + ' days' : '—'],
      ['Unresolved ids', String(c.unresolvedPlaceholders.length)]]) {
      const tr = el('tr'); tr.append(el('td', null, k), el('td', 'mono', v)); tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    const row = el('div', 'inline')
    const url = el('input'); url.placeholder = 'https://jira.corp.example.com'; url.value = c.baseUrl ?? ''
    const tok = el('input'); tok.type = 'password'; tok.placeholder = 'Personal Access Token'
    const save = el('button', 'tb primary', 'Verify & save')
    save.onclick = async () => {
      await guard(() => api('/api/admin/jira-connection', { method: 'PUT', body: { baseUrl: url.value.trim(), token: tok.value.trim() } }),
        (r) => `Connected as ${r.jiraDisplayName} · Jira ${r.jiraVersion}`)
      viewAdmin()
    }
    const test = el('button', 'tb', 'Test connection')
    test.onclick = () => guard(() => api('/api/admin/jira-connection/test', { method: 'POST', body: {} }), (r) => `OK — ${r.jiraDisplayName} · Jira ${r.jiraVersion}`)
    row.append(url, tok, save, test); body.append(row)
    if (c.unresolvedPlaceholders.length) {
      body.append(el('div', 'note warn', `${c.unresolvedPlaceholders.length} instance ids are still placeholders: ${c.unresolvedPlaceholders.slice(0, 8).join(', ')}${c.unresolvedPlaceholders.length > 8 ? '…' : ''}. Run \`npm run jira:doctor -- --write\`.`))
    }
    if (c.rotations?.length) {
      body.append(el('h3', null, 'Rotation history'))
      const t2 = el('table', 'list'); t2.innerHTML = '<thead><tr><th>When</th><th>Account</th><th>Old → new fingerprint</th><th>Note</th></tr></thead><tbody></tbody>'
      for (const r of c.rotations) {
        const tr = el('tr')
        tr.append(el('td', 'mono', new Date(r.at).toLocaleString()), el('td', null, r.jira_name ?? '—'),
          el('td', 'mono', `${r.old_fingerprint ?? '—'} → ${r.new_fingerprint}`), el('td', null, r.note ?? ''))
        t2.querySelector('tbody').append(tr)
      }
      body.append(t2)
    }
    return
  }

  if (S.admPanel === 'kpis') {
    H('KPIs', 'A KPI in use is never hard-deleted — archive, reassign, or explicitly clear, with the usage count shown first.')
    const kpis = await api('/api/admin/kpis')
    const tbl = el('table', 'list')
    tbl.innerHTML = '<thead><tr><th>Label</th><th>Key</th><th>Used by</th><th>State</th><th></th></tr></thead><tbody></tbody>'
    for (const k of kpis) {
      const usage = await api(`/api/admin/kpis/${k.id}/usage`).catch(() => ({ count: 0 }))
      const tr = el('tr')
      tr.append(el('td', null, k.label), el('td', 'mono', k.key), el('td', null, String(usage.count)),
        el('td', null, k.archived_at ? 'archived' : 'active'), el('td', null))
      const del = el('button', 'tb', 'Delete'); del.style.padding = '1px 7px'
      del.onclick = () => kpiDeleteModal(k, usage.count, kpis)
      tr.lastChild.append(del)
      tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    const row = el('div', 'inline')
    const inp = el('input'); inp.placeholder = 'New KPI label, e.g. Crash-free sessions > 99.5%'; inp.style.minWidth = '330px'
    const add = el('button', 'tb primary', '+ Add KPI')
    const submit = async () => {
      if (!inp.value.trim()) return
      await guard(() => api('/api/admin/kpis', { method: 'POST', body: { label: inp.value.trim() } }), 'KPI added')
      S.boot = await api('/api/app/bootstrap'); viewAdmin()
    }
    inp.onkeydown = (e) => { if (e.key === 'Enter') submit() }
    add.onclick = submit
    row.append(inp, add); body.append(row)
    return
  }

  if (S.admPanel === 'labels') {
    H('Labels', 'Every label picker reads from this catalog. Jira has no label registry, so deleting here does not remove the label from Jira issues.')
    const labels = await api('/api/admin/labels')
    const tbl = el('table', 'list')
    tbl.innerHTML = '<thead><tr><th>Label</th><th>Kind</th><th></th></tr></thead><tbody></tbody>'
    for (const l of labels) {
      const tr = el('tr')
      const c1 = el('td'); c1.append(labChip(l.name)); tr.append(c1)
      tr.append(el('td', null, l.is_system ? 'system — undeletable' : 'custom'), el('td', null))
      if (!l.is_system) {
        const del = el('button', 'tb', 'Delete'); del.style.padding = '1px 7px'
        del.onclick = () => labelDeleteModal(l)
        tr.lastChild.append(del)
      }
      tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    const row = el('div', 'inline')
    const inp = el('input'); inp.placeholder = 'new-label (no spaces)'
    const add = el('button', 'tb primary', '+ Add label')
    const submit = async () => {
      if (!inp.value.trim()) return
      try {
        await api('/api/admin/labels', { method: 'POST', body: { name: inp.value.trim() } })
        toast('Label added'); S.boot = await api('/api/app/bootstrap'); viewAdmin()
      } catch (e) {
        if (e.payload?.suggestion) {
          const s = e.payload.suggestion
          modal((m, close) => {
            m.append(el('h3', null, 'Spaces are not allowed'))
            m.append(el('div', 'step', e.message))
            const a = el('div', 'acts'); const c = el('button', 'tb', 'Cancel'); c.onclick = close
            const y = el('button', 'tb primary', `Use "${s}"`)
            y.onclick = async () => { close(); await guard(() => api('/api/admin/labels', { method: 'POST', body: { name: s } }), 'Label added'); S.boot = await api('/api/app/bootstrap'); viewAdmin() }
            a.append(c, y); m.append(a)
          })
        } else toast(e.message, 'err', 6000)
      }
    }
    inp.onkeydown = (e) => { if (e.key === 'Enter') submit() }
    add.onclick = submit
    row.append(inp, add); body.append(row)

    body.append(el('h3', null, 'Bulk add'))
    body.append(el('p', 'hint', 'Paste many at once — separated by spaces, commas or new lines. Useful for month labels like JAN-2027 FEB-2027, or team and release tags.'))
    const ta = el('textarea')
    ta.style.cssText = 'width:100%;min-height:80px;font:12px var(--mono);padding:7px 9px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg)'
    ta.placeholder = 'JAN-2027 FEB-2027 MAR-2027 APR-2027'
    body.append(ta)
    const brow = el('div', 'inline')
    const months = el('button', 'tb', 'Fill 12 months of 2027')
    months.onclick = () => {
      const M = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
      ta.value = M.map((x) => `${x}-2027`).join(' ')
    }
    const bulk = el('button', 'tb primary', '+ Add all')
    bulk.onclick = async () => {
      if (!ta.value.trim()) return toast('Nothing to add.', 'err')
      const r = await guard(() => api('/api/admin/labels/bulk', { method: 'POST', body: { names: ta.value } }), null)
      const skipped = r.skipped.length ? ` · skipped ${r.skipped.map((x) => `${x.name} (${x.why})`).join(', ')}` : ''
      toast(`Added ${r.added.length} label${r.added.length === 1 ? '' : 's'}${skipped}`, r.added.length ? 'ok' : 'warn', 6500)
      S.boot = await api('/api/app/bootstrap'); viewAdmin()
    }
    brow.append(months, bulk); body.append(brow)
    return
  }

  if (S.admPanel === 'fields') {
    H('Custom fields', 'Add your own columns — a latency number, an environment picker, a release date. They appear in the grid immediately and are stored per row.')
    const fields = await api('/api/admin/fields')
    const tbl = el('table', 'list')
    tbl.innerHTML = '<thead><tr><th>Label</th><th>Key</th><th>Kind</th><th>Jira field</th><th>Shown</th><th></th></tr></thead><tbody></tbody>'
    for (const f of fields) {
      const tr = el('tr')
      tr.append(el('td', null, f.label), el('td', 'mono', f.key), el('td', null, f.kind),
        el('td', 'mono', f.jira_field_id ?? 'local-only'))
      const vis = el('td'); const cb = el('input'); cb.type = 'checkbox'; cb.checked = !f.hidden
      cb.onchange = async () => { await guard(() => api(`/api/admin/fields/${f.id}`, { method: 'PATCH', body: { hidden: !cb.checked } }), null); S.boot = await api('/api/app/bootstrap'); viewAdmin() }
      vis.append(cb); tr.append(vis)
      const act = el('td'); const del = el('button', 'tb', 'Delete'); del.style.padding = '1px 7px'
      del.onclick = async () => {
        try {
          const r = await api(`/api/admin/fields/${f.id}`, { method: 'DELETE' })
          toast(`Column removed${r.clearedCells ? ` · ${r.clearedCells} cell values dropped` : ''}`)
          S.boot = await api('/api/app/bootstrap'); viewAdmin()
        } catch (e) { toast(e.message, 'err', 6000) }
      }
      act.append(del); tr.append(act)
      tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    body.append(el('h3', null, 'Add a column'))
    const lbl = el('input'); lbl.placeholder = 'e.g. P99 latency (ms)'
    const kind = el('select')
    for (const [v, t] of [['number', 'Number'], ['text', 'Text'], ['longtext', 'Long text'], ['date', 'Date'],
      ['select', 'Single select'], ['multiselect', 'Multi select'], ['user', 'User'], ['url', 'URL'],
      ['checkbox', 'Checkbox'], ['duration', 'Duration']]) { const o = el('option', null, t); o.value = v; kind.append(o) }
    const opts = el('input'); opts.placeholder = 'Options, comma separated (select kinds only)'
    const add = el('button', 'tb primary', '+ Add column')
    add.onclick = async () => {
      if (!lbl.value.trim()) return toast('Give the column a name.', 'err')
      await guard(() => api('/api/admin/fields', {
        method: 'POST',
        body: { label: lbl.value.trim(), kind: kind.value, options: opts.value.split(',').map((x) => x.trim()).filter(Boolean) },
      }), 'Column added — it is in the grid now')
      S.boot = await api('/api/app/bootstrap'); viewAdmin()
    }
    const r1 = el('div', 'inline'); lbl.style.minWidth = '230px'; r1.append(lbl, kind, opts, add)
    body.append(r1)
    return
  }

  if (S.admPanel === 'colors') {
    H('Stage colours', 'One palette, used in the grid, both boards, the Gantt and the exports.')
    for (const s of STAGES) {
      const r = el('div', 'inline'); r.append(stageChip(s, false, false)); r.append(el('span', 'mono', `--s-${s}-bg / -fg / -br`))
      body.append(r)
    }
    const r = el('div', 'inline'); r.append(stageChip('in_progress', true, false))
    r.append(el('span', null, 'Blocked shows in red with the underlying stage kept as secondary text'))
    body.append(r)
    body.append(el('div', 'note ok', 'Every pair meets WCAG AA in light and dark; a contrast check refuses an unreadable pair rather than warning.'))
    return
  }

  if (S.admPanel === 'people') {
    H('People', 'Add your team. Each person maps to a Jira username, which is what makes the Owner, Co-owner and Reviewer pickers and the board owner filter work.')
    const people = await api('/api/admin/people')
    const tbl = el('table', 'list')
    tbl.innerHTML = '<thead><tr><th>Display name</th><th>App username</th><th>Jira username</th><th>Role</th><th>Active</th><th></th></tr></thead><tbody></tbody>'
    for (const p of people) {
      const tr = el('tr')
      const nameTd = el('td'); const nameIn = el('input'); nameIn.value = p.display_name ?? ''
      nameIn.style.width = '150px'
      nameIn.onchange = async () => { await guard(() => api(`/api/admin/people/${p.id}`, { method: 'PATCH', body: { displayName: nameIn.value } }), 'Saved'); S.boot = await api('/api/app/bootstrap') }
      nameTd.append(nameIn); tr.append(nameTd)
      tr.append(el('td', 'mono', p.username))
      const jTd = el('td'); const jIn = el('input'); jIn.value = p.jira_name ?? ''; jIn.style.width = '130px'
      jIn.placeholder = 'jira username'
      jIn.onchange = async () => { await guard(() => api(`/api/admin/people/${p.id}`, { method: 'PATCH', body: { jiraName: jIn.value } }), 'Saved') }
      jTd.append(jIn); tr.append(jTd)
      const rTd = el('td'); const rSel = el('select')
      for (const v of ['member', 'admin']) { const o = el('option', null, v); o.value = v; if (p.app_role === v) o.selected = true; rSel.append(o) }
      rSel.onchange = async () => { await guard(() => api(`/api/admin/people/${p.id}`, { method: 'PATCH', body: { role: rSel.value } }), 'Role updated') }
      rTd.append(rSel); tr.append(rTd)
      const aTd = el('td'); const aCb = el('input'); aCb.type = 'checkbox'; aCb.checked = !!p.active
      aCb.onchange = async () => { await guard(() => api(`/api/admin/people/${p.id}`, { method: 'PATCH', body: { active: aCb.checked } }), aCb.checked ? 'Active' : 'Deactivated'); S.boot = await api('/api/app/bootstrap') }
      aTd.append(aCb); tr.append(aTd)
      const dTd = el('td'); const del = el('button', 'tb', 'Deactivate'); del.style.padding = '1px 7px'
      del.onclick = async () => {
        const r = await guard(() => api(`/api/admin/people/${p.id}`, { method: 'DELETE' }), null)
        toast(r.note ?? 'Deactivated'); S.boot = await api('/api/app/bootstrap'); viewAdmin()
      }
      dTd.append(del); tr.append(dTd)
      tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    body.append(el('h3', null, 'Add a person'))
    const nm = el('input'); nm.placeholder = 'Display name, e.g. S. Iyer'
    const jn = el('input'); jn.placeholder = 'Jira username (optional)'
    const role = el('select'); for (const v of ['member', 'admin']) { const o = el('option', null, v); o.value = v; role.append(o) }
    const add = el('button', 'tb primary', '+ Add person')
    const submit = async () => {
      if (!nm.value.trim()) return toast('Give a display name.', 'err')
      await guard(() => api('/api/admin/people', { method: 'POST', body: { displayName: nm.value.trim(), jiraName: jn.value.trim() || undefined, role: role.value } }), 'Person added')
      S.boot = await api('/api/app/bootstrap'); viewAdmin()
    }
    nm.onkeydown = (e) => { if (e.key === 'Enter') submit() }
    add.onclick = submit
    const row = el('div', 'inline'); row.append(nm, jn, role, add); body.append(row)
    body.append(el('div', 'note warn', 'Deactivating keeps existing Owner and Reviewer references intact — they are never silently dropped.'))
    return
  }

  if (S.admPanel === 'calendar') {
    H('Calendar & holidays', 'Weekends are non-working by default, so a 5-day task starting Friday ends Thursday rather than swallowing the weekend.')
    const cals = await api('/api/admin/calendars')
    for (const cal of cals) {
      body.append(el('h3', null, cal.name))
      const wk = el('div', 'inline'); wk.append(el('span', null, 'Working week:'))
      const days = JSON.parse(cal.working_days)
      for (const [i, dn] of ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].entries()) {
        const l = el('label'); l.style.cssText = 'display:inline-flex;gap:4px;align-items:center;margin:0'
        const c = el('input'); c.type = 'checkbox'; c.checked = days.includes(i + 1); c.disabled = true
        l.append(c, el('span', null, dn)); wk.append(l)
      }
      body.append(wk)
      const tbl = el('table', 'list')
      tbl.innerHTML = '<thead><tr><th>Date</th><th>Label</th><th>Kind</th><th></th></tr></thead><tbody></tbody>'
      for (const ex of cal.exceptions) {
        const tr = el('tr')
        tr.append(el('td', 'mono', ex.date), el('td', null, ex.label ?? ''), el('td', null, ex.working ? 'working weekend' : 'holiday'), el('td', null))
        const del = el('button', 'tb', '✕'); del.style.padding = '0 6px'
        del.onclick = async () => { await guard(() => api(`/api/admin/calendars/${cal.id}/holidays/${ex.date}`, { method: 'DELETE' }), 'Removed'); viewAdmin() }
        tr.lastChild.append(del)
        tbl.querySelector('tbody').append(tr)
      }
      if (!cal.exceptions.length) tbl.querySelector('tbody').append(el('tr')).append(el('td', null, 'none'))
      body.append(tbl)
      const row = el('div', 'inline')
      const from = el('input'); from.type = 'date'
      const to = el('input'); to.type = 'date'
      const lab = el('input'); lab.placeholder = 'Label, e.g. Holi'
      const working = el('label'); working.style.cssText = 'display:inline-flex;gap:5px;align-items:center;margin:0'
      const wcb = el('input'); wcb.type = 'checkbox'
      working.append(wcb, el('span', null, 'working weekend'))
      const add = el('button', 'tb primary', '+ Add')
      add.onclick = async () => {
        if (!from.value) return toast('Pick a date.', 'err')
        const r = await guard(() => api(`/api/admin/calendars/${cal.id}/holidays`, {
          method: 'POST', body: { date: from.value, endDate: to.value || undefined, label: lab.value || undefined, working: wcb.checked },
        }), null)
        const sch = await api('/api/schedule/recompute', { method: 'POST' })
        toast(`${r.added} date(s) added · ${sch.updated} rows rescheduled — a calendar change is a scheduling change.`, 'warn', 6500)
        viewAdmin()
      }
      row.append(el('span', null, 'from'), from, el('span', null, 'to'), to, lab, working, add)
      body.append(row)
      body.append(el('div', 'note warn', 'Adding a holiday shifts every auto-scheduled row that spans it — the row count is reported after saving.'))
    }
    return
  }

  if (S.admPanel === 'health') {
    H('Health & audit', 'Connection, outbox, counts and the audit trail.')
    const h = await api('/api/admin/health')
    const tbl = el('table', 'list'); tbl.innerHTML = '<tbody></tbody>'
    for (const [k, v] of [['Jira', h.jira.configured ? 'connected' : 'not connected'], ['Schema', 'v' + h.schemaVersion],
      ['Workbooks', String(h.counts.workbooks)], ['Sheets', String(h.counts.sheets)], ['Rows', String(h.counts.rows)],
      ['KPIs', String(h.counts.kpis)], ['Labels', String(h.counts.labels)], ['Unresolved ids', String(h.unresolvedPlaceholders.length)]]) {
      const tr = el('tr'); tr.append(el('td', null, k), el('td', 'mono', v)); tbl.querySelector('tbody').append(tr)
    }
    body.append(tbl)
    body.append(el('h3', null, 'Recent Jira calls'))
    const t2 = el('table', 'list')
    t2.innerHTML = '<thead><tr><th>Method</th><th>Path</th><th>Status</th><th>When</th></tr></thead><tbody></tbody>'
    for (const c of h.recentJiraCalls.slice(0, 12)) {
      const tr = el('tr')
      tr.append(el('td', 'mono', c.http_method), el('td', 'mono', c.http_path), el('td', 'mono', String(c.http_status)),
        el('td', 'mono', c.started_at ? new Date(c.started_at).toLocaleTimeString() : ''))
      t2.querySelector('tbody').append(tr)
    }
    if (!h.recentJiraCalls.length) body.append(el('div', 'note warn', 'No Jira calls yet — demo mode makes none.'))
    else body.append(t2)
    const aud = await api('/api/admin/audit')
    body.append(el('h3', null, `Audit log (${aud.length})`))
    const t3 = el('table', 'list')
    t3.innerHTML = '<thead><tr><th>When</th><th>Action</th><th>Object</th></tr></thead><tbody></tbody>'
    for (const a of aud.slice(0, 20)) {
      const tr = el('tr')
      tr.append(el('td', 'mono', new Date(a.at).toLocaleString()), el('td', 'mono', a.action), el('td', 'mono', `${a.object_type} ${a.object_id}`))
      t3.querySelector('tbody').append(tr)
    }
    body.append(aud.length ? t3 : el('div', 'note warn', 'Nothing audited yet.'))
    return
  }
}

function kpiDeleteModal(k, count, all) {
  modal((m, close) => {
    m.append(el('h3', null, `Delete KPI "${k.label}"?`))
    m.append(el('div', 'step', count ? `${count} row${count > 1 ? 's' : ''} currently carry it.` : 'Not in use — safe to remove outright.'))
    let replacement = null
    const opts = [
      ['archive', 'Archive', 'Hides it from pickers, keeps it on existing rows. Reversible.'],
      ['reassign', 'Reassign then delete', 'Move affected rows to a replacement KPI, then remove this one.'],
      ['clear', 'Delete and clear', `Strip it from ${count} row${count === 1 ? '' : 's'}. Irreversible.`],
    ]
    const sel = el('select')
    for (const o of all.filter((x) => x.id !== k.id)) { const op = el('option', null, o.label); op.value = o.id; sel.append(op) }
    for (const [mode, label, note] of opts) {
      const b = el('button', 'tb'); b.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0'
      b.append(el('div', null, label)); b.append(el('div', 'hint', note))
      b.onclick = async () => {
        if (mode === 'reassign') {
          replacement = Number(sel.value)
          if (!replacement) return toast('Pick a replacement KPI.', 'err')
        }
        close()
        await guard(() => api(`/api/admin/kpis/${k.id}`, { method: 'DELETE', body: { mode, replacementId: replacement } }), `KPI ${mode === 'archive' ? 'archived' : 'deleted'}`)
        S.boot = await api('/api/app/bootstrap'); viewAdmin()
      }
      m.append(b)
      if (mode === 'reassign') { const w = el('div', 'inline'); w.append(el('span', null, 'replace with'), sel); m.append(w) }
    }
    const a = el('div', 'acts'); const c = el('button', 'tb', 'Cancel'); c.onclick = close; a.append(c); m.append(a)
  })
}

function labelDeleteModal(l) {
  modal((m, close) => {
    m.append(el('h3', null, `Delete label "${l.name}"?`))
    m.append(el('div', 'note warn', 'Jira has no label registry. Removing it here does not remove it from Jira issues that already carry it.'))
    for (const [mode, label, note] of [
      ['catalog_only', 'Remove from catalog only', 'Stops being offered in pickers. Stays on its Jira issues.'],
      ['also_jira', 'Also remove from Jira issues', 'A real bulk write, previewed and confirmed by count, run through the outbox.'],
    ]) {
      const b = el('button', 'tb'); b.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0'
      b.append(el('div', null, label)); b.append(el('div', 'hint', note))
      b.onclick = async () => {
        close()
        const r = await guard(() => api(`/api/admin/labels/${l.id}`, { method: 'DELETE', body: { mode } }), null)
        toast(r.note ?? 'Deleted')
        S.boot = await api('/api/app/bootstrap'); viewAdmin()
      }
      m.append(b)
    }
    const a = el('div', 'acts'); const c = el('button', 'tb', 'Cancel'); c.onclick = close; a.append(c); m.append(a)
  })
}

$('#addsheet').onclick = () => modal((m, close) => {
  m.append(el('h3', null, 'New epic'))
  m.append(el('div', 'step', 'Creates a sheet and its epic row. Give an existing Jira key to link it, or leave blank to create locally.'))
  const nm = el('input'); nm.placeholder = 'Epic name, e.g. Search relevance'
  const key = el('input'); key.placeholder = 'PROJ-123 (optional)'
  m.append(el('label', null, 'Name'), nm, el('label', null, 'Existing Jira epic key'), key)
  const a = el('div', 'acts')
  const c = el('button', 'tb', 'Cancel'); c.onclick = close
  const y = el('button', 'tb primary', 'Create')
  y.onclick = async () => {
    if (!nm.value.trim()) return toast('Give it a name.', 'err')
    close()
    const r = await guard(() => api('/api/sheets', { method: 'POST', body: { name: nm.value.trim(), epicKey: key.value.trim() || undefined } }), 'Epic created')
    S.sheetId = r.sheetId
    await reload()
  }
  a.append(c, y); m.append(a)
})

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    const f = $('#railhdr input')
    if (f) { e.preventDefault(); f.focus(); f.select() }
  }
})

boot().catch((e) => { $('#view').innerHTML = `<div class="empty">${esc(e.message)}</div>` })
