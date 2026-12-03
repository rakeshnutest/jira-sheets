/**
 * jira:doctor — SPEC §14.
 *
 * For each placeholder: resolve it if it can, validate it if filled, and print
 * the candidate list when it can't guess. `--write` writes back everything
 * auto-detectable so you hand-fill only the handful it genuinely cannot know.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { open } from '../server/db/index.ts'
import { migrate } from '../server/db/migrate.ts'
import { status } from '../server/jira/credential.ts'
import { jira, errDetail } from '../server/jira/client.ts'
import { discover } from '../server/jira/discover.ts'
import { JIRA_INSTANCE, unresolved, isTodo } from '../../config/jira.instance.ts'

const CONFIG_PATH = new URL('../../config/jira.instance.ts', import.meta.url).pathname
const WRITE = process.argv.includes('--write')

const C = {
  ok: (s: string) => `\x1b[32m${s}\x1b[0m`,
  bad: (s: string) => `\x1b[31m${s}\x1b[0m`,
  warn: (s: string) => `\x1b[33m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
}

type Finding = {
  path: string
  label: string
  value: string | null
  detected: string | null
  note?: string
  candidates?: string[]
}

function line(f: Finding) {
  const filled = f.value && !isTodo(f.value)
  if (filled) {
    console.log(`  ${C.ok('✓')} ${f.label.padEnd(26)} ${f.value}${f.note ? C.dim('   ' + f.note) : ''}`)
    return 'ok'
  }
  if (f.detected) {
    console.log(`  ${C.ok('✓')} ${f.label.padEnd(26)} ${f.detected}   ${C.dim(`(auto-detected${f.note ? ': ' + f.note : ''})`)}`)
    return 'detected'
  }
  console.log(`  ${C.bad('✗')} ${f.label.padEnd(26)} ${C.dim(f.path)}`)
  if (f.candidates?.length) {
    console.log(`      ${C.dim('candidates:')} ${f.candidates.slice(0, 6).join(C.dim(' · '))}`)
  } else if (f.note) {
    console.log(`      ${C.dim(f.note)}`)
  }
  return 'unset'
}

async function main() {
  open()
  migrate()

  console.log(`\n${C.b('jira:doctor')} — validating config/jira.instance.ts against the live instance\n`)

  const cred = status()
  if (!cred.configured) {
    console.log(C.bad('✗ Jira connection is not configured.'))
    console.log(C.dim('  Finish the first-run wizard, or set JIRASHEETS_JIRA_URL + JIRASHEETS_JIRA_PAT and restart.\n'))
    process.exit(2)
  }

  let me, info
  try {
    ;[me, info] = await Promise.all([jira.myself(), jira.serverInfo()])
  } catch (e) {
    console.log(C.bad(`✗ Cannot reach Jira: ${errDetail(e)}\n`))
    process.exit(2)
  }
  console.log(`  ${C.ok('✓')} ${'connection'.padEnd(26)} ${cred.baseUrl}`)
  console.log(`  ${C.ok('✓')} ${'identity'.padEnd(26)} ${me.displayName} (${me.name})   ${C.dim(`Jira ${info.version} ${info.deploymentType ?? ''}`)}`)
  if (cred.daysToExpiry !== null && cred.daysToExpiry < 30) {
    console.log(`  ${C.warn('⚠')} ${'token expiry'.padEnd(26)} ${cred.daysToExpiry} days remaining`)
  }

  const projectKey = isTodo(JIRA_INSTANCE.projectKey) ? undefined : JIRA_INSTANCE.projectKey
  const d = await discover(projectKey)

  const itNames = d.issueTypes.map((t) => `${t.id} ${t.name}${t.subtask ? ' (sub)' : ''}`)
  const findings: Finding[] = [
    { path: 'baseUrl', label: 'baseUrl', value: cred.baseUrl, detected: cred.baseUrl },
    { path: 'projectKey', label: 'projectKey', value: projectKey ?? null, detected: null,
      candidates: [] },
    { path: 'boardId', label: 'boardId', value: isTodo(JIRA_INSTANCE.boardId) ? null : JIRA_INSTANCE.boardId,
      detected: d.boards[0] ? String(d.boards[0].id) : null,
      note: d.boards[0] ? `${d.boards[0].name} (${d.boards[0].type})` : 'needs projectKey first',
      candidates: d.boards.map((b) => `${b.id} ${b.name}`) },

    { path: 'specialFields.epicLink', label: 'specialFields.epicLink', value: null, detected: d.specialFields.epicLink, note: 'gh-epic-link' },
    { path: 'specialFields.epicName', label: 'specialFields.epicName', value: null, detected: d.specialFields.epicName, note: 'gh-epic-label' },
    { path: 'specialFields.sprint', label: 'specialFields.sprint', value: null, detected: d.specialFields.sprint, note: 'gh-sprint' },
    { path: 'specialFields.flagged', label: 'specialFields.flagged', value: null, detected: d.specialFields.flagged, note: 'Blocked flag' },
    { path: 'specialFields.storyPoints', label: 'specialFields.storyPoints', value: null, detected: d.specialFields.storyPoints },

    { path: 'issueTypes.epic', label: 'issueTypes.epic', value: null, detected: d.issueTypeGuesses['epic']?.id ?? null, note: d.issueTypeGuesses['epic']?.name, candidates: itNames },
    { path: 'issueTypes.feat', label: 'issueTypes.feat', value: null, detected: d.issueTypeGuesses['feat']?.id ?? null, note: d.issueTypeGuesses['feat']?.name, candidates: itNames },
    { path: 'issueTypes.task', label: 'issueTypes.task', value: null, detected: d.issueTypeGuesses['task']?.id ?? null, note: d.issueTypeGuesses['task']?.name, candidates: itNames },
    { path: 'issueTypes.subtask', label: 'issueTypes.subtask', value: null, detected: d.issueTypeGuesses['subtask']?.id ?? null, note: d.issueTypeGuesses['subtask']?.name ?? 'no subtask type on this instance', candidates: itNames.filter((n) => n.includes('(sub)')) },
    { path: 'issueTypes.testing', label: 'issueTypes.testing', value: null, detected: d.issueTypeGuesses['testing']?.id ?? null, note: d.issueTypeGuesses['testing']?.name, candidates: itNames },
    { path: 'issueTypes.automation', label: 'issueTypes.automation', value: null, detected: d.issueTypeGuesses['automation']?.id ?? null, note: d.issueTypeGuesses['automation']?.name, candidates: itNames },

    { path: 'statuses.toStart', label: 'statuses.toStart', value: null, detected: d.statusGuesses.toStart.join(',') || null, note: 'statusCategory new' },
    { path: 'statuses.inProgress', label: 'statuses.inProgress', value: null, detected: d.statusGuesses.inProgress.join(',') || null, note: 'statusCategory indeterminate' },
    { path: 'statuses.done', label: 'statuses.done', value: null, detected: d.statusGuesses.done.join(',') || null, note: 'statusCategory done' },

    { path: 'linkTypes.blocks', label: 'linkTypes.blocks', value: null, detected: d.linkTypeGuesses['blocks'] ?? null, note: '§7.8 dependencies', candidates: d.linkTypes.map((l) => `"${l.name}"`) },
    { path: 'linkTypes.testedBy', label: 'linkTypes.testedBy', value: null, detected: d.linkTypeGuesses['testedBy'] ?? null, note: '§7.6 spawn link', candidates: d.linkTypes.map((l) => `"${l.name}"`) },
    { path: 'linkTypes.relates', label: 'linkTypes.relates', value: null, detected: d.linkTypeGuesses['relates'] ?? null, candidates: d.linkTypes.map((l) => `"${l.name}"`) },
  ]

  console.log(`\n${C.b('Jira ids')}   ${C.dim(`${d.fields.length} fields, ${d.issueTypes.length} issue types, ${d.statuses.length} statuses, ${d.boards.length} boards`)}\n`)
  const tally = { ok: 0, detected: 0, unset: 0 }
  for (const f of findings) tally[line(f) as keyof typeof tally]++

  // §5.4 columns that fall back to local-only — a warning, not a failure.
  console.log(`\n${C.b('Default columns')} ${C.dim('(unmatched ones become local-only — the board then cannot filter on them via JQL, §8.4)')}\n`)
  let localOnly = 0
  for (const [key, guess] of Object.entries(d.customFieldGuesses)) {
    if (guess) {
      console.log(`  ${C.ok('✓')} ${key.padEnd(26)} ${guess.id}   ${C.dim(guess.name)}`)
    } else {
      localOnly++
      console.log(`  ${C.warn('⚠')} ${key.padEnd(26)} ${C.dim('null → local-only')}`)
    }
  }

  const detectable = findings.filter((f) => !f.value && f.detected)
  if (WRITE && detectable.length) {
    let src = readFileSync(CONFIG_PATH, 'utf8')
    let written = 0
    const map: Record<string, string> = {
      'specialFields.epicLink': '__TODO_CF_EPIC_LINK__',
      'specialFields.epicName': '__TODO_CF_EPIC_NAME__',
      'specialFields.sprint': '__TODO_CF_SPRINT__',
      'specialFields.flagged': '__TODO_CF_FLAGGED__',
      'specialFields.storyPoints': '__TODO_CF_STORY_POINTS__',
      'issueTypes.epic': '__TODO_ISSUETYPE_EPIC__',
      'issueTypes.feat': '__TODO_ISSUETYPE_FEAT__',
      'issueTypes.task': '__TODO_ISSUETYPE_TASK__',
      'issueTypes.subtask': '__TODO_ISSUETYPE_SUBTASK__',
      'issueTypes.testing': '__TODO_ISSUETYPE_TESTING__',
      'issueTypes.automation': '__TODO_ISSUETYPE_AUTOMATION__',
      'statuses.toStart': '__TODO_STATUS_TO_START__',
      'statuses.inProgress': '__TODO_STATUS_IN_PROGRESS__',
      'statuses.done': '__TODO_STATUS_DONE__',
      'linkTypes.blocks': '__TODO_LINKTYPE_BLOCKS__',
      'linkTypes.testedBy': '__TODO_LINKTYPE_TESTED_BY__',
      'linkTypes.relates': '__TODO_LINKTYPE_RELATES__',
      'baseUrl': '__TODO_BASE_URL__',
      'boardId': '__TODO_BOARD_ID__',
    }
    for (const f of detectable) {
      const token = map[f.path]
      if (!token || !src.includes(token) || !f.detected) continue
      const isList = f.path.startsWith('statuses.')
      const repl = isList ? f.detected.split(',').map((s) => `'${s}'`).join(', ') : f.detected
      src = isList
        ? src.replace(`'${token}'`, repl)
        : src.replace(token, f.detected)
      written++
    }
    // statuses are arrays: ['a','b'] — collapse the single-quoted list form
    src = src.replace(/\[('(?:[^']*)'(?:, '[^']*')*)\]/g, (m) => m)
    writeFileSync(CONFIG_PATH, src, 'utf8')
    console.log(`\n${C.ok(`wrote ${written} values`)} into config/jira.instance.ts`)
  }

  const remaining = unresolved().length
  console.log(
    `\n${C.b('Summary')}  ` +
    `${C.ok(`${tally.ok + tally.detected} resolved`)} · ` +
    `${tally.unset ? C.bad(`${tally.unset} unset`) : C.ok('0 unset')} · ` +
    `${localOnly ? C.warn(`${localOnly} local-only`) : '0 local-only'} · ` +
    `${remaining} placeholder${remaining === 1 ? '' : 's'} left in the file`,
  )
  if (!WRITE && detectable.length) {
    console.log(C.dim(`\nnext: npm run jira:doctor -- --write   (auto-fills ${detectable.length} of them)`))
  } else if (tally.unset) {
    console.log(C.dim('\nnext: fill the ✗ rows above, in config/jira.instance.ts or the admin dashboard'))
  }
  console.log()
  process.exit(tally.unset > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(C.bad(`doctor failed: ${errDetail(e)}`))
  process.exit(2)
})
