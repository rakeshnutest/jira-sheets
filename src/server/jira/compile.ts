/**
 * The push compiler: one Chia row in → an ORDERED GROUP of Jira DC REST v2
 * calls out, driven entirely by the mapping in config/jira.mapping.ts.
 *
 * This is the whole Jira write-path design (§17.7): Chia never assumes a
 * field exists in Jira. Every Chia field goes through a mapping rule that
 * says where it lands — a native field, a custom field, a label, a comment,
 * a transition, an issue link, or nowhere (skip, with the reason reported).
 * One Chia change can therefore expand to several calls: creating a task
 * that carries a link is ① POST /issue ② POST /issue/{key}/comment, in one
 * group with explicit sequence numbers.
 *
 * Pure function — no DB, no fetch — so it is unit-testable and the same
 * compile serves payload export today and live replay later.
 */

export type JiraTarget =
  | { kind: 'field'; id: string }
  | { kind: 'namefield'; id: string }
  | { kind: 'customfield'; id: string }
  | { kind: 'label'; template?: string }
  | { kind: 'comment'; template: string }
  | { kind: 'transition' }
  | { kind: 'issuelink'; linkType: string }
  | { kind: 'skip'; reason: string }

export type MappingRule = {
  chia: string
  levels?: string[]       // default: every level
  linkType?: string       // links only: match a specific link type (design, pr, …)
  to: JiraTarget
  /**
   * Mandatory at creation time — company-specific. `true` = required on every
   * level this rule covers; a level list = required there only. A row cannot
   * be SAVED in Chia while a required field is empty (400 missing_required),
   * so nothing reaches the push compiler half-filled. Admins can override at
   * runtime via PUT /api/admin/required-fields without touching this file.
   */
  required?: boolean | string[]
  note?: string
}

export type JiraOp = {
  group: string           // row:<id> — every call for one Chia row shares it
  seq: number             // replay order inside the group
  op: 'create' | 'update' | 'comment' | 'transition' | 'issuelink'
  rowId: number
  key: string | null      // null = the issue does not exist yet; later calls use {createdKey}
  summary: string
  chiaFields: string[]    // which Chia fields produced this call
  method: 'POST' | 'PUT'
  path: string
  body: unknown
  note?: string
}

export type SkipReport = { rowId: number; chia: string; reason: string }

export type CompileRow = {
  id: number
  level: string
  issueKey: string | null
  summary: string
  description: string | null
  stage: string | null
  start: string | null
  end: string | null
  labels: string[]
  dirty: number
  dirtyFields: string[]
  values: Record<string, unknown>
  predecessors: Array<{ issueKey: string | null; serial: number | null; type: string; lag: number }>
}

export type CompileInput = {
  projectKey: string
  epicKey: string | null          // the sheet's epic issue key
  row: CompileRow
  pendingComments: string[]       // comment bodies not yet posted
  mapping: MappingRule[]
  issueTypeIds: Record<string, string>   // level → issuetype id (or __TODO__)
  epicNameField: string           // __TODO_CF_EPIC_NAME__
  epicLinkField: string           // __TODO_CF_EPIC_LINK__
}

/** {placeholders} in comment/label templates. */
const fill = (template: string, slots: Record<string, unknown>) =>
  template.replace(/\{(\w+)\}/g, (_, k: string) => String(slots[k] ?? ''))

/** Pull a human value out of the cell shapes ({value}, {name,displayName}, scalars). */
const valText = (v: unknown): string => {
  if (v == null) return ''
  if (typeof v !== 'object') return String(v)
  const o = v as Record<string, unknown>
  return String(o['value'] ?? o['displayName'] ?? o['name'] ?? o['url'] ?? JSON.stringify(v))
}

const match = (rules: MappingRule[], chia: string, level: string, linkType?: string): MappingRule | null =>
  rules.find((r) =>
    r.chia === chia
    && (!r.levels || r.levels.includes(level))
    && (r.linkType === undefined || r.linkType === linkType),
  ) ?? null

const PLACEHOLDER = /__TODO_[A-Z0-9_]+__/

/** A mapped field that cannot be written: the id was never filled in for this Jira. */
export function fieldUnavailable(id: string | undefined): boolean {
  return !id || PLACEHOLDER.test(id)
}

function linkFallback(type: string, slots: Record<string, unknown>): string {
  const template = type === 'design' ? 'Design doc / PRD: {url}' : '{type}: {url} — {title}'
  return fill(template, slots)
}

/**
 * Where one link actually goes. A comment rule is posted as written. A field
 * rule is used only when that field exists; otherwise the link is a comment,
 * because Jira has nowhere else to put it.
 */
