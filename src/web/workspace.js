/* JiraSheets workspace — SPEC §8. Every control here performs a real mutation. */

const $ = (s, r = document) => r.querySelector(s)
const el = (t, cls, txt) => { const n = document.createElement(t); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    cache: 'no-store',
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

/**
 * Duration entry — every form works: "5" or "5d" (working days), "3ed"
 * (elapsed days), "12h" (hours), and combined "1d4h" / "1d 4h" (folded into
 * hours at the admin working-day length). Returns {value, unit} or null.
 */
function parseDuration(text) {
  const t = String(text ?? '').trim().toLowerCase()
  if (!t) return null
  let m = t.match(/^(\d+(?:\.\d+)?)\s*d\s*(\d+(?:\.\d+)?)\s*h$/)   // 1d4h
  if (m) {
    const hpd = S.boot?.hoursPerDay ?? 8
    return { value: Number(m[1]) * hpd + Number(m[2]), unit: 'h' }
  }
  m = t.match(/^(\d+(?:\.\d+)?)\s*(h|ed|d)?$/)
  if (!m) return null
  return { value: Number(m[1]), unit: m[2] === 'h' ? 'h' : m[2] === 'ed' ? 'ed' : 'd' }
}
const durText = (value, unit) => value == null ? '—' : `${value}${unit === 'h' ? 'h' : unit === 'ed' ? 'ed' : 'd'}`
const STAGE_ICON = { to_start: '○', in_progress: '◐', done: '✔', testing_pending: '⧗', testing_done: '⧗✔', automation_done: '⚙✔' }
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low', 'Lowest']
const PRI_ICON = { Highest: '⇑', High: '↑', Medium: '≡', Low: '↓', Lowest: '⇓' }
const LINK_TYPES = [['commit', 'GitHub commit'], ['pr', 'GitHub PR'], ['gerrit', 'Gerrit change'], ['design', 'Design doc'], ['test', 'Test report'], ['other', 'Other']]
const DEP_TYPES = [['FS', 'Finish → Start'], ['SS', 'Start → Start'], ['FF', 'Finish → Finish'], ['SF', 'Start → Finish']]

/**
 * Filters belong to one epic. The sheet, Kanban, and Gantt of that epic keep
 * the same labels, owners, and features. Removing a filter clears the stored
 * copy, so coming back does not apply it again. A different epic has its own
 * filter. Commit, pinned, git, and admin stay separate.
 */
const FILTER_KEY = 'chia.filters.v2'
const filterBags = new Map()
let activeScope = null
let boundScope = null

function freshBag() {
  return {
    labels: new Set(), owners: new Set(), kpis: new Set(), commit: new Set(),
    feats: new Set(), epicRows: new Set(), epicRowAll: false,
  }
}
function bagFrom(raw) {
  const commit = (raw?.commit ?? []).filter((x) => ['committed', 'deferred', 'blank'].includes(x))
  return {
    labels: new Set(raw?.labels ?? []),
    owners: new Set(raw?.owners ?? []),
    kpis: new Set(raw?.kpis ?? []),
    commit: new Set(commit),
    feats: new Set((raw?.feats ?? []).filter((n) => n === -1 || (Number.isInteger(n) && n > 0))),
    epicRows: new Set((raw?.epicRows ?? []).filter((n) => Number.isInteger(n) && n > 0)),
    epicRowAll: !!raw?.epicRowAll,
  }
}
function epicScopeId() {
  return S.pinEpic || S.boardEpicId || S.focusEpicId || 0
}
function scopeKey() {
  if (S.view === 'commit' || S.view === 'pinned' || S.view === 'git' || S.view === 'admin') return S.view
  return `epic:${epicScopeId()}`
}
function writeFilters() {
  try {
    const boards = {}
    for (const [key, bag] of filterBags) {
      // Old per-view copies are not a filter. Writing them back is how a
      // removed label got applied again while the control stayed empty.
      if (/^(kanban|gantt|sheet):/.test(key)) continue
      boards[key] = {
        labels: [...bag.labels], owners: [...bag.owners], kpis: [...bag.kpis], commit: [...bag.commit],
        feats: [...bag.feats], epicRows: [...bag.epicRows], epicRowAll: bag.epicRowAll,
      }
    }
    localStorage.setItem(FILTER_KEY, JSON.stringify({ v: 2, boards }))
  } catch { /* storage full or blocked — filters stay for this session */ }
}
function storedBag(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_KEY) || 'null')
    const raw = saved?.boards?.[key]
    return raw ? bagFrom(raw) : null
  } catch { return null }
}
function cloneBag(bag) {
  return {
    labels: new Set(bag?.labels ?? []),
    owners: new Set(bag?.owners ?? []),
    kpis: new Set(bag?.kpis ?? []),
    commit: new Set(bag?.commit ?? []),
    feats: new Set(bag?.feats ?? []),
    epicRows: new Set(bag?.epicRows ?? []),
    epicRowAll: !!bag?.epicRowAll,
  }
}
function liveBag() {
  return {
    labels: S.filters.labels, owners: S.filters.owners, kpis: S.filters.kpis, commit: S.filters.commit,
    feats: S.featSel, epicRows: S.epicRowSel, epicRowAll: !!S.epicRowAll,
  }
}
function chipCount(bag) {
  if (!bag) return 0
  return (bag.labels?.size ?? 0) + (bag.owners?.size ?? 0) + (bag.kpis?.size ?? 0) + (bag.commit?.size ?? 0) + (bag.feats?.size ?? 0)
}
/** Drop per-view copies so a filter the user removed cannot be applied again later. */
function forgetLegacy(epicId) {
  const id = Number(epicId)
  if (!id) return
  for (const view of ['kanban', 'gantt', 'sheet']) filterBags.delete(`${view}:${id}`)
}
function savedBag(key) {
  return filterBags.get(key) || storedBag(key) || null
}
function persistActive() {
  if (!activeScope || boundScope !== activeScope) return
  const next = cloneBag(liveBag())
  filterBags.set(activeScope, next)
  const m = /^epic:(\d+)$/.exec(activeScope)
  if (m) forgetLegacy(m[1])
  writeFilters()
}
/** Write the selection the user just made, including a clear, before the next view change. */
function rememberFilters() {
  // Save onto the epic now on screen. Writing into the previous epic's bag
  // is what made the Epic dropdown jump to a different epic on the next visit.
  const key = scopeKey()
  activeScope = key
  boundScope = key
  const next = cloneBag(liveBag())
  filterBags.set(key, next)
  const m = /^epic:(\d+)$/.exec(key)
  if (m) forgetLegacy(m[1])
  writeFilters()
}
/** One epic stays on screen. All epics is kept until the user clears it. */
function keepEpicOnScreen(bag, key, pin) {
  if (bag.epicRowAll) return bag
  const m = /^epic:(\d+)$/.exec(key)
  if (!m) return bag
  const id = pin || Number(m[1])
  if (!id) return bag
  const ids = [...(bag.epicRows ?? [])]
  if (ids.length === 1 && ids[0] === id) return bag
  bag.epicRows = new Set([id])
  bag.epicRowAll = false
  return bag
}
/** The epic the user just clicked is the board we load. Labels stay on that epic. */
function applyPinnedEpic() {
  const id = S.pinEpic
  if (!id) return
  S.pinEpic = null
  S.boardEpicId = id
  S.focusEpicId = id
}
function bindFilterBag(key, bag) {
  filterBags.set(key, bag)
  S.filters = { labels: bag.labels, owners: bag.owners, kpis: bag.kpis, commit: bag.commit }
  S.featSel = bag.feats
  S.epicRowSel = bag.epicRows
  S.epicRowAll = bag.epicRowAll
  activeScope = key
  boundScope = key
}
/**
 * Save the epic we are leaving, then load the filter for the epic now on screen.
 * A stale paint returns without writing either bag.
 */
function useBoardScope(seq) {
  if (seq != null && seq !== S.paintSeq) return
  const pin = S.pinEpic
  const keepAll = S.epicRowAll
  // Save the epic we are leaving before the pin replaces the dropdown.
  if (pin && activeScope && activeScope !== `epic:${pin}` && boundScope === activeScope) persistActive()
  if (pin) {
    applyPinnedEpic()
    if (!keepAll) {
      S.epicRowAll = false
      S.epicRowSel = new Set([pin])
    }
  }
  const key = scopeKey()
  if (!pin && activeScope && activeScope !== key) persistActive()
  const saved = savedBag(key)
  // Already on this epic: the controls are the filter. A removed label stays
  // off, even if an older copy is still sitting in storage.
  if (key === activeScope && boundScope === key) {
    let epicFixed = false
    if (keepAll) {
      S.epicRowAll = true
      S.epicRowSel = new Set()
    } else {
      const m = /^epic:(\d+)$/.exec(key)
      const id = pin || (m ? Number(m[1]) : 0)
      const ids = [...S.epicRowSel]
      if (id && (S.epicRowAll || ids.length !== 1 || ids[0] !== id)) {
        S.epicRowAll = false
        S.epicRowSel = new Set([id])
        epicFixed = true
      }
    }
    // Controls win. A clear must replace the stored copy, or the next visit
    // filters the cards with a selection the buttons no longer show.
    if (keepAll || epicFixed || chipCount(liveBag()) < chipCount(saved)) rememberFilters()
    return
  }
  const bag = keepEpicOnScreen(cloneBag(saved || freshBag()), key, pin)
  if (keepAll || bag.epicRowAll) {
    bag.epicRowAll = true
    bag.epicRows = new Set()
  }
  bindFilterBag(key, bag)
  if (keepAll || bag.epicRowAll) rememberFilters()
  const m = /^epic:(\d+)$/.exec(key)
  if (m) {
    forgetLegacy(m[1])
    writeFilters()
  }
}
function restoreFilters() {
  try {
    const raw = localStorage.getItem(FILTER_KEY)
    if (!raw) return
    const saved = JSON.parse(raw)
    const boards = saved?.boards
    if (!boards || typeof boards !== 'object') return
    for (const [key, bag] of Object.entries(boards)) {
      if (/^(kanban|gantt|sheet):/.test(key)) continue
      filterBags.set(key, bagFrom(bag))
    }
    writeFilters()
  } catch { /* corrupt state is worth less than a clean start */ }
}
function rowsInScope() {
  const rows = S.sheetRows[S.sheetId] ?? S.rows ?? []
  const epicId = S.view === 'sheet' ? S.focusEpicId : (S.boardEpicId || S.focusEpicId)
  if (!epicId) return rows
  return rows.filter((r) => r.id === epicId || epicUnder(r, epicId, rows))
}

const S = {
  boot: null, view: 'sheet', sheetId: null, focusEpicId: null, boardEpicId: null, treeLoaded: new Set(), sheetRows: {}, rows: [], collapsed: new Set(), paintSeq: 0,
  ganttColor: 'feat', ganttZoom: 'week',   // colour follows scope: per FEAT in one epic, per EPIC in the rollup
  showDeps: true, ganttKanbanOnly: false,
  filters: { labels: new Set(), owners: new Set(), kpis: new Set(), commit: new Set() },
  epicSel: new Set(), featSel: new Set(), epicRowSel: new Set(), epicRowAll: false, admPanel: 'jira', admin: false, sheetFilter: '',
  storyCollapsed: localStorage.getItem('storyCollapsed') !== '0',
  dashCollapsed: localStorage.getItem('dashCollapsed') !== '0',
  epicDashCollapsed: localStorage.getItem('epicDashCollapsed') !== '0',
  railCollapsed: localStorage.getItem('js.rail') === '0' ? false : localStorage.getItem('js.rail') === '1',
}

/* ---------- chips ---------- */
function stageChip(stage, blocked, gateLocked, statusName) {
  const s = stage ?? 'to_start'
  const n = el('span', 'stage')
  if (blocked) {
    // Blocked reads as Blocked, in red, with the underlying stage kept as
    // secondary text so "blocked while in progress" is still visible.
    n.style.background = 'var(--blocked-bg)'
    n.style.color = 'var(--blocked-fg)'
    n.style.borderColor = 'var(--blocked-br)'
    n.append(el('span', null, '⛔'), el('span', null, 'Blocked'))
    const sub = el('span', null, `· ${jiraStatusLabel(s, statusName)}`)
    sub.style.opacity = '0.75'
    n.append(sub)
  } else {
    n.style.background = `var(--s-${s}-bg)`; n.style.color = `var(--s-${s}-fg)`
    n.style.borderColor = `var(--s-${s}-br, var(--border))`
    n.append(el('span', null, STAGE_ICON[s] ?? '○'), el('span', null, jiraStatusLabel(s, statusName)))
  }
  if (gateLocked) { const l = el('span', 'lock', '🔒'); l.title = 'Close gate: needs a Gerrit or design link'; n.append(l) }
  return n
}
function jiraStatusLabel(stage, statusName) {
  const name = (statusName ?? '').trim()
  const fromPipeline = {
    'to start': 'Open', 'in progress': 'In Progress', done: 'Resolved',
    'testing pending': 'Need Info', 'testing done': 'Resolved', 'automation done': 'Resolved',
  }
  if (name && fromPipeline[name.toLowerCase()]) return fromPipeline[name.toLowerCase()]
  if (name) return name
  return fromPipeline[(stage ?? '').replace(/_/g, ' ')] ?? STAGE_LABEL[stage] ?? 'Open'
}
function stageForStatus(name) {
  const n = (name ?? '').trim().toLowerCase()
  if (['reopened', 'open', 'to do', 'backlog', 'new', 'parking lot'].includes(n)) return 'to_start'
  if (['need info', 'pending review', 'code review', 'pending merge'].includes(n)) return 'testing_pending'
  if (['in progress', 'blocked', 'concept commit', 'execute commit', 'code complete met', 'roadmap gate met', 'target gate met', 'design concept', 'final design review', 'in design (all)'].includes(n)) return 'in_progress'
  if (['done', 'closed', 'resolved', 'complete', 'cancelled', 'rejected', 'commit gate met', 'promotion gate met'].includes(n)) return 'done'
  return 'in_progress'
}
function jiraTypeFor(r) {
  const key = r.issueKey ?? ''
  const project = key.startsWith('FEAT-') ? 'FEAT' : 'ENG'
  let type = 'Task'
  if (project === 'FEAT') type = r.level === 'epic' ? 'Epic' : 'Feature'
  else if (r.level === 'epic') type = 'Epic'
  else if (r.level === 'bug') type = 'Bug'
  else if (r.level === 'subtask') type = 'Sub-task'
  else if (r.level === 'feat') type = 'Story'
  return { project, type }
}
const KIND_LABEL = { epic: 'EPIC', feat: 'FEAT', task: 'TASK', bug: 'BUG', subtask: 'SUB' }
function commitChip(v) {
  const b = el('button', 'cmt ' + (v === 1 ? 'yes' : v === 0 ? 'no' : 'blank'), v === 1 ? '✓' : v === 0 ? '○' : '')
  b.title = v === 1 ? 'Committed — click to defer' : v === 0 ? 'Deferred — click to clear to blank' : 'Blank — click to commit'
  return b
}
const labChip = (name) => el('span', 'chip lab', name)
const featColorVar = (r) => r.barColor ? `var(--${r.barColor})` : 'var(--border)'
const epicColorVar = (r) => r.epicColor ? `var(--${r.epicColor})` : 'var(--accent)'

/**
 * One place that decides a bar's colour, so grid dots and Gantt bars agree.
 * The mode is automatic: per FEAT inside one epic, per EPIC in the global
 * rollup — the manual colour switcher was redundant and is gone.
 */
function barColorFor(b) {
  if (S.ganttColor === 'epic') return epicColorVar(b)
  return featColorVar(b)
}
const rowName = (r) => `${r.issueKey ?? '#' + (r.serial ?? r.id)} ${r.summary}`

function jiraHref(key) {
  const base = (S.boot?.jiraBaseUrl || '').replace(/\/+$/, '')
  if (!base || !/^[A-Z][A-Z0-9]+-\d+$/.test(key || '')) return null
  return `${base}/browse/${encodeURIComponent(key)}`
}
/** A Jira key that opens the issue. Falls back to plain text when Jira is not connected. */
function keyLink(key, cls) {
  const href = jiraHref(key)
  const n = el(href ? 'a' : 'span', cls || 'key', key)
  if (href) {
    n.href = href
    n.target = '_blank'
    n.rel = 'noreferrer'
    n.title = `Open ${key} in Jira`
    n.draggable = false
    n.onclick = (e) => e.stopPropagation()
  }
  return n
}
function extLink(href, label) {
  const a = el('a', 'ext', label)
  a.href = href
  a.target = '_blank'
  a.rel = 'noreferrer'
  a.draggable = false
  a.onclick = (e) => e.stopPropagation()
  return a
}
/** Issue keys and http(s) URLs — including Jira wiki [label|url] — become links. */
function linkifyInto(node, text) {
  node.replaceChildren()
  if (!text) return
  const re = /\[([^\[\]|\n]+)\|((?:https?:\/\/)[^\]\s]+)\]|(https?:\/\/[^\s<>"'|]+)|(\b[A-Z][A-Z0-9]{1,10}-\d+\b)/g
  let last = 0
  for (const m of text.matchAll(re)) {
    if (m.index > last) node.append(document.createTextNode(text.slice(last, m.index)))
    if (m[2]) node.append(extLink(m[2], m[1]))
    else if (m[3]) {
      const href = m[3].replace(/[),.;:]+$/, '')
      node.append(extLink(href, href))
      if (href.length < m[3].length) node.append(document.createTextNode(m[3].slice(href.length)))
    } else if (m[4]) node.append(keyLink(m[4], 'key'))
    last = m.index + m[0].length
  }
  if (last < text.length) node.append(document.createTextNode(text.slice(last)))
}

/* ---------- hover card ---------- */
let hoverTimer = null

function hideHover() {
  clearTimeout(hoverTimer)
  $('#hovercard')?.remove()
}

/**
 * Description + latest comment, without having to open the row.
 * ALWAYS shows, with the same sections in the same order — a popup that
 * appears on some rows and not others reads as broken, not as minimal.
 */
function showHover(anchor, r) {
  hideHover()
  const hasDesc = !!(r.description && r.description.trim())
  const hasComment = !!r.lastComment

  const h = el('div', 'hovercard'); h.id = 'hovercard'
  const hd = el('div', 'hc-head')
  hd.append(r.issueKey ? keyLink(r.issueKey, 'key') : el('span', 'key', `#${r.serial ?? ''}`))
  hd.append(el('span', null, r.summary))
  h.append(hd)

  // One line of facts, so even an empty row's popup carries something useful.
  const facts = el('div', 'hc-meta')
  facts.append(el('span', null, jiraStatusLabel(r.stage, r.statusName)))
  if (r.values?.owner?.displayName) facts.append(el('span', null, r.values.owner.displayName))
  if (r.start || r.eta || r.end) facts.append(el('span', null, spanText(r)))
  if (r.overdue) { const w = el('span', 'late', `${r.overdueDays}d late`); facts.append(w) }
  h.append(facts)

  h.append(el('div', 'hc-label', 'Description'))
  const d = el('div', 'hc-body' + (hasDesc ? '' : ' hc-empty'))
  if (hasDesc) {
    const text = r.description.trim()
    linkifyInto(d, text.length > 600 ? text.slice(0, 600) + '…' : text)
  } else {
    d.textContent = 'No description yet — add one from the row menu.'
  }
  h.append(d)
  if (hasComment) {
    const lbl = el('div', 'hc-label')
    lbl.append(el('span', null, 'Latest comment'))
    if (r.commentedSinceClear) {
      const u = el('span', 'chip upd', '✓ new'); u.style.marginLeft = '6px'; lbl.append(u)
    }
    if (r.comments > 1) {
      const n = el('span', null, ` · ${r.comments} total`); n.style.opacity = '.7'; lbl.append(n)
    }
    h.append(lbl)
    const meta = el('div', 'hc-meta')
    meta.append(el('strong', null, r.lastComment.author))
    if (r.lastComment.at) meta.append(el('span', null, new Date(r.lastComment.at).toLocaleString()))
    if (r.lastComment.pending) meta.append(el('span', 'chip', 'not posted to Jira'))
    h.append(meta)
    const b = el('div', 'hc-body'); linkifyInto(b, r.lastComment.body)
    h.append(b)
  }
  if (!hasComment) {
    h.append(el('div', 'hc-label', 'Latest comment'))
    const n = el('div', 'hc-body hc-empty'); n.textContent = 'No comments yet.'
    h.append(n)
  }

  document.body.append(h)
  const a = anchor.getBoundingClientRect()
  const w = h.offsetWidth, ht = h.offsetHeight
  // Prefer below-right; flip when it would leave the viewport.
  let left = Math.min(a.left, innerWidth - w - 12)
  let top = a.bottom + 6
  if (top + ht > innerHeight - 8) top = Math.max(8, a.top - ht - 6)
  h.style.left = Math.max(8, left) + 'px'
  h.style.top = top + 'px'
}

function attachHover(node, r) {
  node.addEventListener('mouseenter', () => {
    clearTimeout(hoverTimer)
    hoverTimer = setTimeout(() => showHover(node, r), 380)
  })
  node.addEventListener('mouseleave', hideHover)
  // Never let a hover card linger over a dialog.
  node.addEventListener('mousedown', hideHover)
}

/* ---------- overlays ---------- */
function popover(anchor, build) {
  hideHover()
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
const DISMISS_WORDS = new Set(['cancel', 'close', 'done'])

/**
 * Give every dialog the same action row, whatever its builder wrote.
 *
 * Enforcing this structurally rather than by convention is the only way it
 * stays true: 24 hand-written dialogs had drifted into three dismiss labels and
 * inconsistent button order. The rules:
 *   - the dismiss button is first, and is "Cancel" when the dialog can change
 *     something, "Close" when it only shows things
 *   - the primary action is last
 *   - a dialog with no action row gets a Close, so there is always a way out
 *   - ⌘/Ctrl+Enter triggers the primary; Esc dismisses (handled by escClose)
 */
function normalizeDialog(m, close) {
  let acts = m.querySelector('.acts')
  if (!acts) {
    acts = el('div', 'acts')
    const c = el('button', 'tb', 'Close')
    c.onclick = () => close()
    acts.append(c)
    m.append(acts)
    return
  }
  const buttons = [...acts.querySelectorAll('button')]
  const primary = buttons.find((b) => b.classList.contains('primary') || b.classList.contains('danger'))
  const dismissals = buttons.filter((b) => DISMISS_WORDS.has(b.textContent.trim().toLowerCase()))
  // Dialogs that rebuild their body asynchronously get normalised more than
  // once; keep a single dismiss so repeat runs cannot stack them up.
  const dismiss = dismissals[0]
  for (const extra of dismissals.slice(1)) extra.remove()
  const others = buttons.filter((b) => b !== primary && !dismissals.includes(b))

  if (dismiss) {
    // "Close" reads wrong on a dialog that commits something, and "Cancel"
    // reads wrong on one that only displays.
    dismiss.textContent = primary ? 'Cancel' : 'Close'
    acts.prepend(dismiss)
  } else if (!primary && !others.length) {
    const c = el('button', 'tb', 'Close'); c.onclick = () => close(); acts.prepend(c)
  }
  for (const b of others) acts.append(b)
  if (primary) {
    acts.append(primary)
    m.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !primary.disabled) { e.preventDefault(); primary.click() }
    })
  }
  // Destructive primaries are styled, not merely worded.
  if (primary && /\b(delete|remove|clear|purge|reset)\b/i.test(primary.textContent)) {
    primary.classList.add('danger'); primary.classList.remove('primary')
  }
}