export function linkDelivery(
  mapping: MappingRule[],
  level: string,
  link: { type?: string; url: string; title?: string },
): { kind: 'comment'; body: string } | { kind: 'field'; id: string; value: string; comment: string } | { kind: 'skip'; reason: string } | null {
  const type = link.type || 'other'
  const slots = { url: link.url, title: link.title || link.url, type }
  const comment = linkFallback(type, slots)
  const rule = match(mapping, 'links', level, type)
  if (!rule) return { kind: 'comment', body: comment }
  if (rule.to.kind === 'skip') return { kind: 'skip', reason: rule.to.reason }
  if (rule.to.kind === 'comment') return { kind: 'comment', body: fill(rule.to.template, slots) }
  if ((rule.to.kind === 'customfield' || rule.to.kind === 'field') && !fieldUnavailable(rule.to.id)) {
    return { kind: 'field', id: rule.to.id, value: link.url, comment }
  }
  return { kind: 'comment', body: comment }
}

/** The comment body the mapping prescribes, or null when that field is not a comment. */
export function renderComment(
  mapping: MappingRule[],
  level: string,
  chia: string,
  slots: Record<string, unknown>,
  linkType?: string,
): string | null {
  if (chia === 'links') {
    const delivered = linkDelivery(mapping, level, {
      type: linkType,
      url: String(slots['url'] ?? ''),
      title: slots['title'] == null ? undefined : String(slots['title']),
    })
    return delivered?.kind === 'comment' ? delivered.body : null
  }
  const rule = match(mapping, chia, level, linkType)
  if (!rule || rule.to.kind !== 'comment') return null
  return fill(rule.to.template, slots)
}

/**
 * Which Chia fields are mandatory when creating a row of `level` — from the
 * mapping's `required` flags, unless the runtime override (admin-set, stored
 * per instance) replaces that level's list entirely.
 */
export function requiredFieldsFor(
  level: string,
  mapping: MappingRule[],
  override?: Record<string, string[]> | null,
): string[] {
  if (override && Array.isArray(override[level])) return override[level]
  const out: string[] = []
  for (const r of mapping) {
    if (!r.required) continue
    const levels = Array.isArray(r.required) ? r.required : (r.levels ?? [level])
    if (levels.includes(level) && !out.includes(r.chia)) out.push(r.chia)
  }
  return out
}

export function compileRow(input: CompileInput): { ops: JiraOp[]; skipped: SkipReport[] } {
  const { row: r, mapping, projectKey } = input
  const group = `row:${r.id}`
  const isNew = !r.issueKey
  const issuePath = r.issueKey ? `/rest/api/2/issue/${r.issueKey}` : '/rest/api/2/issue/{createdKey}'
  const newNote = isNew ? 'replace {createdKey} with the key returned by this group’s create call' : undefined
  const ops: JiraOp[] = []
  const skipped: SkipReport[] = []
  let seq = 0
  const push = (op: Omit<JiraOp, 'group' | 'seq' | 'rowId' | 'summary'>) =>
    ops.push({ group, seq: ++seq, rowId: r.id, summary: r.summary, ...op })

  // A field changed when the row is new, or that cell is marked dirty.
  // summary/description/labels/stage sit outside cells; `dirty > 0` covers them.
  const changed = (chia: string) => isNew || r.dirtyFields.includes(chia) || r.dirty > 0

  /* ---- pass 1: everything that folds into ONE create/update body ---- */
  const fields: Record<string, unknown> = {}
  const bodyFields: string[] = []
  const labels = new Set(r.labels)
  let labelsTouched = false

  const fold = (chia: string, raw: unknown) => {
    if (raw == null || raw === '') return
    const rule = match(mapping, chia, r.level)
    if (!rule) return
    const t = rule.to
    if (t.kind === 'skip') { skipped.push({ rowId: r.id, chia, reason: t.reason }); return }
    if (t.kind === 'field') {
      fields[t.id] = t.id === 'components' ? [{ name: valText(raw) }] : t.id === 'labels' ? raw : (typeof raw === 'object' ? valText(raw) : raw)
      bodyFields.push(chia)
    } else if (t.kind === 'namefield') {
      const o = raw as Record<string, unknown>
      fields[t.id] = { name: String(o['name'] ?? o['value'] ?? valText(raw)) }
      bodyFields.push(chia)
    } else if (t.kind === 'customfield') {
      fields[t.id] = typeof raw === 'object' ? valText(raw) : raw
      bodyFields.push(chia)
    } else if (t.kind === 'label') {
      labels.add(fill(t.template ?? '{value}', { value: valText(raw) }).replace(/\s+/g, '-'))
      labelsTouched = true
      bodyFields.push(chia)
    }
    // comment/transition/issuelink targets are handled in pass 2 — they are separate calls.
  }

  fold('summary', r.summary)
  fold('description', r.description)
  fold('priority', r.values['priority'])
  fold('owner', r.values['owner'])
  fold('reviewer', r.values['reviewer'])
  fold('component', r.values['component'])
  fold('subcomponent', r.values['subcomponent'])
  fold('kpi_alignment', r.values['kpi_alignment'])
  fold('start', r.start)
  fold('end', r.end)
  fold('duration', null) // documented skip — only reported when a duration rule says skip AND a duration exists
  if (match(mapping, 'duration', r.level)?.to.kind === 'skip' && r.values['duration'] == null && r.start && r.end) {
    skipped.push({ rowId: r.id, chia: 'duration', reason: (match(mapping, 'duration', r.level)!.to as { reason: string }).reason })
  }
  if (labels.size || labelsTouched) fields['labels'] = [...labels]

  /* ---- the create or update call ---- */
  if (isNew) {
    push({
      op: 'create', key: null, chiaFields: ['level', ...bodyFields],
      method: 'POST', path: '/rest/api/2/issue',
      body: {
        fields: {
          project: { key: projectKey },
          issuetype: { id: input.issueTypeIds[r.level] ?? input.issueTypeIds['task'] },
          ...(r.level === 'epic' ? { [input.epicNameField]: r.summary } : {}),
          ...(r.level !== 'epic' && input.epicKey ? { [input.epicLinkField]: input.epicKey } : {}),
          ...fields,
        },
      },
    })
  } else if (r.dirty > 0) {
    push({
      op: 'update', key: r.issueKey, chiaFields: bodyFields,
      method: 'PUT', path: issuePath,
      body: { fields },
    })
  }

  /* ---- pass 2: targets that are their own Jira calls ---- */

  // links → comments (or whatever the mapping says), one call per link
  const links = (r.values['links'] as Array<{ type: string; url: string; title?: string }> | null) ?? []
  for (const l of links) {
    if (!changed('links')) break
    const delivered = linkDelivery(mapping, r.level, l)
    const rule = match(mapping, 'links', r.level, l.type)
    if (!delivered) continue
    if (delivered.kind === 'skip') { skipped.push({ rowId: r.id, chia: `links(${l.type})`, reason: delivered.reason }); continue }
    if (delivered.kind === 'comment') {
      push({
        op: 'comment', key: r.issueKey, chiaFields: [`links(${l.type})`],
        method: 'POST', path: `${issuePath}/comment`,
        body: { body: delivered.body },
        note: newNote ?? rule?.note ?? 'No Jira field for this link, so it is posted as a comment',
      })
    } else {
      push({
        op: 'update', key: r.issueKey, chiaFields: [`links(${l.type})`],
        method: 'PUT', path: issuePath,
        body: { fields: { [delivered.id]: delivered.value } },
        note: newNote ?? rule?.note,
      })
    }
  }

  // co_owner & friends mapped to comment
  for (const chia of ['co_owner']) {
    const raw = r.values[chia]
    if (raw == null || !changed(chia)) continue
    const rule = match(mapping, chia, r.level)
    if (rule?.to.kind === 'comment') {
      push({
        op: 'comment', key: r.issueKey, chiaFields: [chia],
        method: 'POST', path: `${issuePath}/comment`,
        body: { body: fill(rule.to.template, { value: valText(raw) }) },
        note: newNote ?? rule.note,
      })
    }
  }

  // pending human comments
  const commentRule = match(mapping, 'comments', r.level)
  for (const body of input.pendingComments) {
    if (commentRule?.to.kind === 'skip') { skipped.push({ rowId: r.id, chia: 'comments', reason: commentRule.to.reason }); break }
    push({
      op: 'comment', key: r.issueKey, chiaFields: ['comments'],
      method: 'POST', path: `${issuePath}/comment`,
      body: { body: fill(commentRule?.to.kind === 'comment' ? commentRule.to.template : '{value}', { value: body }) },
      note: newNote,
    })
  }

  // stage → transition, always the LAST call of the group so the issue exists
  // and carries its data before it moves.
  if (r.stage && r.stage !== 'to_start') {
    const rule = match(mapping, 'stage', r.level)
    if (rule?.to.kind === 'skip') skipped.push({ rowId: r.id, chia: 'stage', reason: rule.to.reason })
    else {
      push({
        op: 'transition', key: r.issueKey, chiaFields: ['stage'],
        method: 'POST', path: `${issuePath}/transitions`,
        body: { transition: { id: `__TODO_TRANSITION_${r.stage.toUpperCase()}__` } },
        note: newNote,
      })
    }
  }

  // predecessors → issue links (default mapping skips, with the reason)
  const predRule = match(mapping, 'predecessors', r.level)
  if (r.predecessors.length && predRule) {
    if (predRule.to.kind === 'skip') {
      skipped.push({ rowId: r.id, chia: 'predecessors', reason: predRule.to.reason })
    } else if (predRule.to.kind === 'issuelink') {
      for (const p of r.predecessors) {
        push({
          op: 'issuelink', key: r.issueKey, chiaFields: ['predecessors'],
          method: 'POST', path: '/rest/api/2/issueLink',
          body: {
            type: { name: predRule.to.linkType },
            inwardIssue: { key: p.issueKey ?? `__TODO_KEY_OF_SERIAL_${p.serial}__` },
            outwardIssue: { key: r.issueKey ?? '{createdKey}' },
          },
          note: `Jira cannot express ${p.type}${p.lag ? `+${p.lag}d` : ''} — only the plain link is mirrored`,
        })
      }
    }
  }

  return { ops, skipped }
}