function modal(build) {
  hideHover()
  closeModal()
  if (!$('#scrim')) {
    const sc = el('div'); sc.id = 'scrim'; sc.style.zIndex = 55
    sc.onclick = () => closeModal()
    document.body.append(sc)
  }
  const m = el('div', 'modal'); m.id = 'modal'
  build(m, closeModal)
  normalizeDialog(m, closeModal)
  document.body.append(m)
  document.addEventListener('keydown', escClose)
  // Focus the first real input, not whatever button happens to be first.
  const f = m.querySelector('input:not([type=checkbox]),textarea,select') ?? m.querySelector('.acts button:last-child')
  f?.focus()
  if (f && f.tagName === 'INPUT' && f.type !== 'date') f.select?.()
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
  restoreFilters()
  // An epic selection referencing deleted sheets would silently blank the
  // boards — drop stale ids instead.
  S.epicSel = new Set([...S.epicSel].filter((id) => S.boot.sheets.some((x) => x.id === id)))
  try { S.admin = (await api('/api/admin/session')).admin } catch {}
  renderRail()
  await openKanban()
  loadComponentEpics().then(() => renderRail()).catch(() => {})
  if (!S.liveTimer) {
    S.liveTimer = setInterval(() => {
      if ($('#modal') || $('#pop') || $('#scrim')) return
      const a = document.activeElement
      if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return
      if (S.view === 'admin') return
      go(S.view).catch(() => {})
    }, 15000)
  }
}

function applyRailCollapse() {
  const rail = $('#rail')
  rail.classList.toggle('collapsed', S.railCollapsed)
  const t = $('#railtoggle')
  t.textContent = S.railCollapsed ? '»' : '«'
  t.title = (S.railCollapsed ? 'Expand' : 'Collapse') + ' the sidebar (⌘\\)'
  localStorage.setItem('js.rail', S.railCollapsed ? '1' : '0')
}

function toggleRail() {
  S.railCollapsed = !S.railCollapsed
  applyRailCollapse()
}

function renderComponentTabs() {
  const bar = $('#comptabs')
  if (!bar) return
  bar.hidden = true
  bar.innerHTML = ''
}

async function loadComponentEpics() {
  const comps = (S.boot?.sheets ?? []).filter((s) => s.component_id)
  await Promise.all(comps.map(async (s) => {
    try { S.sheetRows[s.id] = (await api(`/api/sheets/${s.id}/rows`)).rows }
    catch { S.sheetRows[s.id] = [] }
  }))
}

function epicUnder(r, rootId, rows) {
  for (let p = r.parentId, guard = 0; p && guard < 12; guard++) {
    if (p === rootId) return true
    p = rows.find((x) => x.id === p)?.parentId
  }
  return false
}

function componentTree(s, q) {
  const wrap = el('div', 'comptree')
  const foldKey = 'sheet:' + s.id
  const folded = S.collapsed.has(foldKey)
  const head = el('div', 'comphead')
  const tw = el('button', 'tw', folded ? '▸' : '▾')
  tw.title = folded ? 'Expand' : 'Collapse'
  tw.onclick = (e) => {
    e.stopPropagation()
    S.collapsed.has(foldKey) ? S.collapsed.delete(foldKey) : S.collapsed.add(foldKey)
    renderRail()
  }
  const name = el('button', 'nm', s.name)
  name.title = s.name
  name.onclick = () => { S.sheetId = s.id; go('sheet') }
  name.oncontextmenu = (e) => { e.preventDefault(); sheetMenu(name, s) }
  const plus = el('button', 'add', '+')
  plus.title = 'Add an epic'
  plus.onclick = (e) => {
    e.stopPropagation()
    S.sheetId = s.id
    popover(plus, (p, close) => {
      const add = (label, fn) => { const b = el('button', null, label); b.onclick = () => { close(); fn() }; p.append(b) }
      add('New epic', () => newEpicDialog())
      add('Pull existing epic', () => pullEpicDialog())
    })
  }
  const del = el('button', 'x', '×')
  del.title = 'Delete component'
  del.onclick = (e) => { e.stopPropagation(); deleteComponent(s) }
  head.append(tw, name, plus, del)
  wrap.append(head)
  if (!folded) {
    let epics = (S.sheetRows[s.id] ?? []).filter((r) => r.level === 'epic')
    if (q && !s.name.toLowerCase().includes(q)) {
      epics = epics.filter((r) => `${r.summary} ${r.issueKey ?? ''}`.toLowerCase().includes(q))
    }
    const allRows = S.sheetRows[s.id] ?? []
    const under = (epicId) => {
      const kids = []
      const walk = (id) => {
        for (const x of allRows) if (x.parentId === id) { kids.push(x); walk(x.id) }
      }
      walk(epicId)
      return kids
    }
    for (const r of epics) {
      const on = S.focusEpicId === r.id && S.view === 'sheet'
      const blockedHere = !!r.blocked || under(r.id).some((x) => x.blocked)
      const block = el('div', 'epitem' + (on ? ' active' : '') + (blockedHere ? ' blocked' : ''))
      const b = el('button', 't')
      const title = el('span', 'ename', r.summary)
      if (blockedHere) {
        const flag = el('span', null, ' ⛔')
        flag.title = r.blocked ? 'This epic is blocked' : 'A task in this epic is blocked'
        title.append(flag)
      }
      b.append(title)
      const desc = (r.description || '').trim().replace(/\s+/g, ' ')
      if (desc) {
        const d = el('span', 'edesc', desc)
        d.title = desc
        b.append(d)
      }
      b.title = desc ? `${r.summary}\n${desc}` : r.summary
      b.onclick = () => { S.sheetId = s.id; S.focusEpicId = r.id; S.boardEpicId = r.id; S.pinEpic = r.id; go('sheet') }
      const acts = el('span', 'acts')
      for (const [label, view] of [['Kanban', 'kanban'], ['Gantt', 'gantt']]) {
        const btn = el('button', 'tb mini', label)
        btn.title = `${label} for ${r.summary}`
        btn.onclick = (e) => {
          e.stopPropagation()
          S.sheetId = s.id
          S.focusEpicId = r.id
          S.boardEpicId = r.id
          S.pinEpic = r.id
          if (view === 'kanban') openKanban()
          else go(view)
        }
        acts.append(btn)
      }
      const del = el('button', 'x', '×')
      del.title = 'Delete epic'
      del.onclick = (e) => { e.stopPropagation(); deleteEpic(r) }
      block.append(b, acts, del)
      wrap.append(block)
    }
  }
  return wrap
}

function renderRail() {
  applyRailCollapse()
  renderComponentTabs()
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
    if (s.component_id) {
      if (q && !`${s.name}`.toLowerCase().includes(q)) {
        const hit = (S.sheetRows[s.id] ?? []).some((r) => r.level === 'epic' && `${r.summary} ${r.issueKey ?? ''}`.toLowerCase().includes(q))
        if (!hit) continue
      }
      box.append(componentTree(s, q))
      continue
    }
    const wrap = el('div')
    const scoped = S.view === 'sheet'
    const b = el('button', 'sheetitem' + (s.id === S.sheetId && scoped ? ' active' : ''))
    if (s.component_id) { b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(s.id === S.sheetId && scoped)) }
    const nm = el('div', 'nm')
    nm.append(el('span', 't', s.name))
    if (s.dirty) nm.append(el('span', 'badge', `⇧${s.dirty}`))
    const meta = el('div', 'meta')
    meta.append(s.component_id ? el('span', 'key', 'component') : (s.epic_issue_key ? keyLink(s.epic_issue_key, 'key') : el('span', 'key', '—')))
    if (!s.component_id) meta.append(stageChip(s.stage, false, false))
    meta.append(el('span', null, `${s.done}/${s.total}`))
    if (s.overdue) {
      const o = el('span', 'chip late', `⚠${s.overdue}`)
      o.title = `${s.overdue} row${s.overdue === 1 ? '' : 's'} past the ETA`
      meta.append(o)
    }
    if (s.updated) {
      const u = el('span', 'chip upd', `✓${s.updated}`)
      u.title = `${s.updated} of ${s.total} rows updated since the standup clear`
      meta.append(u)
    }
    b.append(nm, meta)
    // Per-epic views get their own labelled row. They were previously icon-only
    // and hidden until hover, which made them undiscoverable — a navigation
    // control should never be invisible.
    const acts = el('div', 'sheetacts')
    for (const [label, title, run] of [
      ['⊞ Kanban', `Kanban for ${s.name}`, () => { S.sheetId = s.id; S.epicSel = new Set([s.id]); openKanban() }],
      ['▭ Gantt', `Gantt for ${s.name}`, () => { S.sheetId = s.id; S.epicSel = new Set([s.id]); go('gantt') }],
    ]) {
      const btn = el('button', 'tb mini', label)
      btn.title = title
      btn.onclick = (e) => { e.stopPropagation(); run() }
      acts.append(btn)
    }
    b.append(acts)
    b.onclick = () => { S.sheetId = s.id; go('sheet') }
    b.oncontextmenu = (e) => { e.preventDefault(); sheetMenu(e.currentTarget, s) }
    wrap.append(b)
    box.append(wrap)
  }
  const foot = $('#navfoot'); foot.innerHTML = ''
  for (const [id, ic, label] of [['commit', '◫', 'Commit board'], ['kanban', '⊞', 'Kanban'], ['pinned', '📌', 'Pinned board'], ['gantt', '▭', 'Gantt'], ['git', '⎇', 'Git dashboard'], ['admin', '🛡', 'Admin dashboard']]) {
    const b = el('button', 'navbtn' + (S.view === id ? ' active' : ''))
    b.append(el('span', 'ic', ic), el('span', null, label))
    b.onclick = async () => {
      if (id === 'kanban') { openKanban(); return }
      if (id === 'gantt') {
        if (!await ensureEpicBoard()) { toast('Select an epic first'); return }
      }
      go(id)
    }
    foot.append(b)
  }
}

function deleteComponent(s) {
  modal((m, c) => {
    m.append(el('h3', null, `Delete component "${s.name}"?`))
    m.append(el('div', 'note err', `Removes this component and its ${s.total ?? 0} rows from the local sheet. Jira is not changed.`))
    const a = el('div', 'acts'); const x = el('button', 'tb', 'Cancel'); x.onclick = c
    const y = el('button', 'tb', 'Delete')
    y.onclick = async () => {
      c()
      await guard(() => api(`/api/sheets/${s.id}`, { method: 'DELETE' }), 'Component deleted')
      if (S.sheetId === s.id) { S.sheetId = null; S.focusEpicId = null }
      await reload()
    }
    a.append(x, y); m.append(a)
  })
}

function deleteEpic(r) {
  modal((m, c) => {
    m.append(el('h3', null, `Delete epic "${r.summary}"?`))
    m.append(el('div', 'note err', 'Removes this epic and the FEATs and tasks under it from the local sheet. Jira is not changed.'))
    const a = el('div', 'acts'); const x = el('button', 'tb', 'Cancel'); x.onclick = c
    const y = el('button', 'tb', 'Delete')
    y.onclick = async () => {
      c()
      await guard(() => api(`/api/rows/${r.id}`, { method: 'DELETE' }), 'Epic deleted')
      if (S.focusEpicId === r.id) S.focusEpicId = null
      if (S.boardEpicId === r.id) S.boardEpicId = null
      S.treeLoaded.delete(r.id)
      await reload()
    }
    a.append(x, y); m.append(a)
  })
}

function sheetMenu(anchor, s) {
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', s.name))
    const add = (label, fn) => { const b = el('button', null, label); b.onclick = () => { close(); fn() }; p.append(b) }
    add('Open sheet', () => { S.sheetId = s.id; go('sheet') })
    add(s.component_id ? 'Gantt for this component' : 'Gantt for this epic', () => { S.sheetId = s.id; S.epicSel = new Set([s.id]); go('gantt') })
    add(s.component_id ? 'Rename component…' : 'Rename epic…', () => modal((m, c) => {
      m.append(el('h3', null, s.component_id ? 'Rename component' : 'Rename epic'))
      m.append(el('div', 'step', s.component_id ? 'Renames this component sheet. Epics under it stay put.' : 'Renames the sheet and its epic row together.'))
      const i = el('input'); i.value = s.name
      m.append(i)
      const a = el('div', 'acts'); const x = el('button', 'tb', 'Cancel'); x.onclick = c
      const y = el('button', 'tb primary', 'Rename')
      y.onclick = async () => { c(); await guard(() => api(`/api/sheets/${s.id}`, { method: 'PATCH', body: { name: i.value } }), 'Renamed'); await reload() }
      a.append(x, y); m.append(a)
    }))
    p.append(el('div', 'sep'))
    add(s.component_id ? 'Delete component…' : 'Delete epic…', () => deleteComponent(s))
  })
}

let paintFlight = null
let paintQueued = null
let paintRunning = false

function clearPageCache() {
  S.boardCache = null
  S.ganttCache = null
  S.commitCache = null
}
function openKanban() {
  // Same entry as the first paint after the page opens. A click from an
  // epic must not keep the board, the sheet rows, or the filter memory
  // from the page that was open before.
  clearPageCache()
  if (S.sheetId) delete S.sheetRows[S.sheetId]
  activeScope = null
  boundScope = null
  return go('kanban')
}
function go(view, opts = {}) {
  // One paint at a time. A filter click that arrives while a paint is
  // waiting is kept and run after it — including a clear that must put
  // every card back. A finished promise must not count as still running,
  // or the next click only queues and the board never draws the filter.
  // Every page click drops the last payload. A paint already on the way
  // is cancelled so it cannot draw that payload after the click.
  clearPageCache()
  if (paintRunning) S.paintSeq++
  paintQueued = { view, opts }
  if (paintRunning) return paintFlight
  paintRunning = true
  const drain = async () => {
    try {
      while (paintQueued) {
        const job = paintQueued
        paintQueued = null
        const seq = ++S.paintSeq
        const same = job.view === S.view && $('#view').children.length > 0
        const scroller = $('#view')
        const top = scroller.scrollTop
        const left = scroller.scrollLeft
        hideHover()
        if (!same) {
          scroller.classList.remove('boardhost', 'gantthost')
          $('#epic').hidden = true; $('#subbar').hidden = true
          $('#subbar').style.background = ''; $('#subbar').style.color = ''
        }
        S.view = job.view
        renderRail()
        try {
          if (job.view === 'sheet') await viewSheet(job.opts)
          else if (job.view === 'commit') await viewCommit(job.opts)
          else if (job.view === 'kanban') await viewKanban(job.opts)
          else if (job.view === 'pinned') await viewKanban({ ...job.opts, pinned: true })
          else if (job.view === 'gantt') await viewGantt(job.opts)
          else if (job.view === 'git') await viewGit()
          else if (job.view === 'admin') await viewAdmin()
          if (seq === S.paintSeq && same) { scroller.scrollTop = top; scroller.scrollLeft = left }
        } catch (e) {
          if (seq !== S.paintSeq) continue
          console.error(`view "${job.view}" failed`, e)
          $('#view').innerHTML = `<div class="empty">${esc(e.message)}</div>`
        }
      }
    } finally {
      if (paintQueued) paintFlight = drain()
      else { paintRunning = false; paintFlight = null }
    }
  }
  paintFlight = drain()
  return paintFlight
}

function rowPassesFeat(r) {
  if (!S.featSel.size) return true
  if (S.featSel.has(-1)) return false
  if (r.level === 'feat') return S.featSel.has(r.id)
  const id = r.feat?.id
  return id != null && S.featSel.has(id)
}
function rowPassesFilters(r) {
  if (S.filters.labels.size && !(r.labels ?? []).some((l) => S.filters.labels.has(l))) return false
  if (S.filters.owners.size) {
    const name = r.values?.owner?.name
    if (!name || !S.filters.owners.has(name)) return false
  }
  if (S.filters.commit.size) {
    const bucket = r.committed === 1 ? 'committed' : r.committed === 0 ? 'deferred' : 'blank'
    if (!S.filters.commit.has(bucket)) return false
  }
  if (S.filters.kpis.size) {
    const ids = new Set((r.values?.kpi_alignment ?? []).map((x) => x.id))
    if (![...S.filters.kpis].some((k) => ids.has(k))) return false
  }
  return true
}
async function reload() {
  S.boot = await api('/api/app/bootstrap')
  if (!S.sheetId) S.sheetId = S.boot.sheets[0]?.id ?? null
  await loadComponentEpics()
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
function fresh(seq) { return seq === S.paintSeq }

async function viewSheet(opts = {}) {
  const seq = S.paintSeq
  if (!S.sheetId) { $('#view').innerHTML = '<div class="empty">No components yet — use + in the rail to accept one from Jira.</div>'; return }
  const sheet = S.boot.sheets.find((s) => s.id === S.sheetId)
  if (!sheet) { S.sheetId = S.boot.sheets[0]?.id ?? null; return viewSheet() }
  let rows = opts.reuse ? S.sheetRows[S.sheetId] : null
  if (!rows?.length) {
    rows = (await api(`/api/sheets/${S.sheetId}/rows`)).rows
    if (!fresh(seq)) return
  }
  if (!fresh(seq)) return
  S.rows = rows
  S.sheetRows[S.sheetId] = rows
  const isComponent = !!sheet.component_id
  let epicFocus = null
  if (isComponent) {
    epicFocus = rows.find((r) => r.id === S.focusEpicId && r.level === 'epic') ?? null
    if (!epicFocus) {
      epicFocus = rows.find((r) => r.level === 'epic') ?? null
      S.focusEpicId = epicFocus?.id ?? null
    }
  }
  const pullEpicId = epicFocus?.issueKey && !S.treeLoaded.has(epicFocus.id) ? epicFocus.id : null
  const epicRow = isComponent ? epicFocus : rows.find((r) => r.level === 'epic')
  if (!isComponent && epicRow) {
    S.focusEpicId = epicRow.id
    S.boardEpicId = epicRow.id
  }
  useBoardScope(seq)
  const reportable = rows.filter((r) => r.level !== 'epic' && r.level !== 'feat')
  const updatedCount = reportable.filter((r) => r.commentedSinceClear).length

  const epicPeople = []
  if (epicFocus) {
    const ob = el('button', 'tb', epicFocus.values?.owner?.displayName
      ? `Owner: ${epicFocus.values.owner.displayName}` : 'Owner ▾')
    ob.title = 'Main owner. Push assigns this person on the Jira issue.'
    ob.onclick = (e) => pickUser(e.currentTarget, epicFocus, 'owner')
    const cob = el('button', 'tb', epicFocus.values?.co_owner?.displayName
      ? `Co-owner: ${epicFocus.values.co_owner.displayName}` : 'Co-owner ▾')
    cob.title = 'Jira has one assignee. Push adds the co-owner as a comment on the issue.'
    cob.onclick = (e) => pickUser(e.currentTarget, epicFocus, 'co_owner')
    const links = epicFocus.values?.links ?? []
    const lb = el('button', 'tb', links.length ? `Links (${links.length}) ▾` : 'Links ▾')
    lb.title = 'Docs and links on this epic'
    lb.onclick = (e) => linksMenu(e.currentTarget, epicFocus)
    epicPeople.push({ el: ob }, { el: cob }, { el: lb })
  }
  topbar([
    epicFocus ? epicFocus.summary : sheet.name,
    { el: epicFocus
      ? (epicFocus.issueKey ? keyLink(epicFocus.issueKey, 'ekey') : el('span', 'ekey', 'not in Jira'))
      : (isComponent ? el('span', 'ekey', 'Jira component') : (sheet.epic_issue_key ? keyLink(sheet.epic_issue_key, 'ekey') : el('span', 'ekey', 'not in Jira'))) },
    ...epicPeople,
    'spacer',
    ...jiraButtons({ sheetId: S.sheetId, label: sheet.name, dirty: sheet.dirty }),
    { label: '⊞ Kanban', onClick: () => { S.boardEpicId = epicFocus?.id ?? null; S.pinEpic = epicFocus?.id ?? null; if (!epicFocus) S.epicSel = new Set([S.sheetId]); openKanban() } },
    { label: '▭ Gantt', onClick: () => { S.boardEpicId = epicFocus?.id ?? null; S.pinEpic = epicFocus?.id ?? null; if (!epicFocus) S.epicSel = new Set([S.sheetId]); go('gantt') } },
    { label: '⬇ Export', onClick: (e) => exportMenu(e) },
  ])

  const ep = $('#epic'); ep.innerHTML = ''
  if (isComponent) ep.hidden = true
  else { ep.hidden = false }
  const l1 = el('div', 'l1')
  l1.append(isComponent
    ? el('span', 'key', sheet.component_name || 'component')
    : (sheet.epic_issue_key ? keyLink(sheet.epic_issue_key, 'key') : el('span', 'key', '—')))
  const h = el('h2', null, sheet.name)
  h.title = 'Double-click to rename'; h.style.cursor = 'text'
  h.ondblclick = () => sheetMenu(h, sheet)
  l1.append(h)
  if (!isComponent && epicRow) {
    const sc = stageChip(epicRow.stage, epicRow.blocked, false, epicRow.statusName)
    sc.style.cursor = 'pointer'; sc.onclick = (e) => stageMenu(e.currentTarget, epicRow)
    l1.append(sc)

    const pv = epicRow.values?.priority?.value
    const pb = el('button', 'tb', pv ? `${PRI_ICON[pv]} ${pv}` : 'Priority ▾')
    pb.style.padding = '1px 7px'; pb.onclick = (e) => pickOne(e.currentTarget, 'Priority', PRIORITIES.map((x) => [x, `${PRI_ICON[x]} ${x}`]), pv, (v) => setCell(epicRow, 'priority', v ? { id: v, value: v } : null))
    l1.append(pb)
    const ob = el('button', 'tb', epicRow.values?.owner?.displayName
      ? `Main owner: ${epicRow.values.owner.displayName}` : 'Main owner ▾')
    ob.style.padding = '1px 7px'; ob.title = 'The epic\'s main owner'
    ob.onclick = (e) => pickUser(e.currentTarget, epicRow, 'owner')
    l1.append(ob)
    const cob = el('button', 'tb', epicRow.values?.co_owner?.displayName
      ? `Co-owner: ${epicRow.values.co_owner.displayName}` : 'Co-owner ▾')
    cob.style.padding = '1px 7px'; cob.title = 'The epic\'s co-owner'
    cob.onclick = (e) => pickUser(e.currentTarget, epicRow, 'co_owner')
    l1.append(cob)
    const docs = epicRow.values?.links ?? []
    const db = el('button', 'tb', docs.length ? `Links (${docs.length}) ▾` : 'Links ▾')
    db.style.padding = '1px 7px'
    db.title = 'Docs and links on this epic'
    db.onclick = (e) => linksMenu(e.currentTarget, epicRow)
    l1.append(db)
    const predB = el('button', 'tb', epicRow.predecessors.length ? `Pred: ${epicRow.predecessors.map((x) => x.token).join(', ')}` : '+ Predecessor')
    predB.style.padding = '1px 7px'; predB.title = 'An epic can depend on another epic'
    predB.onclick = (e) => predEditor(e.currentTarget, epicRow)
    l1.append(predB)
  }
  ep.append(l1)
  const l2 = el('div', 'l2')
  l2.append(el('span', null, `${isComponent ? rows.filter((r) => r.level === 'epic').length + ' EPIC · ' : ''}${rows.filter((r) => r.level === 'feat').length} FEAT · ${rows.filter((r) => r.level === 'task').length} TASK · ${rows.filter((r) => r.level === 'subtask').length} SUBTASK`))
  l2.append(el('span', null, `${sheet.committed} committed`))
  if (epicRow && (epicRow.start || epicRow.eta || epicRow.end)) l2.append(el('span', null, spanText(epicRow)))
  const late = rows.filter((r) => r.overdue)
  if (late.length) {
    const w = el('span', 'late-pill', `⚠ ${late.length} overdue`)
    w.title = late.map((r) => `${r.issueKey ?? r.summary} — ${r.overdueDays}d late`).join('\n')
    l2.append(w)
  }
  // Standup progress — the number people actually read in the meeting.
  if (reportable.length) {
    const su = el('span')
    su.style.cssText = updatedCount === reportable.length
      ? 'color:var(--s-done-fg);font-weight:600'
      : updatedCount ? 'color:var(--fg)' : ''
    su.textContent = `Standup: ${updatedCount}/${reportable.length} updated`
    su.title = sheet.commentsClearedAt
      ? `Status cleared ${new Date(sheet.commentsClearedAt).toLocaleString()}`
      : 'Status has never been cleared — every comment counts as an update'
    l2.append(su)
  }
  ep.append(l2)

  const t = el('table', 'grid')
  const BUILTIN = ['summary', 'description', 'priority', 'kpi_alignment', 'owner', 'links', 'labels']
  // Any column added in the admin dashboard shows up here automatically.
  const HIDDEN_FIELDS = new Set(['component', 'subcomponent', 'epic_name', 'fix_version', 'reporter', 'primary_component'])
  const custom = (S.boot.fields ?? []).filter((f) => !BUILTIN.includes(f.key) && !f.hidden && !HIDDEN_FIELDS.has(f.key))
  const cols = ['#', 'Summary', 'Key', 'Stage', 'Predecessors', 'Dur', 'Start', 'End', 'ETA',
    'Priority', 'KPI', 'Owner', '🔗', 'Labels', ...custom.map((f) => f.label), '⇧', '']
  const thead = el('thead'); const htr = el('tr')
  cols.forEach((c, i) => htr.append(el('th', i === 0 ? 'num' : null, c)))
  thead.append(htr); t.append(thead)
  const tb = el('tbody')
  const visible = (r) => !rowHidden(r.id, rows)
  let gridRows = isComponent
    ? (epicFocus ? rows.filter((r) => r.id !== epicFocus.id && epicUnder(r, epicFocus.id, rows)) : [])
    : rows
  const epicWork = gridRows.slice()
  // Narrow the grid only. Replacing S.featSel here used to drop the saved feature filter on the way back to Kanban.
  let gridFeatSel = S.featSel
  if (epicRow && S.featSel.size) {
    const mine = new Set(rows.filter((r) => r.level === 'feat' && (r.parentId === epicRow.id || epicUnder(r, epicRow.id, rows))).map((r) => r.id))
    const kept = [...S.featSel].filter((id) => id === -1 || mine.has(id))
    if (kept.length !== S.featSel.size) gridFeatSel = new Set(kept)
  }
  if (gridFeatSel.size) {
    const byId = new Map(rows.map((r) => [r.id, r]))
    const featOf = (r) => {
      let cur = r
      while (cur) {
        if (cur.level === 'feat') return cur.id
        cur = byId.get(cur.parentId)
      }
      return null
    }
    gridRows = gridRows.filter((r) => {
      const feat = featOf(r)
      if (gridFeatSel.has(-1)) return feat == null
      return feat != null && gridFeatSel.has(feat)
    })
  }
  const filtering = S.filters.owners.size || S.filters.labels.size || S.filters.commit.size
  if (filtering) {
    const byId = new Map(rows.map((r) => [r.id, r]))
    const keep = new Set()
    for (const r of gridRows) {
      if (!rowPassesFilters(r)) continue
      keep.add(r.id)
      let p = r.parentId
      let guard = 0
      while (p && guard++ < 12) { keep.add(p); p = byId.get(p)?.parentId }
    }
    gridRows = gridRows.filter((r) => keep.has(r.id))
  }
  sheetFilterBar(gridRows.length, isComponent ? rows.filter((r) => epicFocus && epicUnder(r, epicFocus.id, rows)).length : rows.length, rows, epicRow?.id ?? null)
  let painted = 0
  for (const r of gridRows) if (visible(r)) { tb.append(rowTr(r, rows, custom)); painted++ }
  if (filtering && !painted) {
    const tr = el('tr')
    const td = el('td', null, 'No rows match this filter.')
    td.colSpan = cols.length
    tr.append(td)
    tb.append(tr)
  }
  t.append(tb)

  const wrap = el('div')
  const nFeat = epicWork.filter((r) => r.level === 'feat').length
  const nTask = epicWork.filter((r) => r.level === 'task').length
  const nBug = epicWork.filter((r) => r.level === 'bug').length
  const doneLike = ['done', 'testing_done', 'automation_done']
  const donePct = epicWork.length ? Math.round((epicWork.filter((r) => doneLike.includes(r.stage)).length / epicWork.length) * 100) : 0
  const nBlocked = epicWork.filter((r) => r.blocked).length
  const dash = el('div', 'dashwrap' + (S.epicDashCollapsed ? ' collapsed' : ''))
  const dhead = el('div', 'dash-head')
  const tw = el('button', 'ti-twist', S.epicDashCollapsed ? '▸' : '▾')
  tw.title = S.epicDashCollapsed ? 'Expand the dashboard' : 'Collapse the dashboard'
  dhead.append(tw, el('span', 'ti-title', 'Dashboard'))
  if (S.epicDashCollapsed) {
    const bits = [`${nFeat} FEATs`, `${nTask} tasks`, `${donePct}% done`]
    if (nBlocked) bits.push(`${nBlocked} blocked`)
    dhead.append(el('span', 'ti-peek', bits.join(' · ')))
  }
  const toggleDash = () => {
    S.epicDashCollapsed = !S.epicDashCollapsed
    localStorage.setItem('epicDashCollapsed', S.epicDashCollapsed ? '1' : '0')
    go(S.view)
  }
  tw.onclick = toggleDash
  dhead.onclick = (e) => { if (e.target === dhead || e.target.classList.contains('ti-title') || e.target.classList.contains('ti-peek')) toggleDash() }
  dash.append(dhead)
  if (!S.epicDashCollapsed) {
    const dstrip = el('div', 'dashstrip')
    const etile = (n, label, color, cls = '') => {
      const tile = el('div', 'dtile' + (cls ? ' ' + cls : ''))
      if (color) tile.style.borderTopColor = color
      tile.append(el('div', 'dnum', String(n)), el('div', 'dlbl', label))
      return tile
    }
    dstrip.append(
      etile(nFeat, 'FEATs', 'var(--accent)'),
      etile(nTask, 'Tasks', 'var(--s-in_progress-br)'),
      etile(nBug, 'Bugs', 'var(--blocked-br)'),
      etile(epicWork.length, 'Total', null, 'dt-total'),
    )
    for (const st of STAGES) {
      dstrip.append(etile(
        epicWork.filter((r) => (r.stage ?? 'to_start') === st).length,
        STAGE_LABEL[st],
        `var(--s-${st}-br)`,
        'dt-stage',
      ))
    }
    dstrip.append(etile(donePct + '%', 'Done', null, 'dt-total'))
    dstrip.append(etile(nBlocked, 'Blocked', null, 'dt-bad'))
    dash.append(dstrip)
  }
  if (!isComponent || epicFocus) wrap.append(dash)
  wrap.append(t)
  if (epicRow && (!isComponent || epicFocus)) {
    const addBar = el('div', 'inline'); addBar.style.padding = '6px 10px'
    const b = el('button', 'addrow', '+ Add FEAT')
    b.onclick = () => addRow('feat', epicRow.id)
    addBar.append(b)
    wrap.append(addBar)
  }
  if (isComponent && !epicFocus) {
    wrap.append(el('div', 'empty', 'No epics yet. Use + next to the component in the left pane.'))
  }
  if (!fresh(seq)) return
  $('#view').innerHTML = ''; $('#view').append(wrap)
  renderRail()
  if (opts.reuse || !pullEpicId) return
  S.treeLoaded.add(pullEpicId)
  api(`/api/rows/${pullEpicId}/pull-tree`, { method: 'POST' }).then((pulled) => {
    if (pulled.created) toast(`Pulled ${pulled.created} new issues from Jira`)
    if ((pulled.created || pulled.updated) && S.view === 'sheet' && S.focusEpicId === pullEpicId && !$('#modal') && !$('#pop')) go('sheet')
  }).catch((e) => { S.treeLoaded.delete(pullEpicId); toast(e.message, 'err') })
}

function rowHidden(id, rows) {
  const byId = new Map(rows.map((r) => [r.id, r]))
  let p = byId.get(id)?.parentId
  while (p) {
    if (S.collapsed.has(p)) return true
    p = byId.get(p)?.parentId
  }
  return false
}
function applyCollapse(rows) {
  for (const tr of document.querySelectorAll('#view .grid tbody tr')) {
    tr.hidden = rowHidden(Number(tr.dataset.id), rows)
  }
}
function toggleCollapse(r, rows) {
  S.collapsed.has(r.id) ? S.collapsed.delete(r.id) : S.collapsed.add(r.id)
  applyCollapse(rows)
  const tr = document.querySelector(`#view .grid tbody tr[data-id="${r.id}"]`)
  const tw = tr?.querySelector('.tw')
  if (tw) tw.textContent = S.collapsed.has(r.id) ? '▸' : '▾'
}

function rowTr(r, rows, custom = []) {
  const missed = missGap(r)
  const tr = el('tr', `lvl-${r.level}` + (r.overdue ? ' overdue' : '') + (missed != null ? ' missed' : ''))
  tr.dataset.id = String(r.id)
  const hasKids = rows.some((x) => x.parentId === r.id)
  // Only flag the gate where closing is actually in play — a 🔒 on every
  // not-started row is noise, not information.
  const gateLocked = ['in_progress', 'testing_pending'].includes(r.stage)
    && r.level !== 'epic' && !((r.values?.links ?? []).length)
  let depth = 0
  const root = S.focusEpicId
  if (!root && S.boot.sheets.find((s) => s.id === r.sheetId)?.component_id) depth = 1
  for (let p = r.parentId, guard = 0; p && p !== root && guard < 10; guard++) {
    depth++
    p = rows.find((x) => x.id === p)?.parentId
  }

  tr.append(el('td', 'num', String(r.serial ?? '')))

  const sum = el('td', 'sum')
  const tree = el('div', 'tree'); tree.style.paddingLeft = (depth * 15) + 'px'
  const tw = el('span', 'tw', hasKids ? (S.collapsed.has(r.id) ? '▸' : '▾') : '')
  if (hasKids) {
    tw.title = S.collapsed.has(r.id) ? 'Expand' : 'Collapse'
    tw.onclick = (e) => { e.stopPropagation(); toggleCollapse(r, rows) }
  }
  tree.append(tw)
  if (KIND_LABEL[r.level]) tree.append(el('span', 'kind k-' + r.level, KIND_LABEL[r.level]))
  const dot = el('span', 'bar-dot'); dot.style.background = featColorVar(r); tree.append(dot)
  if (r.spawnTemplate) { const s = el('span', null, '⤷'); s.title = `auto-created ${r.spawnTemplate} ticket`; tree.append(s) }
  const txt = el('span', null, r.summary)
  txt.style.fontWeight = r.level === 'epic' ? '700' : r.level === 'feat' ? '600' : '400'
  txt.title = 'Double-click to edit'; txt.style.cursor = 'text'
  txt.ondblclick = () => editSummary(r, txt)
  tree.append(txt)
  sum.append(tree)
  const n = r.comments || 0
  const cb = el('button', 'epic-cmt' + (r.commentedSinceClear ? ' upd' : n ? ' has' : ''),
    n ? `Comments ${n}` : 'Comments')
  cb.title = r.commentedSinceClear
    ? `Updated since standup — ${n} comment${n === 1 ? '' : 's'}. Click to open.`
    : n
      ? `${n} comment${n === 1 ? '' : 's'}. Click to open.`
      : 'No comments yet. Click to add one.'
  cb.onclick = (e) => { e.stopPropagation(); commentsModal(r) }
  sum.append(cb)
  tr.append(sum)
  attachHover(sum, r)

  const k = el('td')
  k.append(r.issueKey ? keyLink(r.issueKey, 'key') : el('span', 'key none', 'push to create'))
  if (r.committed === 1 && r.level !== 'epic') {
    const cp = el('span', 'chip committed-tag', 'committed')
    cp.title = 'On the Kanban. Change this on the Commit board or the row menu.'
    k.append(cp)
  }
  tr.append(k)

  const st = el('td'); const sc = stageChip(r.stage, r.blocked, gateLocked, r.statusName)
  sc.style.cursor = 'pointer'; sc.onclick = (e) => stageMenu(e.currentTarget, r); st.append(sc); tr.append(st)


  const pd = el('td', 'mono')
  const pb = el('button', 'chip' + (r.predecessors.length ? '' : ' blank'), r.predecessors.length ? r.predecessors.map((p) => p.token + (p.type === 'FS' ? '' : p.type) + (p.lag ? `+${p.lag}d` : '')).join(', ') : '+')
  pb.title = 'Add or remove predecessors'
  if (r.predecessors.some((p) => p.crossSheet)) { pb.style.color = 'var(--accent)'; pb.style.borderColor = 'var(--accent)' }
  pb.onclick = (e) => predEditor(e.currentTarget, r)
  pd.append(pb); tr.append(pd)

  const du = el('td', 'dur')
  const db = el('button', 'chip' + (r.duration != null ? '' : ' blank'), durText(r.duration, r.durationUnit))
  db.title = 'Edit duration and start'; db.onclick = () => scheduleModal(r); du.append(db); tr.append(du)

  const startTd = el('td', 'mono')
  const startBtn = el('button', 'chip' + (r.start ? '' : ' blank'), r.start ?? '—')
  startBtn.title = 'Edit start date'
  startBtn.onclick = () => scheduleModal(r, 'start')
  startTd.append(startBtn); tr.append(startTd)

  const endTd = el('td', 'mono' + (missed != null ? ' missed' : ''))
  const endBtn = el('button', 'chip' + (r.end ? '' : ' blank'), r.end ?? '—')
  endBtn.title = 'Edit end date — the duration adjusts to match'
  endBtn.onclick = () => scheduleModal(r, 'end')
  endTd.append(endBtn)
  if (r.end) endBtn.title = 'Computed from start + duration. Click to set an end date instead.'
  tr.append(endTd)
  if (r.critical) { endTd.classList.add('critmark'); endTd.title = 'On the critical path' }

  const etaTd = el('td', 'mono' + (missed != null ? ' missed' : ''))
  const etaDate = r.eta || null
  const etaBtn = el('button', 'chip' + (etaDate ? '' : ' blank'), etaDate ?? '—')
  etaBtn.title = r.etaPinned
    ? 'ETA is the Jira due date. Edit it to push a new due date.'
    : etaDate
      ? 'No due date in Jira. This ETA comes from the predecessor and duration.'
      : 'No Jira due date. Add a predecessor and a duration, or set an ETA.'
  etaBtn.onclick = () => etaModal(r)
  etaTd.append(etaBtn)
  if (missed != null) {
    const m = el('span', 'chip miss', missLabel(missed))
    m.title = missTitle(r, missed)
    etaTd.append(m)
  }
  if (r.overdue) {
    const w = el('span', 'late', `⚠ ${r.overdueDays}d`)
    w.title = `Past its ETA by ${r.overdueDays} day${r.overdueDays === 1 ? '' : 's'} and not finished`
    etaTd.append(w)
  } else if (r.dueSoon) {
    const w = el('span', 'soon', r.dueInDays === 0 ? 'today' : `${r.dueInDays}d`)
    w.title = r.dueInDays === 0 ? 'ETA is today' : `ETA in ${r.dueInDays} days`
    etaTd.append(w)
  }
  tr.append(etaTd)

  const pv = r.values?.priority?.value
  const pt = el('td'); const pbtn = el('button', 'chip' + (pv ? '' : ' blank'), pv ? `${PRI_ICON[pv] ? PRI_ICON[pv] + ' ' : ''}${pv}` : '—')
  const priChoices = [...new Set([...PRIORITIES, 'Blocker - P0', 'Critical - P1', 'Major - P2', 'Minor - P3', 'Trivial - P4', pv].filter(Boolean))]
  pbtn.onclick = (e) => pickOne(e.currentTarget, 'Priority', priChoices.map((x) => [x, `${PRI_ICON[x] ? PRI_ICON[x] + ' ' : ''}${x}`]), pv, (v) => setCell(r, 'priority', v ? { id: v, value: v } : null))
  pt.append(pbtn); tr.append(pt)

  const kpis = (r.values?.kpi_alignment ?? []).map((x) => x.id).join(', ')
  const kp = el('td'); const kbtn = el('button', 'chip' + (kpis ? '' : ' blank'), kpis || '—')
  kbtn.onclick = (e) => pickKpi(e.currentTarget, r); kp.append(kbtn); tr.append(kp)

  const ow = el('td'); const obtn = el('button', 'chip' + (r.values?.owner?.displayName ? '' : ' blank'), r.values?.owner?.displayName ?? '—')
  obtn.onclick = (e) => pickUser(e.currentTarget, r, 'owner'); ow.append(obtn); tr.append(ow)

  const ln = el('td'); const links = r.values?.links ?? []
  const lbtn = el('button', 'chip' + (links.length ? '' : ' blank'), links.length ? `🔗 ${links.length}` : '+')
  lbtn.title = links.length ? 'Open a doc, or add another link' : 'Add a link'
  lbtn.onclick = (e) => linksMenu(e.currentTarget, r); ln.append(lbtn); tr.append(ln)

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
    const inh = r.inheritedFrom?.[f.key]
    const b = el('button', 'chip' + (raw == null ? ' blank' : inh ? ' inherited' : ''), shown)
    b.title = inh
      ? `${f.label}: ${shown} — inherited from ${inh.level.toUpperCase()} "${inh.from}". Set a value here to override.`
      : `Edit ${f.label}`
    b.onclick = (e) => editCustom(e.currentTarget, r, f)
    td.append(b); tr.append(td)
  }

  const pu = el('td')
  if (r.syncState === 'local' || r.dirty) {
    const b = el('button', 'badge', 'Jira pending')
    b.title = r.syncError
      ? r.syncError
      : r.dirty
        ? `${r.dirty} field change${r.dirty === 1 ? '' : 's'} waiting to reach Jira`
        : 'This change is waiting to reach Jira'
    b.onclick = () => pushDialog({ rowId: r.id, label: rowName(r) })
    pu.append(b)
  } else if (!r.issueKey) { const b = el('button', 'tb', '⟳ Create'); b.style.padding = '1px 6px'; b.onclick = () => pushDialog({ rowId: r.id, label: rowName(r) }); pu.append(b) }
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
        const o = el('option', null, `${c.token}  ${c.level === 'epic' ? '◆' : c.level === 'feat' ? '▸' : '·'} ${c.summary}${c.start || c.eta || c.end ? `  (${spanText(c)})` : ''}`)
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

    const note = el('div', 'note warn', "Starts after the predecessor's ETA. Cycles and scope are checked before anything is written; dates recompute immediately.")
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
function knownLabels() {
  const names = new Set((S.boot?.labels ?? []).map((l) => l.name))
  for (const list of Object.values(S.sheetRows ?? {})) {
    for (const r of list) for (const l of r.labels ?? []) names.add(l)
  }
  for (const r of S.rows ?? []) for (const l of r.labels ?? []) names.add(l)
  return [...names].filter(Boolean).sort((a, b) => a.localeCompare(b))
}
function knownOwners(rows) {
  const byName = new Map()
  const add = (name, displayName) => {
    if (!name) return
    if (!byName.has(name)) byName.set(name, displayName || name)
  }
  const limited = Array.isArray(rows)
  const lists = limited ? [rows] : Object.values(S.sheetRows ?? {})
  if (!limited) for (const p of S.boot?.people ?? []) add(p.username, p.display_name)
  for (const list of lists) {
    for (const r of list) add(r.values?.owner?.name, r.values?.owner?.displayName)
  }
  return [...byName.entries()]
    .map(([name, displayName]) => ({ name, displayName }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
}

function sheetFilterBar(shown, total, rows, epicId) {
  const bar = $('#subbar'); bar.hidden = false; bar.innerHTML = ''
  const scope = epicId ? rows.filter((r) => r.id === epicId || epicUnder(r, epicId, rows)) : rows
  const owners = knownOwners(scope)
  const labels = knownLabels()
  const mk = (kind, label, options, keyOf, labelOf) => {
    const sel = S.filters[kind]
    const b = el('button', 'tb', sel.size ? `${label}: ${sel.size}` : `${label} ▾`)
    b.setAttribute('aria-pressed', String(sel.size > 0))
    b.onclick = (e) => popover(e.currentTarget, (p, close) => {
      p.append(el('div', 'hd', label))
      const q = el('input'); q.placeholder = `Find ${label.toLowerCase()}`
      q.style.cssText = 'width:100%;margin:2px 0 6px'
      p.append(q)
      const box = el('div')
      p.append(box)
      const paint = () => {
        box.innerHTML = ''
        const needle = q.value.trim().toLowerCase()
        const list = options.filter((o) => !needle || labelOf(o).toLowerCase().includes(needle) || String(keyOf(o)).toLowerCase().includes(needle))
        if (!list.length) box.append(el('div', 'hd', 'No matches'))
        for (const o of list) {
          const k = keyOf(o)
          const btn = el('button')
          btn.append(el('span', null, sel.has(k) ? '☑' : '☐'), el('span', null, labelOf(o)))
          btn.onclick = () => {
            const cur = S.filters[kind]
            cur.has(k) ? cur.delete(k) : cur.add(k)
            rememberFilters(); close(); go('sheet', { reuse: true })
          }
          box.append(btn)
        }
      }
      q.oninput = paint
      paint()
      if (sel.size) {
        p.append(el('div', 'sep'))
        const c = el('button', null, 'Clear')
        c.onclick = () => { S.filters[kind] = new Set(); rememberFilters(); close(); go('sheet', { reuse: true }) }
        p.append(c)
      }
    })
    bar.append(b)
  }
  const feats = rows.filter((r) => r.level === 'feat' && (!epicId || r.parentId === epicId || epicUnder(r, epicId, rows)))
  if (feats.length) bar.append(featFilterNode(feats, 'sheet'))
  if (feats.length) {
    const folded = feats.every((f) => S.collapsed.has(f.id))
    const fold = el('button', 'tb', folded ? 'Expand FEATs' : 'Collapse FEATs')
    fold.title = folded ? 'Show the tasks under every FEAT' : 'Hide the tasks under every FEAT'
    fold.onclick = () => {
      for (const f of feats) folded ? S.collapsed.delete(f.id) : S.collapsed.add(f.id)
      go('sheet', { reuse: true })
    }
    bar.append(fold)
  }
  mk('owners', 'Owner', owners, (p) => p.name, (p) => p.displayName)
  mk('labels', 'Labels', labels.map((name) => ({ name })), (l) => l.name, (l) => l.name)
  const commit = S.filters.commit
  const notCommitted = commit.has('deferred') || commit.has('blank')
  const commitOn = (commit.has('committed') ? 1 : 0) + (notCommitted ? 1 : 0)
  const cb = el('button', 'tb', commitOn ? `Commit: ${commitOn}` : 'Commit ▾')
  cb.title = 'Show committed work, work that is not committed, or both'
  cb.setAttribute('aria-pressed', String(commitOn > 0))
  cb.onclick = (e) => popover(e.currentTarget, (p, close) => {
    p.append(el('div', 'hd', 'Commit'))
    const choices = [
      ['committed', 'Committed', commit.has('committed')],
      ['open', 'Not committed', notCommitted],
    ]
    for (const [k, label, on] of choices) {
      const btn = el('button')
      btn.append(el('span', null, on ? '☑' : '☐'), el('span', null, label))
      btn.onclick = () => {
        const cur = S.filters.commit
        if (k === 'committed') cur.has('committed') ? cur.delete('committed') : cur.add('committed')
        else if (cur.has('deferred') || cur.has('blank')) { cur.delete('deferred'); cur.delete('blank') }
        else { cur.add('deferred'); cur.add('blank') }
        rememberFilters()
        close()
        go('sheet', { reuse: true })
      }
      p.append(btn)
    }
    if (commitOn) {
      p.append(el('div', 'sep'))
      const c = el('button', null, 'Clear')
      c.onclick = () => { S.filters.commit = new Set(); rememberFilters(); close(); go('sheet', { reuse: true }) }
      p.append(c)
    }
  })
  bar.append(cb)
  bar.append(el('span', null, `${shown} of ${total} FEATs and tasks`))
  if (S.filters.owners.size || S.filters.labels.size || commit.size || S.featSel.size) {
    const c = el('button', 'tb', 'clear')
    c.onclick = () => {
      S.filters = { labels: new Set(), owners: new Set(), kpis: new Set(), commit: new Set() }
      S.featSel = new Set()
      rememberFilters(); go('sheet', { reuse: true })
    }
    bar.append(c)
  }
}

function pickUser(anchor, r, key) {
  popover(anchor, async (p, close) => {
    p.append(el('div', 'hd', key === 'owner' ? 'Change owner' : key))
    const q = el('input'); q.placeholder = 'Search all owners'
    q.style.cssText = 'width:100%;margin:2px 0 6px'
    const box = el('div')
    p.append(q, box)
    let users = knownOwners()
    const merge = (remote) => {
      const seen = new Set()
      const next = []
      for (const u of [...knownOwners(), ...(remote ?? [])]) {
        if (!u.name || seen.has(u.name)) continue
        seen.add(u.name)
        next.push({ name: u.name, displayName: u.displayName || u.name })
      }
      next.sort((a, b) => a.displayName.localeCompare(b.displayName))
      return next
    }
    const paint = () => {
      box.innerHTML = ''
      if (!users.length) box.append(el('div', 'hd', 'No owners'))
      for (const u of users) {
        const b = el('button', null, u.displayName)
        if (u.name === r.values?.[key]?.name) b.append(el('span', null, '✓'))
        b.title = u.name
        b.onclick = async () => {
          close()
          await setCell(r, key, { name: u.name, displayName: u.displayName })
        }
        box.append(b)
      }
    }
    paint()
    let timer
    q.oninput = () => {
      clearTimeout(timer)
      timer = setTimeout(async () => {
        const needle = q.value.trim().toLowerCase()
        let remote = []
        try { remote = (await api('/api/jira/users?q=' + encodeURIComponent(q.value.trim()))).users ?? [] } catch { remote = [] }
        users = merge(remote).filter((u) => !needle || u.displayName.toLowerCase().includes(needle) || u.name.toLowerCase().includes(needle))
        paint()
      }, 200)
    }
    try { users = merge((await api('/api/jira/users?q=')).users) } catch { /* keep the owners already on the sheet */ }
    paint()
    p.append(el('div', 'sep'))
    const c = el('button', null, 'Clear')
    c.onclick = async () => { close(); await setCell(r, key, null) }
    p.append(c)
    q.focus()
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
      const inhNote = r.inheritedFrom?.[f.key]
      return pickOne(anchor, inhNote ? `${f.label} — inherited from ${inhNote.from}` : f.label,
        options, cur?.id,
        (v) => setCell(r, f.key, v ? { id: v, value: options.find((o) => o[0] === v)?.[1] } : null))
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
    m.append(el('div', 'note warn', (r.inheritedFrom?.[f.key] || cfg.inherit)
      ? 'Leave empty to fall back to the value inherited from the FEAT or EPIC above.'
      : 'Leave empty to clear — a blank cell pushes null, which is how Jira unsets a field.'))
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
  popover(anchor, async (p, close) => {
    p.append(el('div', 'hd', 'Jira status'))
    const box = el('div')
    p.append(box)
    box.append(el('div', 'hd', 'Loading workflow…'))
    const kind = jiraTypeFor(r)
    let statuses = []
    try { statuses = (await api('/api/jira/statuses?project=' + encodeURIComponent(kind.project) + '&type=' + encodeURIComponent(kind.type))).statuses ?? [] }
    catch (e) { box.innerHTML = ''; box.append(el('div', 'hd', e.message)); return }
    const current = jiraStatusLabel(r.stage, r.statusName)
    if (current && !statuses.includes(current)) statuses = [current, ...statuses]
    box.innerHTML = ''
    if (!statuses.length) box.append(el('div', 'hd', 'This issue type has no statuses in Jira'))
    for (const name of statuses) {
      const b = el('button')
      b.append(stageChip(stageForStatus(name), false, false, name))
      if (name === current) b.append(el('span', null, '✓'))
      b.onclick = async () => { close(); await setStage(r, stageForStatus(name), name) }
      box.append(b)
    }
  })
}
async function setStage(r, stage, statusName) {
  if (stage === 'done' && r.level !== 'epic') {
    const links = r.values?.links ?? []
    const hasCode = links.some((l) => ['commit', 'pr', 'gerrit'].includes(l.type))
    if (!hasCode) {
      const gate = await api(`/api/rows/${r.id}/close-gate`).catch(() => ({ pass: false, rules: [] }))
      return doneDialog(r, gate, statusName || 'Resolved')
    }
  }
  return doStage(r, stage, false, statusName)
}

async function doStage(r, stage, override, statusName) {
  try {
    const res = await api(`/api/rows/${r.id}/stage`, { method: 'POST', body: { stage, override, statusName } })
    if (res.spawn?.templates?.length) await spawnFlow(r, res.spawn.templates)
    else toast(`${r.issueKey ?? r.summary} → ${statusName || jiraStatusLabel(stage)} · Jira pending`)
    await refresh()
    // A filter can hide the row we just moved; point at it rather than leaving
    // the user hunting.
    if (S.view === 'kanban') {
      const stillThere = !!document.querySelector(`.card`)
        && [...document.querySelectorAll('.card')].some((c) => c.textContent.includes(r.summary))
      if (!stillThere) {
        toastUndo(`${rowName(r)} moved to ${STAGE_LABEL[stage]} but is hidden by the active filter.`,
          async () => {
            S.filters = { labels: new Set(), owners: new Set(), kpis: new Set(), commit: new Set() }
            rememberFilters()
            await openKanban()
          })
      }
    }
  } catch (e) {
    if (e.payload?.code === 'close_gate') {
      return doneDialog(r, { pass: false, rules: e.payload.rules })
    }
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
  const leavesKanban = S.view === 'kanban' && prev === 1 && next !== true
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

/* ---------- marking Done (§7.4) ---------- */
/**
 * One dialog for every path to Done. Its job is to capture the GitHub link at
 * the moment the work is declared finished — the only time it is reliably at
 * hand. Rows that already carry a code link (a merged commit attached by the
 * git parser, a PR, a Gerrit change) skip this entirely.
 */
function doneDialog(r, gate, statusName) {
  modal((m, close) => {
    m.append(el('h3', null, 'Mark as Done'))
    m.append(el('div', 'step', `${rowName(r)} — attach the GitHub link for this work.`))

    const links = r.values?.links ?? []
    if (links.length) {
      const have = el('div', 'hc-meta')
      have.append(el('span', null, 'Already attached:'))
      for (const l of links) have.append(el('span', 'chip', `${l.type}`))
      m.append(have)
    }

    const sel = el('select')
    for (const [v, label] of LINK_TYPES) { const o = el('option', null, label); o.value = v; sel.append(o) }
    const url = el('input'); url.type = 'url'
    url.placeholder = 'https://github.com/org/repo/commit/… or /pull/…'
    const row = el('div', 'inline'); sel.style.flex = '0 0 160px'; url.style.flex = '1'
    row.append(sel, url)
    m.append(el('label', null, 'GitHub link'), row)

    const note = el('div', 'note ' + (gate.pass ? 'ok' : 'warn'))
    note.textContent = gate.pass
      ? 'The close gate is already satisfied, so the link is optional here — but Done is when it is cheapest to attach.'
      : 'The close gate needs code evidence (commit, PR, or Gerrit) or a design doc before Done.'
    m.append(note)

    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const skip = el('button', 'tb', gate.pass ? 'Done without link' : 'Override & mark Done')
    skip.title = gate.pass
      ? 'The gate passes on other evidence'
      : 'In a connected deployment the override reason is posted to Jira as a comment'
    skip.onclick = async () => { close(); await doStage(r, 'done', !gate.pass, statusName || 'Resolved') }
    const y = el('button', 'tb primary', 'Add link & mark Done')
    y.onclick = async () => {
      const u = url.value.trim()
      if (!/^https?:\/\/\S+$/.test(u)) { note.className = 'note err'; note.textContent = 'Paste an http(s) URL first, or use the button beside this one.'; return }
      try {
        await api(`/api/rows/${r.id}/links`, { method: 'POST', body: { type: sel.value, url: u } })
        close()
        await doStage(r, 'done', false, statusName || 'Resolved')
      } catch (e) { note.className = 'note err'; note.textContent = e.message }
    }
    a.append(c, skip, y); m.append(a)
    url.focus()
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
    const hd = el('div', 'hd')
    hd.append(document.createTextNode(`${r.level.toUpperCase()} · `))
    hd.append(r.issueKey ? keyLink(r.issueKey, 'key') : document.createTextNode('unlinked'))
    p.append(hd)
    add('Update summary', () => editSummary(r), { dot: r.dirtyFields?.includes('summary') })
    add('Update description', () => editDescription(r))
    add('Update ETA / duration', () => scheduleModal(r))
    add('Update comments', () => commentsModal(r))
    add('Update status', () => stageMenu(anchor, r))
    add('Add predecessor', () => predEditor(anchor, r))
    add(r.pinned ? '📌 Unpin from column top' : '📌 Pin to top of its Kanban column', async () => {
      await guard(() => api(`/api/rows/${r.id}/pin`, { method: 'POST', body: { pinned: !r.pinned } }), null)
      await refresh()
    })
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
    add(`⇧ Push to Jira${(r.dirty || r.syncState === 'local') ? ' (Jira pending)' : ''}`, () => pushDialog({ rowId: r.id, label: rowName(r) }))
    add('⇣ Pull from Jira', () => pullDialog({ sheetId: r.sheetId, label: rowName(r) }))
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
    }, {
      disabled: r.level === 'epic' && !S.boot.sheets.find((s) => s.id === r.sheetId)?.component_id,
      title: r.level === 'epic' && !S.boot.sheets.find((s) => s.id === r.sheetId)?.component_id
        ? 'Delete the epic from the rail instead' : '',
    })
  })
}

/** Create form is the Jira Epic createmeta: every field that project marks required. */
async function newEpicDialog() {
  const sheet = S.boot.sheets.find((s) => s.id === S.sheetId)
  let form
  try {
    form = await api('/api/jira/epic-form?component=' + encodeURIComponent(sheet?.component_name || sheet?.name || ''))
  } catch (e) { toast(e.message, 'err'); return }
  modal((m, close) => {
    m.append(el('h3', null, 'New epic'))
    m.append(el('div', 'step', `Required by Jira for an Epic in this project. It is created under ${sheet?.name ?? 'this component'}.`))
    const inputs = {}
    for (const f of form.fields) {
      m.append(el('label', null, f.label + (f.required ? ' *' : '')))
      let input
      if (f.type === 'select') {
        input = el('select')
        input.style.width = '100%'
        const blank = el('option', null, '')
        blank.value = ''
        input.append(blank)
        for (const o of f.options ?? []) {
          const opt = el('option', null, o)
          opt.value = o
          if (o === f.value) opt.selected = true
          input.append(opt)
        }
      } else if (f.type === 'text') {
        input = el('textarea')
        input.value = f.value ?? ''
      } else {
        input = el('input')
        input.value = f.value ?? ''
      }
      inputs[f.key] = input
      m.append(input)
    }
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Create')
    y.onclick = async () => {
      const fields = {}
      for (const f of form.fields) {
        const v = (inputs[f.key].value ?? '').trim()
        if (f.required && !v) return toast(`${f.label} is required.`, 'err')
        if (!v || f.key === 'summary' || f.key === 'description') continue
        fields[f.key] = f.key === 'priority' ? { id: v.toLowerCase().replace(/\W+/g, '-'), value: v } : v
      }
      const summary = (inputs.summary?.value ?? '').trim()
      if (!summary) return toast('Summary is required.', 'err')
      close()
      const created = await guard(() => api('/api/rows', {
        method: 'POST',
        body: {
          sheetId: S.sheetId, level: 'epic', summary,
          description: inputs.description?.value ?? '',
          fields,
        },
      }), 'Epic created')
      if (created?.id) S.focusEpicId = created.id
      S.collapsed.delete('sheet:' + S.sheetId)
      await reload()
    }
    a.append(c, y); m.append(a)
  })
}

function pullEpicDialog() {
  const sheet = S.boot.sheets.find((s) => s.id === S.sheetId)
  const comp = sheet?.component_name || sheet?.name || ''
  modal((m, close) => {
    m.append(el('h3', null, 'Pull existing epic'))
    m.append(el('div', 'step', `Epics in Jira whose component is ${comp}. Pick one to place it under this component.`))
    const q = el('input'); q.placeholder = 'Search summary or key'
    const list = el('div')
    list.style.cssText = 'max-height:280px;overflow:auto;margin-top:8px'
    m.append(q, list)
    const paint = (epics) => {
      list.innerHTML = ''
      if (!epics.length) { list.append(el('div', 'note', 'No matching epics.')); return }
      for (const e of epics) {
        const b = el('button', 'tb')
        b.style.cssText = 'display:block;width:100%;text-align:left;margin:4px 0'
        b.append(el('div', null, e.summary), el('div', 'hint', `${e.key}${e.status ? ' · ' + e.status : ''}`))
        b.onclick = async () => {
          close()
          const created = await guard(() => api('/api/rows', {
            method: 'POST',
            body: { sheetId: S.sheetId, level: 'epic', summary: e.summary, description: e.description || '', issueKey: e.key },
          }), 'Epic pulled')
          if (created?.id) S.focusEpicId = created.id
          S.collapsed.delete('sheet:' + S.sheetId)
          await reload()
        }
        list.append(b)
      }
    }
    const run = async () => {
      try { paint((await api(`/api/jira/epics?component=${encodeURIComponent(comp)}&q=${encodeURIComponent(q.value)}`)).epics) }
      catch (err) { list.innerHTML = ''; list.append(el('div', 'note err', err.message)) }
    }
    q.oninput = () => { clearTimeout(q._t); q._t = setTimeout(run, 250) }
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Close'); c.onclick = close
    a.append(c); m.append(a)
    run()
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
    const dur = el('input'); dur.type = 'text'; dur.inputMode = 'decimal'; dur.value = '5'
    dur.placeholder = 'e.g. 5, 12h, 3ed, 1d4h'
    if (!derived) m.append(el('label', null, 'Duration — days, hours (12h), elapsed days (3ed) or combined (1d4h); 0 = milestone'), dur)
    else m.append(el('div', 'note warn', `A ${level.toUpperCase()}'s dates are derived from the work beneath it, so it has no duration of its own.`))
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Create')
    y.onclick = async () => {
      if (!sm.value.trim()) return toast('Give it a summary.', 'err')
      close()
      const d = derived ? null : parseDuration(dur.value)
      if (!derived && dur.value.trim() !== '' && !d) return toast('Duration: use 5, 5d, 12h, 3ed or 1d4h.', 'err')
      await guard(() => api('/api/rows', {
        method: 'POST',
        body: {
          sheetId: S.sheetId, level, parentRowId,
          summary: sm.value, description: de.value,
          duration: derived || dur.value.trim() === '' ? null : d.value,
          ...(d ? { durationUnit: d.unit } : {}),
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

function etaModal(r) {
  modal((m, close) => {
    m.append(el('h3', null, 'ETA'))
    m.append(el('div', 'step', r.etaPinned
      ? `${rowName(r)} — this date is the Jira due date. Saving it pushes that due date.`
      : `${rowName(r)} — Jira has no due date, so the predecessor and duration decide the ETA until you set one.`))
    const input = el('input'); input.type = 'date'; input.value = (r.etaPinned ? r.constraintDate : r.eta) ?? ''
    m.append(el('label', null, 'ETA'), input)
    const note = el('div', 'note warn', 'Clear the date to let the predecessor and duration decide again. That also clears the Jira due date on the next push.')
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const clear = el('button', 'tb', 'Clear')
    clear.onclick = async () => {
      close()
      await guard(() => api(`/api/rows/${r.id}/schedule`, { method: 'PATCH', body: { eta: null } }), 'ETA cleared')
      await refresh()
    }
    const y = el('button', 'tb primary', 'Save')
    y.onclick = async () => {
      if (!input.value) { note.className = 'note err'; note.textContent = 'Pick a date, or use Clear.'; return }
      close()
      await guard(() => api(`/api/rows/${r.id}/schedule`, { method: 'PATCH', body: { eta: input.value } }), `ETA ${input.value}`)
      await refresh()
    }
    a.append(c, clear, y); m.append(a)
  })
}

function scheduleModal(r, focus) {
  const derived = r.level === 'epic' || r.level === 'feat'
  modal((m, close) => {
    m.append(el('h3', null, 'Dates'))
    m.append(el('div', 'step', `${rowName(r)} · any two of start, duration and end set the third`))

    if (derived) {
      m.append(el('div', 'note warn', `This ${r.level.toUpperCase()} spans its children (${spanText(r) || '—'}). Change the start and ETA on the work beneath it.`))
      const a0 = el('div', 'acts'); const c0 = el('button', 'tb', 'Close'); c0.onclick = close; a0.append(c0); m.append(a0)
      return
    }

    const st = el('input'); st.type = 'date'; st.value = r.start ?? ''
    const du = el('input'); du.type = 'text'; du.inputMode = 'decimal'
    du.value = r.duration != null ? `${r.duration}${r.durationUnit === 'h' ? 'h' : r.durationUnit === 'ed' ? 'ed' : ''}` : ''
    du.placeholder = 'e.g. 5, 5d, 12h, 1d4h'
    const parseDur = () => parseDuration(du.value)
    const en = el('input'); en.type = 'date'; en.value = r.end ?? ''

    const grid = el('div', 'inline')
    const wrap = (label, node, hint) => {
      const w = el('div'); w.style.flex = '1'
      w.append(el('label', null, label), node)
      if (hint) { const h = el('div'); h.style.cssText = 'font-size:10.5px;color:var(--fg-faint);margin-top:2px'; h.textContent = hint; w.append(h) }
      return w
    }
    grid.append(
      wrap('Start', st, 'start-no-earlier-than'),
      wrap('Duration', du, '5 = days · 12h = hours · 3ed = elapsed days · 1d4h = combined — 0 = milestone'),
      wrap('End', en, 'inclusive'),
    )
    m.append(grid)

    const note = el('div', 'note warn', 'Nothing is saved until you apply. Preview first to see whether other epics move.')
    m.append(note)

    // Local reconciliation so the fields agree before anything is sent. The
    // server recomputes authoritatively on apply, over the real calendar.
    const WD = (a, b) => {
      if (!a || !b || b < a) return null
      let n = 0
      for (const d = new Date(a + 'T00:00:00Z'); d.toISOString().slice(0, 10) <= b; d.setUTCDate(d.getUTCDate() + 1)) {
        const dow = d.getUTCDay()
        if (dow !== 0 && dow !== 6) n++
      }
      return n
    }
    const addWD = (a, n) => {
      if (!a || !n || n < 1) return a
      const d = new Date(a + 'T00:00:00Z')
      let left = n - 1, guard = 0
      while (left > 0 && guard++ < 2000) {
        d.setUTCDate(d.getUTCDate() + 1)
        const dow = d.getUTCDay()
        if (dow !== 0 && dow !== 6) left--
      }
      return d.toISOString().slice(0, 10)
    }
    let last = 'duration'
    const sync = (changed) => {
      last = changed
      if (changed === 'end' && st.value && en.value) {
        const n = WD(st.value, en.value)
        if (n == null) { note.className = 'note err'; note.textContent = 'End is before start.'; return }
        du.value = String(n)
        note.className = 'note ok'
        note.textContent = `${n} working day${n === 1 ? '' : 's'} — weekends excluded. Holidays are applied on the server, so the end may shift by a day or two.`
      } else if (changed === 'duration' || changed === 'start') {
        const d = parseDur()
        if (st.value && d && d.unit === 'd') {
          en.value = addWD(st.value, d.value)
          note.className = 'note warn'
          note.textContent = 'End recalculated from start + duration (holidays applied on apply).'
        } else if (st.value && d && d.unit !== 'd') {
          note.className = 'note warn'
          note.textContent = d.unit === 'h'
            ? `${d.value}h — the end lands when you apply, using the admin working-day length.`
            : `${d.value} elapsed days — weekends count; the end lands when you apply.`
        }
      }
    }
    st.onchange = () => sync('start')
    du.oninput = () => sync('duration')
    en.onchange = () => sync('end')
    if (focus === 'end') en.focus(); else if (focus === 'start') st.focus(); else du.focus()

    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const pv = el('button', 'tb', 'Preview blast radius')
    pv.onclick = async () => {
      if (!st.value) { note.className = 'note err'; note.textContent = 'Set a start date to preview.'; return }
      const res = await api(`/api/rows/${r.id}/schedule`, { method: 'PATCH', body: { preview: true, start: st.value, end: en.value || r.end || st.value } })
      if (!res.ok) { note.className = 'note err'; note.textContent = 'Could not preview.'; return }
      note.className = 'note ' + (res.crossSheet ? 'warn' : 'ok')
      note.textContent = res.moved.length
        ? `${res.moved.length} row${res.moved.length > 1 ? 's' : ''} would move — ${res.sheets.map((x) => `${x.name}: ${x.count}${x.crossSheet ? ' (other epic)' : ''}`).join(', ')}`
        : 'Nothing else would move.'
    }
    const y = el('button', 'tb primary', 'Apply')
    y.onclick = async () => {
      const body = { start: st.value || undefined }
      // Send whichever the user last set; the other is derived from it.
      if (last === 'end' && en.value) body.end = en.value
      else {
        const d = parseDur()
        body.duration = du.value.trim() === '' ? null : d ? d.value : Number(du.value)
        if (d) body.durationUnit = d.unit
      }
      close()
      const res = await guard(() => api(`/api/rows/${r.id}/schedule`, { method: 'PATCH', body }), null)
      if (res.cycles?.length) toast('Refused: that would create a dependency cycle. No dates changed.', 'err')
      else {
        toast(`${res.start ?? '—'} → ${res.end ?? '—'} · ${res.duration ?? '—'}d · ${res.scheduled} rows rescheduled`)
      }
      await refresh()
    }
    a.append(c, pv, y); m.append(a)
  })
}

/**
 * The epic's design documents — plural on purpose. Stored as links of type
 * "design" on the epic row, so they are one list with one source of truth:
 * the same links the close gate reads (§7.4).
 */
function designDocsModal(r) {
  modal((m, close) => {
    const render = async () => {
      m.innerHTML = ''
      const fresh = (await api(`/api/sheets/${r.sheetId}/rows`)).rows.find((x) => x.id === r.id) ?? r
      const docs = (fresh.values?.links ?? []).filter((l) => l.type === 'design')
      m.append(el('h3', null, 'Design docs'))
      m.append(el('div', 'step', `${rowName(r)} — every doc that defines this epic, in one place.`))
      if (docs.length) {
        const t = el('table', 'list')
        t.innerHTML = '<thead><tr><th>Title</th><th>URL</th><th></th></tr></thead><tbody></tbody>'
        for (const d of docs) {
          const tr = el('tr')
          tr.append(el('td', null, d.title || '—'))
          const u = el('td'); const a = el('a', null, d.url.length > 46 ? d.url.slice(0, 46) + '…' : d.url)
          a.href = d.url; a.target = '_blank'; a.rel = 'noreferrer noopener'; u.append(a); tr.append(u)
          const x = el('td'); const rm = el('button', 'tb', '✕'); rm.style.padding = '0 6px'
          rm.onclick = async () => {
            await guard(() => api(`/api/rows/${r.id}/links`, { method: 'DELETE', body: { url: d.url } }), 'Doc removed')
            render(); refresh()
          }
          x.append(rm); tr.append(x)
          t.querySelector('tbody').append(tr)
        }
        m.append(t)
      } else {
        m.append(el('div', 'note warn', 'No design docs yet. An epic without its design doc fails the close gate for a reason.'))
      }
      m.append(el('label', null, 'Add a doc'))
      const title = el('input'); title.placeholder = 'Title, e.g. "Auth v2 — HLD"'
      const url = el('input'); url.type = 'url'; url.placeholder = 'https://confluence…/display/…'
      const row = el('div', 'inline'); title.style.flex = '0 0 180px'; url.style.flex = '1'
      const add = el('button', 'tb', 'Add doc')
      add.onclick = async () => {
        if (!/^https?:\/\/\S+$/.test(url.value.trim())) return toast('Paste an http(s) URL.', 'err')
        try {
          await api(`/api/rows/${r.id}/links`, {
            method: 'POST',
            body: { type: 'design', url: url.value.trim(), title: title.value.trim() || undefined },
          })
          title.value = ''; url.value = ''
          render(); refresh()
        } catch (e) { toast(e.message, 'err') }
      }
      row.append(title, url, add); m.append(row)
      const a0 = el('div', 'acts'); const c0 = el('button', 'tb', 'Close'); c0.onclick = close; a0.append(c0); m.append(a0)
      normalizeDialog(m, close)
    }
    render()
  })
}

/** Dropdown of the docs already on the row, plus a way to add another. */
function linksMenu(anchor, r) {
  const links = r.values?.links ?? []
  popover(anchor, (p, close) => {
    p.append(el('div', 'hd', links.length ? `Docs — ${links.length}` : 'Docs'))
    if (!links.length) p.append(el('div', 'note warn', 'No docs yet.'))
    for (const l of links) {
      const b = el('button')
      const type = LINK_TYPES.find((t) => t[0] === l.type)?.[1] ?? l.type
      b.append(el('span', null, '📄'), el('span', null, l.title || l.url))
      b.title = `${type}\n${l.url}`
      b.onclick = () => { close(); window.open(l.url, '_blank', 'noreferrer') }
      p.append(b)
    }
    p.append(el('div', 'sep'))
    const add = el('button', null, 'Add link…')
    add.onclick = () => { close(); linksModal(r) }
    p.append(add)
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
      const add = el('button', 'tb', 'Add link')
      add.onclick = async () => {
        if (!url.value.trim()) return
        try { await api(`/api/rows/${r.id}/links`, { method: 'POST', body: { type: sel.value, url: url.value.trim() } }); url.value = ''; render(); refresh() }
        catch (e) { toast(e.message, 'err') }
      }
      row.append(sel, url, add); m.append(row)
      const a = el('div', 'acts'); const c = el('button', 'tb', 'Close'); c.onclick = close; a.append(c); m.append(a)
      normalizeDialog(m, close)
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
      const step = el('div', 'step'); linkifyInto(step, rowName(r)); m.append(step)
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
        linkifyInto(body, c.body)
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
      normalizeDialog(m, close)
    }
    render()
  })
}

/** Standup controls. Resetting status and deleting comments are different
 *  things, so they are never one button. */
function standupModal(sheet, rows, scopeLabel) {
  const reportable = rows.filter((r) => r.level !== 'epic' && r.level !== 'feat')
  const updated = reportable.filter((r) => r.commentedSinceClear)
  const total = rows.reduce((n, x) => n + (x.comments || 0), 0)
  modal((m, close) => {
    m.append(el('h3', null, 'Standup — comment status'))
    m.append(el('div', 'step', sheet
      ? (sheet.commentsClearedAt
          ? `${scopeLabel ?? sheet.name} · last cleared ${new Date(sheet.commentsClearedAt).toLocaleString()}`
          : `${scopeLabel ?? sheet.name} · never cleared`)
      : `${scopeLabel ?? 'All epics'} · ${rows.length} committed rows on the board`))

    const tbl = el('table', 'list')
    tbl.innerHTML = '<thead><tr><th>Row</th><th>Status</th><th>Last comment</th></tr></thead><tbody></tbody>'
    for (const r of reportable) {
      const tr = el('tr')
      const who = el('td')
      if (r.issueKey) { who.append(keyLink(r.issueKey, 'key'), document.createTextNode(' ' + r.summary.slice(0, 28))) }
      else who.textContent = (r.summary || '—').slice(0, 44)
      tr.append(who)
      const st = el('td')
      st.append(r.commentedSinceClear
        ? el('span', 'chip upd', '✓ updated')
        : el('span', 'chip blank', '—'))
      tr.append(st)
      tr.append(el('td', 'mono', r.lastCommentAt ? new Date(r.lastCommentAt).toLocaleDateString() : '—'))
      tbl.querySelector('tbody').append(tr)
    }
    m.append(tbl)
    m.append(el('div', 'note ok', `${updated.length} of ${reportable.length} rows updated since the last clear.`))

    m.append(el('h3', null, 'Reset for the next standup'))
    m.append(el('p', 'hint', 'Marks all current comments as seen so every row reads "no update" again. Comments are kept — this only moves the line you measure from.'))
    const r1 = el('div', 'inline')
    if (sheet) {
      const b1 = el('button', 'tb primary', `✓ Clear status for ${sheet.name}`)
      b1.onclick = async () => {
        close()
        const res = await guard(() => api(`/api/sheets/${sheet.id}/comments/clear-status`, { method: 'POST' }), null)
        toast(res.note ?? 'Status cleared.')
        await refresh()
      }
      r1.append(b1)
    }
    const b2 = el('button', 'tb' + (sheet ? '' : ' primary'), '✓ Clear status for every epic')
    b2.onclick = async () => {
      close()
      const res = await guard(() => api('/api/comments/clear-status', { method: 'POST' }), null)
      toast(`Status cleared across ${res.sheets} epics. All ${res.kept} comments kept.`)
      await refresh()
    }
    r1.append(b2); m.append(r1)

    if (sheet) {
    m.append(el('h3', null, 'Delete comments'))
    m.append(el('p', 'hint', 'A different thing entirely: this removes the comment text from this app. Only reach for it to clean up demo or duplicate data.'))
    const del = el('button', 'tb danger', `Delete all ${total} comments in ${sheet.name}`)
    del.disabled = !total
    del.onclick = () => {
      close()
      modal((m2, c2) => {
        m2.append(el('h3', null, `Delete ${total} comments?`))
        m2.append(el('div', 'note err', 'This deletes the comments here and in Jira. If you only want the standup markers reset, use Clear status instead.'))
        const a2 = el('div', 'acts')
        const x2 = el('button', 'tb', 'Cancel'); x2.onclick = () => { c2(); standupModal(sheet, rows) }
        const y2 = el('button', 'tb', 'Delete them')
        y2.onclick = async () => {
          c2()
          const res = await guard(() => api(`/api/sheets/${sheet.id}/comments`, { method: 'DELETE' }), null)
          toast(`${res.removed} comment${res.removed === 1 ? '' : 's'} deleted.`, 'warn', 5500)
          await refresh()
        }
        a2.append(x2, y2); m2.append(a2)
      })
    }
    m.append(del)
    } // end if (sheet)

    const a = el('div', 'acts'); const c = el('button', 'tb', 'Close'); c.onclick = close; a.append(c); m.append(a)
  })
}

/* ---------- push / pull ---------- */
function pullDialog(target) {
  modal((m, close) => {
    m.append(el('h3', null, 'Pull from Jira'))
    m.append(el('div', 'step', target.label))
    m.append(el('div', 'note warn', S.boot.demo
      ? 'Demo mode: there is no Jira instance to pull from. When connected, this refreshes stages, dates, comments and labels from Jira — your unpushed edits are never overwritten.'
      : 'Refreshes this scope from Jira. Unpushed local edits are kept; conflicts go to the merge view.'))
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Pull from Jira')
    y.onclick = async () => {
      close()
      const res = await guard(() => api('/api/pull/apply', { method: 'POST', body: target.sheetId ? { sheetId: target.sheetId } : {} }), null)
      toast(res.note ?? `Pulled ${res.pulled} rows.`, res.pulled ? 'ok' : 'warn', 6500)
      await refresh()
    }
    a.append(c, y); m.append(a)
  })
}

/** The standard pair, appended to every view's toolbar. */
function jiraButtons(scope) {
  return [
    { label: '⇣ Pull from Jira', title: 'Refresh this view from Jira', onClick: () => pullDialog(scope) },
    { label: `⇧ Push to Jira${scope.dirty ? ' (' + scope.dirty + ')' : ''}`, primary: true,
      title: 'Send pending local changes to Jira', onClick: () => pushDialog(scope) },
  ]
}

function pushDialog(target) {
  modal((m, close) => {
    m.append(el('h3', null, 'Push to Jira'))
    m.append(el('div', 'step', target.label))
    const note = el('div', 'note warn')
    note.textContent = S.boot.demo
      ? 'Demo mode: there is no Jira instance. This marks the pending changes as pushed and assigns placeholder keys so you can see the state transition — it sends nothing.'
      : 'Sends your edits to Jira: summary, description, assignee, priority, labels, ETA (due date), and status.'
    m.append(note)
    const jrow = el('div', 'inline')
    const pv = el('button', 'tb', '{ } Preview Jira JSON')
    pv.title = 'Every operation this push implies, as exact Jira REST calls'
    pv.onclick = async () => {
      const qs = target.rowId ? { rowId: target.rowId } : target.sheetId ? { sheetId: target.sheetId } : {}
      const doc = await guard(() => api('/api/push/payloads?' + new URLSearchParams(qs)), null)
      modal((m2, c2) => {
        m2.style.width = 'min(760px,94vw)'
        m2.append(el('h3', null, `Jira payloads — ${doc.operationCount} operation${doc.operationCount === 1 ? '' : 's'}`))
        m2.append(el('div', 'step', 'Method, path and JSON body for each call. __TODO_*__ ids resolve via config/jira.instance.ts.'))
        const pre = el('pre')
        pre.style.cssText = 'font:11px var(--mono);background:var(--bg-sub);border:1px solid var(--border);border-radius:7px;padding:10px;max-height:46vh;overflow:auto;white-space:pre-wrap'
        pre.textContent = JSON.stringify(doc.operations, null, 2)
        m2.append(pre)
        const a2 = el('div', 'acts')
        const x2 = el('button', 'tb', 'Close'); x2.onclick = () => { c2(); pushDialog(target) }
        const sv = el('button', 'tb primary', 'Save JSON to Downloads')
        sv.onclick = async () => {
          const r = await guard(() => api('/api/push/payloads?' + new URLSearchParams({ ...qs, save: '1' })), null)
          toast(`Saved: ${r.path} — ${r.operationCount} operations`, 'ok', 8000)
        }
        a2.append(x2, sv); m2.append(a2)
      })
    }
    jrow.append(pv); m.append(jrow)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', S.boot.demo ? 'Simulate push' : 'Push to Jira')
    y.onclick = async () => {
      close()
      const res = await guard(() => api('/api/push/apply', { method: 'POST', body: target.rowId ? { rowId: target.rowId } : { sheetId: target.sheetId } }), null)
      if (res.live) {
        const fail = res.errors?.[0]?.error
        toast(res.pushed ? `Pushed ${res.pushed} to Jira${res.failed ? `, ${res.failed} failed` : ''}.${fail ? ' ' + fail : ''}` : (res.note ?? 'Nothing pending to send.'), res.failed ? 'warn' : 'ok', 7000)
      } else if (res.ok) toast(`Simulated: ${res.created} created, ${res.updated} updated. Nothing was sent to Jira.`, 'warn', 6000)
      else toast(res.note ?? 'Nothing was sent.', 'warn', 6000)
      await refresh()
    }
    a.append(c, y); m.append(a)
  })
}

/**
 * Export is strictly per-tab: the download is the tab you are looking at,
 * filters included — never silently the whole workbook.
 */
function exportFilters(qs) {
  if (S.filters.labels.size) qs.labels = [...S.filters.labels].join(',')
  if (S.filters.owners.size) qs.owners = [...S.filters.owners].join(',')
  if (S.featSel.size) qs.featIds = [...S.featSel].join(',')
  if (S.filters.commit.size) qs.commit = [...S.filters.commit].join(',')
  return qs
}
function exportTarget() {
  if (S.view === 'kanban' || S.view === 'pinned' || S.view === 'commit') {
    const qs = exportFilters({ view: S.view === 'kanban' ? 'board' : S.view })
    const epics = epicChoice()
    if (epics.length) qs.epicIds = epics.join(',')
    else if (S.epicSel.size) qs.sheetIds = [...S.epicSel].join(',')
    return { qs, what: S.view === 'kanban' ? 'this Kanban (current filters)' : S.view === 'pinned' ? 'the pinned cards' : 'the Commit board' }
  }
  if (S.view === 'gantt') {
    const qs = exportFilters({ sheetId: String(S.sheetId) })
    const epics = epicChoice()
    if (epics.length) qs.epicIds = epics.join(',')
    return { qs, what: 'this Gantt (current filters)' }
  }
  const sheet = S.boot.sheets.find((x) => x.id === S.sheetId)
  const qs = exportFilters({ sheetId: String(S.sheetId) })
  if (S.focusEpicId) qs.epicId = String(S.focusEpicId)
  return { qs, what: `the tasks on ${sheet?.name ?? 'this epic'} (current filters)` }
}

/**
 * Download by fetch + blob + <a download>, never by navigation. Navigation
 * downloads are silent and, in some browsers and automation contexts, land
 * under anonymous GUID names — which reads exactly like a fake download.
 * This way the file keeps its real name and the toast confirms name + size.
 */
async function downloadExport(fmt, qs, what) {
  toast(`Preparing ${fmt.toUpperCase()} of ${what}…`, 'warn', 15000)
  try {
    const res = await fetch('/api/export?' + new URLSearchParams({ format: fmt, ...qs }))
    if (!res.ok) {
      const j = await res.json().catch(() => null)
      throw new Error(j?.error?.message ?? `Export failed (${res.status})`)
    }
    const blob = await res.blob()
    const fname = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `chia-export.${fmt}`
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = fname
    document.body.append(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    toast(`Downloaded ${fname} — ${(blob.size / 1024).toFixed(1)} KB (browser download)`, 'ok', 7000)
  } catch (err) {
    toast(String(err.message ?? err), 'err', 8000)
  }
}

function exportMenu(e) {
  const t = exportTarget()
  popover(e.currentTarget, (p, close) => {
    p.append(el('div', 'hd', `Export ${t.what}`))
    for (const [fmt, label] of [['csv', 'CSV'], ['tsv', 'TSV'], ['json', 'JSON'], ['md', 'Markdown'], ['html', 'HTML (printable)']]) {
      const b = el('button', null, label)
      b.onclick = () => { close(); downloadExport(fmt, t.qs, t.what) }
      p.append(b)
    }
  })
}

async function refresh() {
  S.boot = await api('/api/app/bootstrap')
  renderRail()
  await go(S.view)
}

/** Epic multi-select: check and uncheck any set; empty selection = all. */
function epicFilterButton() {
  const total = S.boot.sheets.length
  const asComponents = total > 0 && S.boot.sheets.every((s) => s.component_id)
  const one = asComponents ? 'Component' : 'Epic'
  const many = asComponents ? 'Components' : 'Epics'
  const none = S.epicSel.has(-1)
  const n = [...S.epicSel].filter((x) => x > 0).length
  const label = none ? `${many}: none ▾` : n === 0 ? `${many}: all ▾` : n === 1
    ? `${one}: ${S.boot.sheets.find((x) => S.epicSel.has(x.id))?.name.slice(0, 16) ?? '1'} ▾`
    : `${many}: ${n}/${total} ▾`
  return {
    label, pressed: n > 0,
    onClick: (e) => popover(e.currentTarget, (p, close) => {
      p.style.minWidth = '260px'
      p.append(el('div', 'hd', asComponents ? 'Show components' : 'Show epics'))
      for (const sh of S.boot.sheets) {
        const checked = !S.epicSel.has(-1) && (S.epicSel.size === 0 || S.epicSel.has(sh.id))
        const b = el('button')
        b.append(el('span', null, checked ? '☑' : '☐'))
        b.append(el('span', null, sh.name))
        if (sh.epic_issue_key) b.append(keyLink(sh.epic_issue_key, 'key'))
        b.onclick = () => {
          if (S.epicSel.has(-1)) {
            // after "Uncheck all", the first check starts a fresh selection
            S.epicSel = new Set([sh.id])
          } else if (S.epicSel.size === 0) {
            // "all" → unchecking one means: everything except that one
            S.epicSel = new Set(S.boot.sheets.map((x) => x.id))
            S.epicSel.delete(sh.id)
          } else if (S.epicSel.has(sh.id)) {
            S.epicSel.delete(sh.id)
            if (S.epicSel.size === 0) S.epicSel = new Set([-1])  // explicit none
          } else {
            S.epicSel.add(sh.id)
            if (S.epicSel.size === S.boot.sheets.length) S.epicSel.clear()  // all checked = all
          }
          close(); go(S.view)
        }
        p.append(b)
      }
      p.append(el('div', 'sep'))
      const allB = el('button', null, 'Check all')
      allB.onclick = () => { S.epicSel.clear(); close(); go(S.view) }
      const noneB = el('button', null, 'Uncheck all')
      noneB.onclick = () => { S.epicSel = new Set([-1]); close(); go(S.view) }
      p.append(allB, noneB)
    }),
  }
}
const epicSelParam = () => (S.epicSel.size ? [...S.epicSel].join(',') : '')
const featSelParam = () => (S.featSel.size ? [...S.featSel].join(',') : '')
function epicFilterNode() {
  const o = epicFilterButton()
  const b = el('button', 'tb', o.label)
  b.setAttribute('aria-pressed', String(o.pressed))
  b.onclick = o.onClick
  return b
}
function featFilterNode(feats, dest = 'gantt') {
  const sel = S.featSel
  const nf = [...sel].filter((x) => x > 0).length
  const b = el('button', 'tb', sel.has(-1) ? 'FEATs: none ▾' : nf ? `FEATs: ${nf} ▾` : 'FEATs: all ▾')
  b.setAttribute('aria-pressed', String(sel.size > 0))
  b.onclick = (e) => popover(e.currentTarget, (p, close) => {
    p.style.minWidth = '280px'
    p.append(el('div', 'hd', 'Show FEATs'))
    for (const f of feats) {
      const checked = !sel.has(-1) && (sel.size === 0 || sel.has(f.id))
      const btn = el('button')
      btn.append(el('span', null, checked ? '☑' : '☐'))
      const dot = el('span', 'bar-dot'); dot.style.background = (f.bar_color || f.barColor) ? `var(--${f.bar_color || f.barColor})` : 'var(--border)'
      btn.append(dot)
      btn.append(el('span', null, f.summary.slice(0, 30)))
      const featKey = f.issueKey || f.issue_key
      if (featKey) btn.append(keyLink(featKey, 'key'))
      else btn.append(el('span', 'key', S.boot.sheets.find((x) => x.id === (f.sheet_id ?? f.sheetId))?.short_code ?? ''))
      btn.onclick = () => {
        if (sel.has(-1)) { S.featSel = new Set([f.id]) }
        else if (sel.size === 0) { S.featSel = new Set(feats.map((x) => x.id)); S.featSel.delete(f.id) }
        else if (sel.has(f.id)) { sel.delete(f.id); if (sel.size === 0) S.featSel = new Set([-1]) }
        else { sel.add(f.id); if (sel.size === feats.length) sel.clear() }
        rememberFilters(); close(); go(dest, { reuse: true })
      }
      p.append(btn)
    }
    p.append(el('div', 'sep'))
    const allB = el('button', null, 'Check all'); allB.onclick = () => { S.featSel.clear(); rememberFilters(); close(); go(dest, { reuse: true }) }
    const noneB = el('button', null, 'Uncheck all'); noneB.onclick = () => { S.featSel = new Set([-1]); rememberFilters(); close(); go(dest, { reuse: true }) }
    p.append(allB, noneB)
  })
  return b
}
async function ensureEpicBoard() {
  let rows = S.sheetRows[S.sheetId] ?? []
  if (!rows.length && S.sheetId) {
    try {
      rows = (await api(`/api/sheets/${S.sheetId}/rows`)).rows
      S.sheetRows[S.sheetId] = rows
    } catch { rows = [] }
  }
  const epic = rows.find((r) => r.id === S.boardEpicId && r.level === 'epic')
    ?? rows.find((r) => r.id === S.focusEpicId && r.level === 'epic')
    ?? rows.find((r) => r.level === 'epic')
  if (!epic) return null
  S.boardEpicId = epic.id
  S.focusEpicId = epic.id
  S.sheetId = epic.sheetId ?? S.sheetId
  return epic.id
}

function sheetEpics() {
  return (S.sheetRows[S.sheetId] ?? []).filter((r) => r.level === 'epic')
}
function epicChoice() {
  const epics = sheetEpics()
  if (!epics.length) return []
  if (S.epicRowAll) return epics.map((e) => e.id)
  if (S.boardEpicId && epics.some((e) => e.id === S.boardEpicId)) return [S.boardEpicId]
  const picked = [...S.epicRowSel].filter((id) => epics.some((e) => e.id === id))
  if (picked.length === 1) return [picked[0]]
  return [epics[0].id]
}
function epicRowFilterNode(dest) {
  const epics = sheetEpics()
  const allOn = !!S.epicRowAll
  const chosenId = allOn ? null : epicChoice()[0]
  const one = epics.find((e) => e.id === chosenId)
  const b = el('button', 'tb', allOn ? 'Epics: all ▾' : `Epic: ${(one?.summary ?? 'epic').slice(0, 22)} ▾`)
  b.title = allOn ? 'Every epic on this component' : 'Show this epic'
  b.onclick = (e) => popover(e.currentTarget, (p, close) => {
    p.style.minWidth = '260px'
    p.append(el('div', 'hd', 'Epic'))
    const allB = el('button', null, allOn ? '☑ All epics' : '☐ All epics')
    allB.onclick = () => {
      S.epicRowAll = true
      S.epicRowSel = new Set()
      close()
      rememberFilters()
      go(dest)
    }
    const clearB = el('button', null, 'Clear all epics')
    clearB.onclick = () => {
      const id = S.boardEpicId || S.focusEpicId || epics[0]?.id
      S.epicRowAll = false
      S.epicRowSel = id ? new Set([id]) : new Set()
      close()
      rememberFilters()
      go(dest)
    }
    p.append(allB, clearB, el('div', 'sep'))
    for (const epic of epics) {
      const btn = el('button')
      btn.append(el('span', null, !allOn && epic.id === chosenId ? '☑' : '☐'), el('span', null, epic.summary))
      if (epic.issueKey) btn.append(keyLink(epic.issueKey, 'key'))
      btn.onclick = () => {
        S.epicRowAll = false
        S.epicRowSel = new Set([epic.id])
        S.boardEpicId = epic.id
        S.focusEpicId = epic.id
        close()
        rememberFilters()
        go(dest)
      }
      p.append(btn)
    }
  })
  return b
}
function featsOnEpic(feats) {
  const roots = new Set(epicChoice())
  if (!roots.size) return feats
  const ids = new Set((S.sheetRows[S.sheetId] ?? [])
    .filter((r) => r.level === 'feat' && roots.has(r.parentId))
    .map((r) => r.id))
  return feats.filter((f) => ids.has(f.id))
}

function epicScopeLabel() {
  const epics = sheetEpics()
  const ids = epicChoice()
  if (S.epicRowAll || (ids.length > 1 && ids.length === epics.length)) return 'all epics'
  if (!ids.length) return epics[0]?.summary ?? 'epic'
  if (ids.length === 1) return epics.find((e) => e.id === ids[0])?.summary ?? '1 epic'
  return `${ids.length} epics`
}
function boardEpicName() {
  if (!S.boardEpicId) return null
  for (const list of Object.values(S.sheetRows ?? {})) {
    const r = list.find((x) => x.id === S.boardEpicId)
    if (r) return r.summary
  }
  return null
}
const epicSelLabel = () => S.boardEpicId
  ? (boardEpicName() ?? '1 epic')
  : S.epicSel.size === 0 ? 'all epics'
  : S.epicSel.size === 1 ? (S.boot.sheets.find((x) => S.epicSel.has(x.id))?.name ?? '1 epic')
  : `${S.epicSel.size} epics`

/* ======================= COMMIT BOARD ======================= */
function filterCommit(d) {
  const columns = (d.columns ?? []).map((c) => {
    const groups = []
    for (const g of c.groups ?? []) {
      const rows = (g.rows ?? []).filter((r) => rowPassesFeat(r) && rowPassesFilters(r))
      if (rows.length) groups.push({ ...g, rows })
    }
    return { ...c, groups, count: groups.reduce((n, g) => n + g.rows.length, 0) }
  })
  const shownRows = columns.flatMap((c) => c.groups.flatMap((g) => g.rows))
  const committed = shownRows.filter((r) => r.committed === 1)
  const byOwner = new Map()
  for (const r of committed) {
    const name = r.values?.owner?.displayName ?? 'unassigned'
    byOwner.set(name, (byOwner.get(name) ?? 0) + 1)
  }
  return {
    ...d,
    columns,
    shown: shownRows.length,
    capacity: { committed: committed.length, byOwner: [...byOwner.entries()].map(([name, n]) => ({ name, n })) },
  }
}
async function viewCommit(opts = {}) {
  const seq = S.paintSeq
  if (!fresh(seq)) return
  useBoardScope(seq)
  const qs = new URLSearchParams()
  if (epicSelParam()) qs.set('sheetIds', epicSelParam())
  const raw = await api('/api/commit-board?' + qs)
  if (!fresh(seq)) return
  const d = filterCommit(raw)
  topbar(['◫ Commit board', { el: el('span', 'ekey', `${S.boot.workbook.projectKey} · ${epicSelLabel()}`) }, 'spacer',
    epicFilterButton(),
    { el: featFilterNode(d.feats ?? [], 'commit') },
    ...jiraButtons({ label: 'Commit board — all epics' }),
    { label: '⬇ Export', onClick: (e) => exportMenu(e) }])
  filterBar(d.shown, d.total, ['commit', 'labels', 'owners', 'kpis'])

  if (!fresh(seq)) return
  $('#view').classList.add('boardhost')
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
  const missed = missGap(r)
  const c = el('div', 'card' + (r.blocked ? ' blk' : '') + (r.overdue ? ' is-late' : '') + (missed != null ? ' is-missed' : '') + (r.pinned ? ' pinned' : ''))
  c.style.borderTopColor = featColorVar(r)
  c.draggable = true
  c.ondragstart = (e) => e.dataTransfer.setData('text/plain', String(r.id))
  const t = el('div', 't')
  const mn = el('button', 'rowmenu', '⋮'); mn.style.float = 'right'
  mn.onclick = (e) => { e.stopPropagation(); rowMenu(e.currentTarget, r, S.rows) }
  const pin = el('button', 'rowmenu pin' + (r.pinned ? ' on' : ''), '📌')
  pin.style.float = 'right'
  pin.title = r.pinned ? 'Unpin — drops back into column order' : 'Pin to the top of this column'
  pin.onclick = async (e) => {
    e.stopPropagation()
    await guard(() => api(`/api/rows/${r.id}/pin`, { method: 'POST', body: { pinned: !r.pinned } }), null)
    toast(r.pinned ? (S.view === 'pinned' ? 'Unpinned — removed from this board' : 'Unpinned') : 'Pinned to the top of its column')
    go(S.view)
  }
  t.append(mn, pin)
  // Which FEAT this belongs to — on a board the hierarchy is otherwise invisible.
  if (r.feat) {
    const bc = el('div')
    bc.className = 'featline'
    const d = el('span', 'bar-dot')
    d.style.background = r.feat.color ? `var(--${r.feat.color})` : 'var(--border)'
    bc.append(d)
    if (r.feat.key) bc.append(keyLink(r.feat.key, 'key'))
    bc.append(el('span', null, r.feat.name))
    bc.title = `FEAT ${r.feat.key ?? ''} ${r.feat.name}`
    c.append(bc)
  }
  {
    const epic = taskEpic(r)
    const chips = S.filters.labels.size || S.filters.owners.size || S.filters.commit.size || S.filters.kpis.size
    if (epic && chips && S.view === 'kanban' && epic.id !== S.boardEpicId) {
      const line = el('div', 'featline', epic.summary)
      line.title = 'This card is on another epic in the component'
      c.append(line)
    }
  }
  if (KIND_LABEL[r.level] && r.level !== 'epic') t.append(el('span', 'kind k-' + r.level, KIND_LABEL[r.level]))
  if (r.spawnTemplate) t.append(el('span', null, '⤷ '))
  t.append(r.issueKey ? keyLink(r.issueKey, 'ckey') : el('span', 'ckey', '—'), document.createTextNode(' '), el('span', 'csum', r.summary))
  c.append(t)
  const row = el('div', 'r')
  if (missed != null) {
    const m = el('span', 'chip miss', missLabel(missed))
    m.title = missTitle(r, missed)
    row.append(m)
  }
  if (r.overdue) {
    const w = el('span', 'late', `${r.overdueDays}d late`)
    w.title = `ETA was ${r.eta || r.end} and the work is not finished`
    row.append(w)
  } else if (r.dueSoon) row.append(el('span', 'soon', r.dueInDays === 0 ? 'due today' : `due ${r.dueInDays}d`))
  const sc = stageChip(r.stage, r.blocked, false, r.statusName); sc.style.cursor = 'pointer'
  sc.onclick = (e) => { e.stopPropagation(); stageMenu(e.currentTarget, r) }
  row.append(sc)
  const pv = r.values?.priority?.value
  // Priority as a bare glyph: the word repeated on every card is noise.
  if (pv) { const p = el('span', 'pri', PRI_ICON[pv] ?? ''); p.title = `Priority: ${pv}`; row.append(p) }
  if (r.values?.owner?.displayName) row.append(el('span', 'who', r.values.owner.displayName))
  // Cap the chips: two labels plus a count beats eight chips wrapping.
  const shownLabels = (r.labels ?? []).filter((x) => x !== 'committed')
  for (const l of shownLabels.slice(0, 2)) row.append(labChip(l))
  if (shownLabels.length > 2) {
    const more = el('span', 'chip', `+${shownLabels.length - 2}`)
    more.title = shownLabels.slice(2).join(', ')
    row.append(more)
  }
  if (r.syncState === 'local' || r.dirty) {
    const pend = el('button', 'chip', 'Jira pending')
    pend.title = r.syncError || 'Sending this change to Jira'
    pend.onclick = (e) => { e.stopPropagation(); pushDialog({ rowId: r.id, label: rowName(r) }) }
    row.append(pend)
  }
  if ((r.values?.links ?? []).length) {
    const lk = el('button', 'chip', `🔗${r.values.links.length}`)
    lk.title = 'Open a doc'
    lk.onclick = (e) => { e.stopPropagation(); linksMenu(e.currentTarget, r) }
    row.append(lk)
  }
  {
    const b = el('button', 'chip cmt-mark' + (r.commentedSinceClear ? ' upd' : r.comments ? ' has' : ' blank'),
      r.comments ? (r.commentedSinceClear ? `✓ 💬 ${r.comments}` : `💬 ${r.comments}`) : '💬')
    b.title = r.commentedSinceClear
      ? '✓ updated for standup — click to read the comment'
      : r.comments
        ? `${r.comments} comment${r.comments === 1 ? '' : 's'}, none since the last standup clear`
        : 'Add a comment'
    b.onclick = (e) => { e.stopPropagation(); commentsModal(r) }
    row.append(b)
  }
  c.append(row)
  if (r.lastComment?.body) {
    const note = el('div', 'cmt-preview')
    linkifyInto(note, r.lastComment.body.replace(/\s+/g, ' ').trim())
    note.title = `${r.lastComment.author ?? ''} — click to open comments`
    note.onclick = (e) => { if (e.target.closest('a')) return; e.stopPropagation(); commentsModal(r) }
    c.append(note)
  }
  attachHover(c, r)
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
        btn.onclick = () => {
          const cur = S.filters[kind]
          cur.has(k) ? cur.delete(k) : cur.add(k)
          rememberFilters(); close(); go(S.view, { reuse: true })
        }
        p.append(btn)
      }
      if (sel.size) { p.append(el('div', 'sep')); const c = el('button', null, 'Clear'); c.onclick = () => { S.filters[kind] = new Set(); rememberFilters(); close(); go(S.view, { reuse: true }) }; p.append(c) }
    })
    bar.append(b)
  }
  if (which.includes('commit')) {
    mk('commit', 'Commit',
      [{ k: 'committed', l: '\u2713 Committed' }, { k: 'deferred', l: '\u25cb Deferred' }, { k: 'blank', l: '\u2014 Blank (undecided)' }],
      (o) => o.k, (o) => o.l)
  }
  const optionRows = S.view === 'commit' ? null : rowsInScope()
  if (which.includes('labels')) mk('labels', 'Labels', knownLabels().map((name) => ({ name })), (l) => l.name, (l) => l.name)
  if (which.includes('owners')) mk('owners', 'Owner', knownOwners(optionRows), (p) => p.name, (p) => p.displayName)
  if (which.includes('kpis')) mk('kpis', 'KPI', S.boot.kpis, (k) => k.key, (k) => k.label)
  const shownEl = el('span', null, `${shown} of ${total} shown`)
  const activeFilters = S.filters.labels.size + S.filters.owners.size + S.filters.kpis.size + S.filters.commit.size
  if (activeFilters) shownEl.title = 'This filter stays on this board'
  bar.append(shownEl)
  if (activeFilters) {
    const c = el('button', 'tb', 'clear all')
    c.onclick = () => {
      S.filters = { labels: new Set(), owners: new Set(), kpis: new Set(), commit: new Set() }
      S.featSel = new Set()
      rememberFilters(); go(S.view, { reuse: true })
    }
    bar.append(c)
  }
}

/* ======================= KANBAN ======================= */
function boardCardCount(d) {
  return (d?.columns ?? []).reduce((n, c) => n + (c.rows?.length ?? 0), 0)
}
/** A label filter used to come back as columns:[] while total was still 38. That payload cannot restore the board. */
function usableBoard(d) {
  return !!d && !(boardCardCount(d) === 0 && (d.total ?? 0) > 0)
}
function taskEpic(r) {
  const rows = S.sheetRows[r.sheetId] ?? S.sheetRows[S.sheetId] ?? []
  const byId = new Map(rows.map((x) => [x.id, x]))
  // The card may be the task itself, or only its parent may be in the sheet list.
  let id = byId.has(r.id) ? r.id : (r.parentId ?? r.feat?.id)
  let guard = 0
  while (id && guard++ < 12) {
    const row = byId.get(id)
    if (!row) return null
    if (row.level === 'epic') return row
    id = row.parentId
  }
  return null
}
function filterBoard(d) {
  const chips = S.filters.labels.size || S.filters.owners.size || S.filters.commit.size || S.filters.kpis.size
  // All epics shows the whole component. One epic shows only that epic.
  // Labels and owners narrow those cards; they do not drop the epic choice.
  const allowed = S.epicRowAll || S.view === 'pinned' ? null : new Set(epicChoice())
  const columns = (d.columns ?? []).map((c) => ({
    ...c,
    rows: (c.rows ?? []).filter((r) => {
      if (allowed) {
        const epic = taskEpic(r)
        if (!epic || !allowed.has(epic.id)) return false
      }
      return rowPassesFeat(r) && rowPassesFilters(r)
    }),
  }))
  const rows = columns.flatMap((c) => c.rows)
  const pool = (d.columns ?? []).reduce((n, c) => n + (c.rows?.length ?? 0), 0)
  const doneLike = ['done', 'testing_done', 'automation_done']
  const byStage = Object.fromEntries(STAGES.map((st) => [st, rows.filter((r) => r.stage === st).length]))
  return {
    ...d,
    columns,
    shown: rows.length,
    total: chips ? pool : rows.length,
    summary: d.summary ? {
      ...d.summary,
      total: rows.length,
      byStage,
      blocked: rows.filter((r) => r.blocked).length,
      overdue: rows.filter((r) => r.overdue).length,
      dueSoon: rows.filter((r) => r.dueSoon).length,
      updated: rows.filter((r) => r.commentedSinceClear).length,
      donePct: rows.length ? Math.round((rows.filter((r) => doneLike.includes(r.stage ?? '')).length / rows.length) * 100) : 0,
    } : d.summary,
  }
}
async function viewKanban(opts = {}) {
  const seq = S.paintSeq
  const pinnedBoard = !!opts.pinned
  const wanted = S.pinEpic || S.boardEpicId || S.focusEpicId
  // Landing always loads the sheet, then the board. Do that on every visit,
  // including the click from an epic. Never paint a board kept from before.
  if (S.sheetId) {
    try {
      const loaded = (await api(`/api/sheets/${S.sheetId}/rows`)).rows
      if (seq !== S.paintSeq) return
      S.sheetRows[S.sheetId] = loaded
    } catch { /* the board request below is the list the cards come from */ }
  }
  if (pinnedBoard) await ensureEpicBoard()
  else if (!await ensureEpicBoard()) {
    if (!fresh(seq)) return
    useBoardScope(seq)
    topbar(['⊞ Kanban', 'spacer'])
    $('#view').innerHTML = ''
    $('#view').append(el('div', 'empty', 'Select an epic. Kanban shows that epic only.'))
    return
  }
  if (!fresh(seq)) return
  if (wanted) { S.boardEpicId = wanted; S.focusEpicId = wanted }
  useBoardScope(seq)
  const qs = new URLSearchParams()
  if (pinnedBoard) qs.set('pinned', '1')
  if (S.sheetId) qs.set('sheetIds', String(S.sheetId))
  const raw = await api('/api/board?' + qs)
  if (!fresh(seq)) return
  const d = filterBoard(raw)
  const boardRows = d.columns.flatMap((c) => c.rows)
  const kanbanUpdated = boardRows.filter((r) => r.commentedSinceClear).length
  topbar([pinnedBoard ? '📌 Pinned board' : '⊞ Kanban',
    { el: el('span', 'ekey', pinnedBoard
      ? `${boardRows.length} pinned card${boardRows.length === 1 ? '' : 's'} · hand-picked${S.filters.commit.size ? ' · commit: ' + [...S.filters.commit].join('+') : ', commit state ignored'}`
      : epicScopeLabel() + (S.filters.commit.size ? ' · commit: ' + [...S.filters.commit].join('+') : ` · ${boardRows.length} shown`)) },
    'spacer',
    { el: epicRowFilterNode(pinnedBoard ? 'pinned' : 'kanban') },
    { el: featFilterNode(featsOnEpic(d.feats ?? []), pinnedBoard ? 'pinned' : 'kanban') },
    { label: `✓ Clear comment status${kanbanUpdated ? ` (${kanbanUpdated})` : ''}`,
      title: 'One click: marks every current comment as seen. Nothing is deleted — rows commented on afterwards get their ✓ back.',
      onClick: async () => {
        if (S.epicSel.size === 1) {
          const only = [...S.epicSel][0]
          const res = await guard(() => api(`/api/sheets/${only}/comments/clear-status`, { method: 'POST' }), null)
          toast(res.note ?? 'Status cleared — ticks reset. Comments are kept.')
        } else {
          const res = await guard(() => api('/api/comments/clear-status', { method: 'POST' }), null)
          toast(`Ticks reset across ${res.sheets} epics. All ${res.kept} comments kept.`)
        }
        await refresh()
      } },
    ...jiraButtons({ label: `Kanban — ${epicSelLabel()}` }),
    { label: '⬇ Export', onClick: (e) => exportMenu(e) }])

  if (!fresh(seq)) return
  $('#view').classList.add('boardhost')
  // Cards are drawn from the full board at this moment, then again after the
  // release strip loads, so a clear that lands during that wait still shows
  // every task. A filtered payload with no cards is never the thing we draw.
  const paintBoard = (strip) => {
    const shown = filterBoard(raw)
    const shownRows = shown.columns.flatMap((c) => c.rows)
    const updated = shownRows.filter((r) => r.commentedSinceClear).length
    filterBar(shown.shown ?? shownRows.length, shown.total, ['commit', 'labels', 'owners'])
    const bar = $('#subbar')
    bar.append(el('span', null, `· ${updated}/${shownRows.length} updated since the last standup clear`))
    if (shown.notCommitted && !S.boardEpicId) {
      const note = el('span', null, `· ${shown.notCommitted} not committed — decide those on the Commit board`)
      note.style.opacity = '.75'
      bar.append(note)
    }
    const host = el('div', 'cols')
    for (const c of shown.columns ?? []) {
      const col = el('div', 'col')
      const h = el('h3')
      const bucket = STAGES.includes(c.id) ? c.id : stageForStatus(c.id)
      h.style.background = `var(--s-${bucket}-bg)`; h.style.color = `var(--s-${bucket}-fg)`
      h.append(el('span', null, STAGE_ICON[bucket] ?? ''), el('span', null, c.label), el('span', 'n', String(c.rows.length)))
      col.append(h)
      const items = el('div', 'items')
      for (const r of c.rows) {
        try { items.append(cardFor(r)) } catch (err) { console.error('card', r?.issueKey, err) }
      }
      if (!c.rows.length) items.append(el('div', 'empty', '—'))
      items.ondragover = (e) => e.preventDefault()
      items.ondrop = async (e) => {
        e.preventDefault()
        const id = Number(e.dataTransfer.getData('text/plain'))
        const row = shown.columns.flatMap((x) => x.rows).find((x) => x.id === id)
        if (row && row.statusName !== c.id && row.stage !== c.id) {
          await setStage(row, STAGES.includes(c.id) ? c.id : stageForStatus(c.id), STAGES.includes(c.id) ? undefined : c.id)
        }
      }
      col.append(items); host.append(col)
    }
    $('#view').innerHTML = ''
    if (strip) $('#view').append(strip)
    if (!pinnedBoard && shown.summary) {
      const sm = shown.summary
      const wrap = el('div', 'dashwrap' + (S.dashCollapsed ? ' collapsed' : ''))
    const head = el('div', 'dash-head')
    const tw = el('button', 'ti-twist', S.dashCollapsed ? '▸' : '▾')
    tw.title = S.dashCollapsed ? 'Expand the dashboard' : 'Collapse the dashboard'
    head.append(tw, el('span', 'ti-title', '📊 Dashboard'))
    // Collapsed, the headline numbers survive on one line.
    if (S.dashCollapsed) {
      const bits = [`${sm.total} total`, `${sm.donePct}% done`]
      if (sm.blocked) bits.push(`${sm.blocked} blocked`)
      if (sm.overdue) bits.push(`${sm.overdue} date missed`)
      head.append(el('span', 'ti-peek', bits.join(' · ')))
    }
    const toggle = () => {
      S.dashCollapsed = !S.dashCollapsed
      localStorage.setItem('dashCollapsed', S.dashCollapsed ? '1' : '0')
      go(S.view)
    }
    tw.onclick = toggle
    head.onclick = (e) => { if (e.target === head || e.target.classList.contains('ti-title') || e.target.classList.contains('ti-peek')) toggle() }
    wrap.append(head)
    if (!S.dashCollapsed) {
      const dash = el('div', 'dashstrip')
      const tile = (n, label, cls = '', title = '') => {
        const t = el('div', 'dtile' + (cls ? ' ' + cls : ''))
        if (title) t.title = title
        t.append(el('div', 'dnum', String(n)), el('div', 'dlbl', label))
        return t
      }
      dash.append(tile(sm.total, 'Total', 'dt-total', 'Cards shown under the current filters'))
      for (const st of Object.keys(sm.byStage)) {
        const t = tile(sm.byStage[st], STAGE_LABEL[st] ?? st, 'dt-stage')
        t.style.borderTopColor = `var(--s-${st}-br, var(--border))`
        dash.append(t)
      }
      dash.append(tile(sm.donePct + '%', 'Done', 'dt-total', 'done + testing done + automation done, as a share of shown cards'))
      if (sm.blocked) dash.append(tile(sm.blocked, 'Blocked', 'dt-bad'))
      if (sm.overdue) dash.append(tile(sm.overdue, 'Date missed', 'dt-bad'))
      if (sm.dueSoon) dash.append(tile(sm.dueSoon, 'Due soon', 'dt-warn'))
      wrap.append(dash)
    }
      $('#view').append(wrap)
    }
    if (!(shown.columns ?? []).length && (raw.total ?? 0) > 0) {
      $('#view').append(el('div', 'empty', 'No cards match this filter. Clear it to show every task on this epic.'))
    }
    $('#view').append(host)
    return shown
  }
  paintBoard(null)
  const strip = await businessStrip()
  if (!fresh(seq)) return
  paintBoard(strip)
}

/**
 * The executive story — up to four lines written by hand, shown above the
 * board. Not pinned cards: prose. The summary a standup opens with, owned by
 * whoever runs it.
 */
function storyScope() {
  const parts = []
  const epics = sheetEpics()
  const ids = epicChoice().slice().sort((a, b) => a - b)
  if (ids.length && ids.length < epics.length) parts.push('epic:' + ids.join(','))
  if (S.featSel.has(-1)) parts.push('feat:none')
  else {
    const feats = [...S.featSel].filter((x) => x > 0).sort((a, b) => a - b)
    if (feats.length) parts.push('feat:' + feats.join(','))
  }
  if (S.filters.labels.size) parts.push('label:' + [...S.filters.labels].sort().join(','))
  if (S.filters.owners.size) parts.push('owner:' + [...S.filters.owners].sort().join(','))
  if (S.filters.commit.size) parts.push('commit:' + [...S.filters.commit].sort().join(','))
  return parts.join('|')
}
function storyScopeLabel() {
  const bits = []
  const epics = sheetEpics()
  const ids = epicChoice()
  if (ids.length && ids.length < epics.length) bits.push(ids.length === 1
    ? (epics.find((e) => e.id === ids[0])?.summary ?? '1 epic')
    : `${ids.length} epics`)
  if (S.featSel.has(-1)) bits.push('no FEATs')
  else if ([...S.featSel].some((x) => x > 0)) bits.push(`${[...S.featSel].filter((x) => x > 0).length} FEATs`)
  if (S.filters.labels.size) bits.push([...S.filters.labels].join(', '))
  if (S.filters.owners.size) bits.push([...S.filters.owners].join(', '))
  if (S.filters.commit.size) bits.push([...S.filters.commit].join('+'))
  return bits.join(' · ')
}

function releaseBoardScope() {
  const ids = epicChoice().slice().sort((a, b) => a - b)
  return 'relboard:' + (ids.length ? ids.join(',') : 'all')
}

/** Release cards you name yourself. Same tile row as the Kanban dashboard, on Kanban and Gantt. */
async function businessStrip() {
  const board = releaseBoardScope()
  const d = await api('/api/story?scope=' + encodeURIComponent(board)).catch(() => null)
  const cards = d?.items ?? []
  const packs = await Promise.all(cards.map(async (card) => {
    const lines = await api('/api/story?scope=' + encodeURIComponent('relitem:' + card.id)).catch(() => null)
    return { card, items: lines?.items ?? [], max: lines?.max ?? null }
  }))
  const wrap = el('div', 'dashwrap' + (S.storyCollapsed ? ' collapsed' : ''))
  const head = el('div', 'dash-head')
  const tw = el('button', 'ti-twist', S.storyCollapsed ? '▸' : '▾')
  tw.title = S.storyCollapsed ? 'Expand the business dashboard' : 'Collapse the business dashboard'
  head.append(tw, el('span', 'ti-title', 'Business'))
  const scopeLabel = storyScopeLabel()
  head.append(el('span', 'ti-count', `${cards.length} release${cards.length === 1 ? '' : 's'}` + (scopeLabel ? ` · ${scopeLabel}` : '')))
  if (S.storyCollapsed && cards.length) head.append(el('span', 'ti-peek', cards.map((c) => c.text).join(' · ')))
  const toggle = () => {
    S.storyCollapsed = !S.storyCollapsed
    localStorage.setItem('storyCollapsed', S.storyCollapsed ? '1' : '0')
    go(S.view)
  }
  tw.onclick = toggle
  head.onclick = (e) => { if (e.target === head || e.target.classList.contains('ti-title') || e.target.classList.contains('ti-peek')) toggle() }
  wrap.append(head)
  if (S.storyCollapsed) return wrap

  const row = el('div', 'dashstrip')
  const editName = (node, card) => {
    const inp = el('input'); inp.value = card?.text ?? ''; inp.placeholder = 'Release name'; inp.maxLength = 80
    node.replaceWith(inp); inp.focus(); if (card) inp.select()
    let settled = false
    const finish = async (save) => {
      if (settled) return
      settled = true
      const text = inp.value.trim()
      try {
        if (save && card) await api(`/api/story/${card.id}`, { method: 'PATCH', body: { text } })
        else if (save && text) await api('/api/story', { method: 'POST', body: { text, scope: board } })
      } catch (e) { toast(e.message, 'err', 6000) }
      go(S.view)
    }
    inp.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false) }
    inp.onblur = () => finish(true)
  }
  for (const pack of packs) {
    const tile = el('div', 'dtile relcard')
    const x = el('button', 'relx', '✕')
    x.title = 'Delete this release'
    x.onclick = async (e) => {
      e.stopPropagation()
      await guard(() => api(`/api/story/${pack.card.id}`, { method: 'DELETE' }), null)
      go(S.view)
    }
    const name = el('button', 'relname', pack.card.text)
    name.title = 'Click to rename'
    name.onclick = () => editName(name, pack.card)
    tile.append(x, name)
    const editLine = (node, item) => {
      const inp = el('input'); inp.value = item?.text ?? ''; inp.placeholder = 'Top item'; inp.maxLength = 300
      node.replaceWith(inp); inp.focus(); if (item) inp.select()
      let settled = false
      const finish = async (save) => {
        if (settled) return
        settled = true
        const text = inp.value.trim()
        try {
          if (save && item) await api(`/api/story/${item.id}`, { method: 'PATCH', body: { text } })
          else if (save && text) await api('/api/story', { method: 'POST', body: { text, scope: 'relitem:' + pack.card.id } })
        } catch (e) { toast(e.message, 'err', 6000) }
        go(S.view)
      }
      inp.onkeydown = (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false) }
      inp.onblur = () => finish(true)
    }
    pack.items.forEach((item) => {
      const line = el('div', 'ti-line')
      const txt = el('button', 'ti-text', item.text)
      txt.onclick = () => editLine(txt, item)
      const rm = el('button', 'rowmenu', '✕')
      rm.title = 'Remove this line'
      rm.onclick = async () => { await guard(() => api(`/api/story/${item.id}`, { method: 'DELETE' }), null); go(S.view) }
      line.append(txt, rm)
      tile.append(line)
    })
    if (pack.max == null || pack.items.length < pack.max) {
      const add = el('button', 'ti-text blank', 'Add a line…')
      add.onclick = () => editLine(add, null)
      tile.append(add)
    }
    row.append(tile)
  }
  const addCard = el('button', 'dtile reladd')
  addCard.title = 'Add a release card'
  addCard.append(el('div', 'dnum', '+'), el('div', 'dlbl', 'Release'))
  addCard.onclick = () => editName(addCard, null)
  row.append(addCard)
  wrap.append(row)
  return wrap
}

/* ======================= GANTT ======================= *//* ======================= GANTT ======================= */
const DAYMS = 86400000

/** The Gantt's data-filter bar. It belongs to this epic's Gantt only. */
function buildGanttFilterBar(d, shownCount) {
  const fb = el('div', 'selbar')
  const active = S.featSel.size + S.filters.labels.size + S.filters.owners.size
  const cnt = el('span', null, `${shownCount} bars shown${active ? ' · filtered' : ''}`)
  if (active) cnt.title = 'This filter stays on this epic’s Gantt'
  fb.append(cnt)
  if (active) {
    const c = el('button', 'tb', 'clear all')
    c.onclick = () => {
      S.filters.labels = new Set()
      S.filters.owners = new Set()
      S.featSel = new Set()
      rememberFilters(); go('gantt')
    }
    fb.append(c)
  }
  return fb
}

/** Left edge is Start. Right edge is ETA (the due date), not the schedule end. */
/** Days the ETA sits after the End date. Any gap is a missed task. */
function missGap(r) {
  if (!r?.end || !r?.eta || r.end === r.eta) return null
  const ms = Date.parse(r.eta + 'T00:00:00Z') - Date.parse(r.end + 'T00:00:00Z')
  if (!Number.isFinite(ms) || ms === 0) return null
  return Math.round(ms / 86400000)
}
function missLabel(days) {
  return `missed ${Math.abs(days)}d`
}
function missTitle(r, days) {
  const way = days > 0 ? 'after' : 'before'
  return `ETA ${r.eta} is ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ${way} End ${r.end}`
}

function spanOf(r) {
  const start = r?.start || null
  const eta = r?.eta || r?.end || null
  return { start, eta }
}

function spanText(r) {
  const { start, eta } = spanOf(r)
  if (!start && !eta) return ''
  return `${start ?? '—'} → ${eta ?? '—'}`
}

function placedSpan(b) {
  const { start, eta } = spanOf(b)
  if (!start && !eta) return null
  const left = start && eta && eta < start ? eta : (start || eta)
  const right = start && eta && eta < start ? start : (eta || start)
  return { start, eta, left, right }
}

function filterGantt(d) {
  const chips = S.filters.labels.size || S.filters.owners.size || S.featSel.size || S.ganttKanbanOnly
  if (!chips) return d
  const byId = new Map(d.bars.map((b) => [b.id, b]))
  const keep = new Set()
  for (const r of d.bars) {
    if (r.level === 'epic' || r.level === 'feat') continue
    if (S.ganttKanbanOnly && r.committed !== 1) continue
    if (!rowPassesFeat(r) || !rowPassesFilters(r)) continue
    keep.add(r.id)
    let p = r.parentId
    let guard = 0
    while (p && guard++ < 12) { keep.add(p); p = byId.get(p)?.parentId }
  }
  const bars = d.bars.filter((b) => keep.has(b.id))
  const ids = new Set(bars.map((b) => b.id))
  return {
    ...d,
    bars,
    deps: (d.deps ?? []).filter((e) => ids.has(e.to)).map((e) => ({ ...e, inView: ids.has(e.from) })),
    criticalCount: bars.filter((b) => b.critical).length,
    undated: bars.filter((b) => !b.start && !b.eta).length,
    overdueCount: bars.filter((b) => b.overdue).length,
  }
}
async function viewGantt(opts = {}) {
  const seq = S.paintSeq
  const wanted = S.pinEpic || S.boardEpicId || S.focusEpicId
  if (!await ensureEpicBoard()) {
    if (!fresh(seq)) return
    useBoardScope(seq)
    topbar(['▭ Gantt', 'spacer'])
    $('#view').innerHTML = ''
    $('#view').append(el('div', 'empty', 'Select an epic. Gantt shows that epic only.'))
    return
  }
  if (!fresh(seq)) return
  if (wanted) { S.boardEpicId = wanted; S.focusEpicId = wanted }
  S.ganttColor = 'feat'
  useBoardScope(seq)
  const epicIds = epicChoice()
  const qs = new URLSearchParams({ scope: 'sheet', sheetId: String(S.sheetId), pull: 'all' })
  if (epicIds.length) qs.set('epicIds', epicIds.join(','))
  const raw = await api('/api/gantt?' + qs)
  if (!fresh(seq)) return
  const biz = await businessStrip()
  if (!fresh(seq)) return
  const d = filterGantt(raw)
  topbar(['▭ Gantt',
    { el: el('span', 'ekey', epicScopeLabel()) },
    'spacer',
    { el: epicRowFilterNode('gantt') },
    { el: featFilterNode(featsOnEpic(d.feats ?? [])) },
    { label: '⊞ Kanban items', pressed: S.ganttKanbanOnly,
      title: 'Show exactly what the Kanban shows — committed work only, with the same filters',
      onClick: () => { S.ganttKanbanOnly = !S.ganttKanbanOnly; go('gantt', { reuse: true }) } },
    { label: '⟳ Recompute', onClick: async () => { const r = await api('/api/schedule/recompute', { method: 'POST' }); toast(`Recomputed ${r.updated} rows · ${r.criticalPath.length} critical`); go('gantt') } },
    ...jiraButtons({ label: `Gantt — ${boardEpicName() ?? 'epic'}` }),
    { label: '⬇ Export', onClick: (e) => exportMenu(e) }])

  const bar = $('#subbar'); bar.hidden = false; bar.innerHTML = ''
  {
    // Critical path and slack are always-on information, not modes; the
    // colour scheme follows the scope. Only the deps overlay stays a toggle.
    const b = el('button', 'tb', 'Dependencies'); b.setAttribute('aria-pressed', String(S.showDeps))
    b.onclick = () => { S.showDeps = !S.showDeps; go('gantt', { reuse: true }) }; bar.append(b)
  }
  const pick = (label, options, sel, keyOf, labelOf) => {
    const b = el('button', 'tb', sel.size ? `${label}: ${sel.size}` : `${label} ▾`)
    b.setAttribute('aria-pressed', String(sel.size > 0))
    b.onclick = (e) => popover(e.currentTarget, (p, close) => {
      p.append(el('div', 'hd', label))
      if (!options.length) p.append(el('div', 'hd', 'None on this epic'))
      for (const o of options) {
        const k = keyOf(o)
        const btn = el('button')
        btn.append(el('span', null, sel.has(k) ? '☑' : '☐'), el('span', null, labelOf(o)))
        btn.onclick = () => {
          const cur = label === 'Labels' ? S.filters.labels : S.filters.owners
          cur.has(k) ? cur.delete(k) : cur.add(k)
          rememberFilters(); close(); go('gantt', { reuse: true })
        }
        p.append(btn)
      }
      if (sel.size) {
        p.append(el('div', 'sep'))
        const c = el('button', null, 'Clear')
        c.onclick = () => {
          if (label === 'Labels') S.filters.labels = new Set()
          else S.filters.owners = new Set()
          rememberFilters(); close(); go('gantt', { reuse: true })
        }
        p.append(c)
      }
    })
    bar.append(b)
  }
  pick('Labels', knownLabels().map((name) => ({ name })), S.filters.labels, (l) => l.name, (l) => l.name)
  pick('Owner', knownOwners(rowsInScope()), S.filters.owners, (o) => o.name, (o) => o.displayName)
  for (const z of ['day', 'week', 'month']) {
    const b = el('button', 'tb', z); b.setAttribute('aria-pressed', String(S.ganttZoom === z))
    b.onclick = () => { S.ganttZoom = z; go('gantt', { reuse: true }) }; bar.append(b)
  }
  bar.append(el('span', null,
    `${d.bars.length} bars · ${d.criticalCount} critical · ${d.undated} undated · ${d.holidays.length} holidays`
    + (S.ganttKanbanOnly ? ' · Kanban items only' : '')))
  if (d.overdueCount) {
    const w = el('span', 'late-pill', `⚠ ${d.overdueCount} overdue`)
    bar.append(w)
  }

  const bars = d.bars
  const dated = bars.filter((b) => placedSpan(b))
  if (!dated.length) {
    const active = S.featSel.size + S.filters.labels.size + S.filters.owners.size
    if (!fresh(seq)) return
    $('#view').innerHTML = ''
    $('#view').classList.add('gantthost')
    if (biz) $('#view').append(biz)
    $('#view').append(el('div', 'empty', active
      ? 'No bars match the current filters — clear or loosen them below.'
      : 'Nothing scheduled yet.'))
    $('#view').append(buildGanttFilterBar(d, 0))
    return
  }
  const min = new Date(Math.min(...dated.map((b) => +new Date(placedSpan(b).left))) - 3 * DAYMS)
  const max = new Date(Math.max(...dated.map((b) => +new Date(placedSpan(b).right))) + 6 * DAYMS)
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
  for (const [w, t] of [[30, '#'], [220, 'Summary'], [72, 'Start'], [72, 'ETA'], [56, 'Pred'], [40, 'Dur']]) {
    const c = el('div', 'gcell', t); c.style.cssText = `width:${w}px;flex:none`; lh.append(c)
  }
  left.append(lh)
  for (const b of bars) {
    const r = el('div', 'grow')
    const cell = (w, txt, cls) => { const c = el('div', 'gcell' + (cls ? ' ' + cls : ''), txt); c.style.cssText = `width:${w}px;flex:none`; return c }
    r.append(cell(30, String(b.serial ?? ''), 'mono'))
    const sm = el('div', 'gcell'); sm.style.cssText = 'width:220px;flex:none'
    const dot = el('span', 'bar-dot'); dot.style.cssText = `background:${barColorFor(b)};margin-right:5px`
    sm.append(dot)
    if (b.issueKey) sm.append(keyLink(b.issueKey, 'key'))
    let d = 0
    for (let p = b.parentId, guard = 0; p && guard < 10; guard++) { d++; p = bars.find((x) => x.id === p)?.parentId }
    const mark = b.level === 'epic' ? '◆ ' : b.level === 'feat' ? '▸ ' : '↳ '
    sm.append(el('span', null, '  '.repeat(d) + mark + (b.spawnTemplate ? '⤷' : '') + b.summary))
    sm.title = rowName(b); r.append(sm)
    const { start: spanStart, eta: spanEta } = spanOf(b)
    const scell = cell(72, spanStart ?? '—', 'mono')
    scell.style.cursor = 'pointer'
    scell.title = 'Edit start'
    scell.onclick = (e) => { e.stopPropagation(); scheduleModal(b, 'start') }
    r.append(scell)
    const ecell = cell(72, spanEta ?? '—', 'mono')
    ecell.style.cursor = 'pointer'
    ecell.title = 'Edit ETA'
    const gap = missGap(b)
    if (gap != null) {
      ecell.style.background = 'var(--warn-bg)'
      ecell.style.color = 'var(--warn-fg)'
      ecell.title = missTitle(b, gap)
      ecell.textContent = `${spanEta} · ${missLabel(gap)}`
    }
    ecell.onclick = (e) => { e.stopPropagation(); etaModal(b) }
    r.append(ecell)
    const pc = cell(56, b.predecessors.map((p) => p.token + (p.type === 'FS' ? '' : p.type)).join(','), 'mono')
    pc.style.cursor = 'pointer'; pc.title = 'Edit predecessors'
    pc.onclick = (e) => predEditor(e.currentTarget, b)
    r.append(pc)
    const dc = cell(40, b.duration != null ? b.duration + 'd' : '', 'mono')
    dc.style.cursor = 'pointer'; dc.onclick = () => scheduleModal(b); r.append(dc)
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
    const place = placedSpan(b)
    if (!place) {
      const t = mk('text', { x: 6, y: y + 10 }); t.textContent = '⚠ undated — set a start and an ETA'
      t.setAttribute('fill', 'var(--warn-fg)'); svg.append(t); continue
    }
    const x0 = x(place.left), x1 = x(place.right) + px, w = Math.max(x1 - x0, 3)
    const isParent = bars.some((o) => o.parentId === b.id) || b.level === 'epic'
    const derived = isParent && b.duration == null
    const color = barColorFor(b)

    const rect = mk('rect', { x: x0, y, width: w, height: 14, rx: 3 })
    const doneish = ['done', 'testing_done', 'automation_done'].includes(b.stage)
    if (derived) { rect.setAttribute('fill', 'none'); rect.setAttribute('stroke', color); rect.setAttribute('stroke-dasharray', '3 2') }
    else if (b.stage === 'to_start') { rect.setAttribute('fill', 'var(--bg)'); rect.setAttribute('stroke', color) }
    else { rect.setAttribute('fill', color); rect.setAttribute('opacity', doneish ? '1' : '0.82') }
    if (b.committed !== 1) rect.setAttribute('opacity', '0.4')
    rect.setAttribute('stroke-width', b.critical ? '2.5' : '1')
    if (b.critical) rect.setAttribute('stroke', 'var(--blocked-br)')
    rect.style.cursor = 'pointer'
    rect.onclick = () => scheduleModal(b)
    const ti = mk('title')
    const gap = missGap(b)
    ti.textContent = `${rowName(b)}\nStart ${place.start ?? '—'} → ETA ${place.eta ?? '—'}${b.end ? ` · End ${b.end}` : ''}${b.duration != null ? ` · ${b.duration}d` : ''}\nstage ${b.stage} · slack ${b.slack ?? '—'}d${b.critical ? ' · CRITICAL' : ''}${gap != null ? `\n${missTitle(b, gap)}` : ''}${derived ? '\n(derived from children)' : ''}\nclick to edit`
    rect.append(ti); svg.append(rect)
    if (gap != null && !b.blocked) {
      rect.setAttribute('stroke', 'var(--warn-br)')
      rect.setAttribute('stroke-width', '2.5')
    }
    if (b.overdue) {
      // Past its ETA and unfinished: outline red and mark how far over.
      rect.setAttribute('stroke', 'var(--blocked-br)')
      rect.setAttribute('stroke-width', '2')
      const t = mk('text', { x: x1 + 4, y: y + 11 })
      t.textContent = `⚠ ${b.overdueDays}d`
      t.setAttribute('fill', 'var(--blocked-fg)')
      t.setAttribute('font-weight', '600')
      svg.append(t)
    }
    if (gap != null) {
      const t = mk('text', { x: x1 + (b.overdue ? 42 : 4), y: y + 11 })
      t.textContent = missLabel(gap)
      t.setAttribute('fill', 'var(--warn-fg)')
      t.setAttribute('font-weight', '600')
      svg.append(t)
    }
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
      const toPlace = to ? placedSpan(to) : null
      if (!toPlace) continue
      const ty = HH + idx.get(e.to) * RH + 13, txp = x(toPlace.left)
      if (!e.inView) {
        svg.append(mk('path', { d: `M ${Math.max(txp - 24, 2)} ${ty} L ${txp - 3} ${ty}` }, 'dep cross'))
        const t = mk('text', { x: Math.max(txp - 22, 2), y: ty - 4 }); t.textContent = '↗ other epic'
        t.setAttribute('fill', 'var(--accent)'); svg.append(t); continue
      }
      const from = bars.find((b) => b.id === e.from)
      const fromPlace = from ? placedSpan(from) : null
      if (!fromPlace) continue
      const fy = HH + idx.get(e.from) * RH + 13
      const fromStart = e.type === 'SS' || e.type === 'SF'
      const fx = fromStart ? x(fromPlace.left) : x(fromPlace.right) + px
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
  if (!fresh(seq)) return
  $('#view').innerHTML = ''
  $('#view').classList.add('gantthost')
  if (biz) $('#view').append(biz)
  $('#view').append(host)

  // (filter bar is built by buildGanttFilterBar below, so the zero-result
  //  state still shows it — a filter you cannot see is a filter you cannot
  //  clear, which reads as "my chart is broken")
  const fb = buildGanttFilterBar(d, bars.length)
  $('#view').append(fb)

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
  }
  legend.append(el('span', null, '· bar runs from Start to ETA · amber = End and ETA differ (missed) · hollow = derived · faded = not committed · ⚠ red = past its ETA · blue dashed = cross-epic · solid arrow = the predecessor driving the date · click a bar to edit'))
  lg.append(legend); $('#view').append(lg)
}

/* ======================= GIT (⎇) ======================= */
async function viewGit() {
  const seq = S.paintSeq
  try { S.admin = (await api('/api/admin/session')).admin } catch { S.admin = false }
  const st = await api('/api/git/status')
  topbar(['⎇ Git dashboard',
    { el: el('span', 'ekey', st.tokenConfigured ? `token: ${st.ghLogin}` : 'no token yet') },
    'spacer',
    S.admin ? null : { label: 'Admin sign in', primary: true, onClick: adminLogin },
  ].filter(Boolean))

  const body = el('div', 'admbody'); body.style.maxWidth = '960px'
  const H = (t, hint) => { body.append(el('h3', null, t)); if (hint) body.append(el('p', 'hint', hint)) }

  H('GitHub token', 'One token reads every repo here. Verified against api.github.com before it is saved, encrypted at rest like the Jira PAT, and never readable back.')
  if (st.tokenConfigured) {
    const bits = [`Connected as ${st.ghLogin}`, `fingerprint ${st.fingerprint}`,
      `verified ${new Date(st.verifiedAt).toLocaleString()}`]
    if (st.daysToExpiry != null) bits.push(`expires in ${st.daysToExpiry}d`)
    const kind = st.lastError ? 'err' : (st.daysToExpiry != null && st.daysToExpiry < 14 ? 'warn' : 'ok')
    body.append(el('div', `note ${kind}`,
      st.lastError ? `${st.lastError} (was ${st.ghLogin}, fingerprint ${st.fingerprint})` : bits.join(' · ')))
  }
  // The token is entered at setup and never asked for again while healthy.
  // The field exists on this page ONLY when there is no token, it has died
  // (401 during parsing), or it is inside the renewal window.
  const needsToken = !st.tokenConfigured || !!st.lastError
    || (st.daysToExpiry != null && st.daysToExpiry < 14)
  if (needsToken) {
    const trow = el('div', 'inline')
    const tin = el('input'); tin.type = 'password'
    tin.placeholder = st.tokenConfigured ? 'Paste the replacement token' : 'ghp_… or a fine-grained token'
    tin.style.minWidth = '320px'
    const tbtn = el('button', 'tb primary', st.tokenConfigured ? 'Verify & replace' : 'Verify & save')
    tbtn.onclick = async () => {
      if (!tin.value.trim()) return toast('Paste a token first.', 'err')
      await guard(() => api('/api/git/token', { method: 'PUT', body: { token: tin.value.trim() } }),
        (r) => `Token verified — ${r.ghLogin}`)
      viewGit()
    }
    trow.append(tin, tbtn); body.append(trow)
  }

  H('Repositories', 'Commits are parsed from the default branch. A commit whose subject mentions an issue key (e.g. PROJ-461) is attached to that row as a link, and — since landing on the default branch means merged — the row advances to Done. Blocked rows are never auto-advanced, finished rows are never touched, and follow-up tickets are never auto-spawned from a merge: that prompt is for a human. When Jira is connected the same advance is queued as a Jira transition.')
  const tbl = el('table', 'list')
  tbl.innerHTML = '<thead><tr><th>Repo</th><th>Schedule</th><th>Last parse</th><th>Commits</th><th>Matched</th><th></th><th></th></tr></thead><tbody></tbody>'
  for (const r of st.repos) {
    const tr = el('tr')
    const a = el('a', null, `${r.owner}/${r.name}`)
    a.href = `https://github.com/${r.owner}/${r.name}`; a.target = '_blank'; a.rel = 'noreferrer'
    const c1 = el('td'); c1.append(a); tr.append(c1)
    const sel = el('select')
    for (const [v, label] of [['', 'on demand'], ['15', 'every 15 min'], ['60', 'hourly'], ['360', 'every 6 h'], ['1440', 'daily']]) {
      const o = el('option', null, label); o.value = v
      if (String(r.parse_interval_min ?? '') === v) o.selected = true
      sel.append(o)
    }
    sel.onchange = async () => {
      await guard(() => api(`/api/git/repos/${r.id}`, { method: 'PATCH', body: { intervalMin: sel.value ? Number(sel.value) : null } }),
        sel.value ? `Scheduled every ${sel.options[sel.selectedIndex].text.replace('every ', '')}` : 'On demand only')
    }
    const c2 = el('td'); c2.append(sel); tr.append(c2)
    const lastTd = el('td', 'mono', r.last_parsed_at ? new Date(r.last_parsed_at).toLocaleString() : 'never')
    if (r.last_status === 'error') { lastTd.append(el('div', 'late', 'error')); lastTd.title = r.last_error ?? '' }
    tr.append(lastTd)
    tr.append(el('td', 'mono', String(r.commit_count)), el('td', 'mono', String(r.matched_count)))
    const pTd = el('td'); const pb = el('button', 'tb', '⟳ Parse now')
    pb.onclick = async () => {
      pb.disabled = true; pb.textContent = 'Parsing…'
      try {
        const res = await api(`/api/git/repos/${r.id}/parse`, { method: 'POST' })
        const adv = res.advanced?.length ? ` · ${res.advanced.join(', ')} → Done` : ''
        const held = res.held?.length ? ` · ${res.held.join(', ')} merged but blocked — left for you` : ''
        const closed = res.jiraClosed?.length ? ` · closed in Jira: ${res.jiraClosed.join(', ')}` : ''
        const jerr = res.jiraErrors?.length ? ` · not closed: ${res.jiraErrors.join('; ')}` : ''
        const prs = res.prs ? ` · ${res.prs} PRs` : ''
        toast(`${r.owner}/${r.name}: ${res.fetched} new commits${prs} · ${res.linked} linked${adv}${held}${closed}${jerr}`, jerr ? 'warn' : 'ok', 8000)
      } catch (e) { toast(e.message, 'err', 7000) }
      viewGit()
    }
    pTd.append(pb); tr.append(pTd)
    const dTd = el('td'); const db = el('button', 'tb', '✕'); db.style.padding = '0 7px'
    db.title = 'Remove repo (parsed commits are removed too)'
    db.onclick = async () => { await guard(() => api(`/api/git/repos/${r.id}`, { method: 'DELETE' }), 'Repo removed'); viewGit() }
    dTd.append(db); tr.append(dTd)
    tbl.querySelector('tbody').append(tr)
  }
  if (!st.repos.length) {
    const tr = el('tr')
    const td = el('td', null, 'No repos yet.')
    td.colSpan = 7
    tr.append(td)
    tbl.querySelector('tbody').append(tr)
  }
  body.append(tbl)
  const arow = el('div', 'inline')
  const rin = el('input'); rin.placeholder = 'owner/name or https://github.com/owner/name'; rin.style.minWidth = '320px'
  const schedSel = el('select')
  for (const [v, label] of [['', 'on demand'], ['15', 'every 15 min'], ['60', 'hourly'], ['360', 'every 6 h'], ['1440', 'daily']]) {
    const o = el('option', null, label); o.value = v; schedSel.append(o)
  }
  const ab = el('button', 'tb primary', '+ Add repo')
  const addRepo = async () => {
    if (!rin.value.trim()) return
    await guard(() => api('/api/git/repos', { method: 'POST', body: { repo: rin.value.trim(), intervalMin: schedSel.value ? Number(schedSel.value) : null } }),
      (r) => `Added ${r.owner}/${r.name} (${r.defaultBranch})`)
    rin.value = ''
    viewGit()
  }
  rin.onkeydown = (e) => { if (e.key === 'Enter') addRepo() }
  ab.onclick = addRepo
  arow.append(rin, schedSel, ab); body.append(arow)

  if (S.boot.demo && S.admin) {
    H('Try it (demo)', 'Feeds a fabricated merged commit through the real parser. Use a visible key, e.g. "PROJ-611 wire usage ingest" — watch the row turn Done and gain a 🔗.')
    const srow = el('div', 'inline')
    const sin = el('input'); sin.placeholder = 'PROJ-611 wire usage ingest into billing'; sin.style.minWidth = '340px'
    const sb = el('button', 'tb primary', 'Simulate merged commit')
    const simulate = async () => {
      if (!sin.value.trim()) return
      const res = await guard(() => api('/api/git/simulate', { method: 'POST', body: { message: sin.value.trim() } }), null)
      const adv = res.advanced?.length ? ` · ${res.advanced.join(', ')} → Done` : ''
      const held = res.held?.length ? ` · ${res.held.join(', ')} blocked, not advanced` : ''
      toast(`Commit ${res.sha} parsed · ${res.linked} linked${adv}${held}`, 'ok', 8000)
      sin.value = ''
      viewGit()
    }
    sin.onkeydown = (e) => { if (e.key === 'Enter') simulate() }
    sb.onclick = simulate
    srow.append(sin, sb); body.append(srow)
  }

  const commits = (await api('/api/git/commits' + (S.gitMergesOnly ? '?merges=1' : ''))).commits
  const merges = commits.filter((c) => c.is_merge)
  H('Recent activity', 'Latest across all repos — merges are what actually landed; rows with a key chip were linked automatically.')
  const frow = el('div', 'inline')
  const mt = el('button', 'tb', S.gitMergesOnly ? 'Showing merges only' : 'Merges only')
  mt.setAttribute('aria-pressed', String(!!S.gitMergesOnly))
  mt.onclick = () => { S.gitMergesOnly = !S.gitMergesOnly; viewGit() }
  frow.append(mt, el('span', null, `${commits.length} shown · ${merges.length} merges`))
  body.append(frow)
  const ct = el('table', 'list')
  ct.innerHTML = '<thead><tr><th></th><th>Commit</th><th>Repo</th><th>Author</th><th>When</th><th>Issue keys</th></tr></thead><tbody></tbody>'
  const rel = (t) => {
    if (!t) return '—'
    const d = Math.round((Date.now() - t) / 3_600_000)
    return d < 1 ? 'just now' : d < 24 ? `${d}h ago` : `${Math.round(d / 24)}d ago`
  }
  for (const c of commits.slice(0, 40)) {
    const tr = el('tr')
    const badge = el('td')
    if (c.is_merge) { const b = el('span', 'chip upd', c.kind === 'pr' ? 'merged' : '⇄ merge'); b.title = 'Merged — this landed and satisfies the close gate'; badge.append(b) }
    else badge.append(el('span', 'chip blank', c.kind === 'pr' ? 'pr' : 'commit'))
    tr.append(badge)
    const m = el('td'); const ca = el('a', null, c.message.slice(0, 60)); ca.href = c.url; ca.target = '_blank'; ca.rel = 'noreferrer'
    m.append(el('span', 'key', c.sha.slice(0, 7) + ' '), ca); tr.append(m)
    tr.append(el('td', 'mono', `${c.owner}/${c.name}`))
    tr.append(el('td', null, c.author ?? '—'))
    const wt = el('td', 'mono', rel(c.committed_at))
    wt.title = c.committed_at ? new Date(c.committed_at).toLocaleString() : ''
    tr.append(wt)
    const kt = el('td')
    for (const k of JSON.parse(c.issue_keys)) kt.append(keyLink(k, 'chip upd'))
    if (kt.children.length === 0) kt.append(el('span', 'chip blank', '—'))
    tr.append(kt)
    ct.querySelector('tbody').append(tr)
  }
  body.append(commits.length ? ct : el('div', 'note warn',
    S.gitMergesOnly ? 'No merges parsed yet.' : 'No commits parsed yet — add a repo and press Parse now.'))

  const host = el('div'); host.style.cssText = 'overflow:auto;height:100%'
  host.append(body)
  if (!fresh(seq)) return
  $('#view').innerHTML = ''; $('#view').append(host)
}

/* ======================= ADMIN ======================= */
async function viewAdmin() {
  const seq = S.paintSeq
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
  if (!fresh(seq)) return
  $('#view').innerHTML = ''; $('#view').append(host)
  if (!S.admin) {
    body.append(el('h3', null, 'Admin sign-in required'))
    body.append(el('p', 'hint', 'This dashboard holds the Jira token and the shared KPI, label and holiday catalogs, so it is the one enforced boundary in v1. Sign in to edit.'))
    const b = el('button', 'tb primary', 'Sign in'); b.onclick = adminLogin
    body.append(b)
    body.append(el('div', 'note warn', 'Default admin credentials: panacea / panacea. Change them after first sign-in.'))
    return
  }
  await admPanel(body)
}

function adminLogin() {
  modal((m, close) => {
    m.append(el('h3', null, 'Admin sign-in'))
    const un = el('input'); un.placeholder = 'Username'; un.autocomplete = 'username'
    const pw = el('input'); pw.type = 'password'; pw.placeholder = 'Password'; pw.autocomplete = 'current-password'
    m.append(el('label', null, 'Username'), un, el('label', null, 'Password'), pw)
    const note = el('div', 'note warn', 'Separate from the identity cookie, and short-lived — 1h idle.')
    m.append(note)
    const a = el('div', 'acts')
    const c = el('button', 'tb', 'Cancel'); c.onclick = close
    const y = el('button', 'tb primary', 'Sign in')
    const submit = async () => {
      try { await api('/api/admin/login', { method: 'POST', body: { username: un.value, password: pw.value } }); close(); S.admin = true; toast('Signed in'); viewAdmin() }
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
    // ---- auto month labels (§17.10): end date → pan-dec-2026 ----
    {
      const cfg = await api('/api/admin/month-labels')
      body.append(el('h3', null, 'Auto month labels'))
      body.append(el('p', 'hint',
        'When on, every task and subtask automatically carries a label for its START month — start 01-12-2026 with prefix "pan" → "pan-dec-2026" (switch the basis to the end month if you bucket by due date). The label follows the date when the schedule moves; labels you add by hand are never touched. A PREFIX IS REQUIRED — with no prefix, nothing is stamped.'))
      const rowEl = el('div'); rowEl.style.cssText = 'display:flex;gap:8px;align-items:center;margin:6px 0 14px;flex-wrap:wrap'
      const chk = el('input'); chk.type = 'checkbox'; chk.checked = !!cfg.enabled; chk.id = 'mlchk'
      const lbl = el('label', null, 'Enabled'); lbl.htmlFor = 'mlchk'
      const inp = el('input'); inp.value = cfg.prefix ?? ''; inp.placeholder = 'prefix, e.g. pan'
      inp.style.cssText = 'width:140px;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:12px var(--mono)'
      const basis = el('select')
      basis.style.cssText = 'padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font-size:12px'
      for (const [v, t] of [['start', 'by start month'], ['end', 'by end month']]) {
        const o = el('option', null, t); o.value = v; if ((cfg.basis ?? 'start') === v) o.selected = true
        basis.append(o)
      }
      const preview = el('span', 'hint', '')
      const upd = () => { preview.textContent = inp.value.trim() ? '→ ' + inp.value.trim().toLowerCase() + '-dec-2026' : '(no prefix — stamping off)' }
      inp.oninput = upd; upd()
      const save = el('button', 'tb', 'Save')
      save.onclick = async () => {
        const r = await guard(() => api('/api/admin/month-labels', {
          method: 'PUT', body: { enabled: chk.checked, prefix: inp.value.trim(), basis: basis.value },
        }), null)
        if (r) { toast(r.enabled ? `Month labels on (${basis.value} month) — ${r.changed} row${r.changed === 1 ? '' : 's'} stamped` : 'Month labels off'); go('admin') }
      }
      rowEl.append(chk, lbl, inp, basis, preview, save)
      body.append(rowEl)
    }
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
    // ---- working-day length: lets durations be entered in hours ----
    {
      const wh = await api('/api/admin/work-hours')
      body.append(el('h3', null, 'Working day length'))
      body.append(el('p', 'hint', 'Durations can be typed in hours (e.g. "12h" in the Dates dialog); they span the calendar at this many working hours per day — 12h at 8h/day covers 2 days.'))
      const rowEl = el('div'); rowEl.style.cssText = 'display:flex;gap:8px;align-items:center;margin:6px 0 14px'
      const inp = el('input'); inp.type = 'number'; inp.min = '1'; inp.max = '24'; inp.value = String(wh.hoursPerDay)
      inp.style.cssText = 'width:80px;padding:5px 8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg)'
      const save = el('button', 'tb', 'Save')
      save.onclick = async () => {
        const r = await guard(() => api('/api/admin/work-hours', { method: 'PUT', body: { hoursPerDay: Number(inp.value) } }), null)
        if (r) { toast(`Working day = ${r.hoursPerDay}h · ${r.rescheduled} rows rescheduled`); go('admin') }
      }
      rowEl.append(inp, el('span', 'hint', 'hours per working day'), save)
      body.append(rowEl)
    }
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
  m.append(el('h3', null, 'Add component'))
  m.append(el('div', 'step', 'A sheet is a Jira component. Accept one from the project. Every epic you add belongs to that component.'))
  const note = el('div', 'note', 'Loading components from Jira…')
  const sel = el('select')
  sel.style.cssText = 'width:100%;margin:8px 0'
  m.append(note, sel)
  const a = el('div', 'acts')
  const c = el('button', 'tb', 'Cancel'); c.onclick = close
  const y = el('button', 'tb primary', 'Accept')
  y.disabled = true
  y.onclick = async () => {
    const opt = sel.selectedOptions[0]
    if (!opt?.value) return toast('Pick a component.', 'err')
    close()
    const r = await guard(() => api('/api/sheets', {
      method: 'POST',
      body: { component: { id: opt.value, name: opt.dataset.name } },
    }), 'Component added')
    S.sheetId = r.sheetId
    S.view = 'sheet'
    await reload()
  }
  a.append(c, y); m.append(a)
  api('/api/jira/components').then((d) => {
    const fresh = (d.components ?? []).filter((x) => !x.added)
    if (!fresh.length) {
      note.textContent = (d.components ?? []).length
        ? 'Every component from Jira is already a sheet.'
        : `Jira returned no components for ${d.projectKey}.`
      return
    }
    note.textContent = `${fresh.length} components in ${d.projectKey}. Accept one to make it a sheet.`
    for (const comp of fresh) {
      const o = el('option', null, comp.name)
      o.value = comp.id
      o.dataset.name = comp.name
      sel.append(o)
    }
    y.disabled = false
  }).catch((e) => {
    note.className = 'note err'
    note.textContent = e.message
  })
})

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    const f = $('#railhdr input')
    if (f) { e.preventDefault(); if (S.railCollapsed) toggleRail(); f.focus(); f.select() }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === '\\') { e.preventDefault(); toggleRail() }
})
$('#railtoggle').onclick = toggleRail

boot().catch((e) => { $('#view').innerHTML = `<div class="empty">${esc(e.message)}</div>` })
