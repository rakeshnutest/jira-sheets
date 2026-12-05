/** Required fields for creating an Epic, read from Jira createmeta — not guessed. */
import { jira } from './client.ts'

export type EpicField = {
  key: string
  label: string
  type: 'string' | 'text' | 'select'
  required: boolean
  value?: string
  options?: string[]
}

const names = (field: { allowedValues?: Array<{ name?: string; value?: string }> } | undefined) =>
  (field?.allowedValues ?? []).map((v) => v.name || v.value || '').filter(Boolean)

export async function epicCreateForm(projectKey: string, componentName: string | null, reporter: string | null): Promise<{ fields: EpicField[] }> {
  const types = (await jira.createMetaTypes(projectKey)).values ?? []
  const epic = types.find((t) => t.name === 'Epic')
  if (!epic) throw new Error(`Project ${projectKey} has no Epic issue type`)
  const meta = (await jira.createMetaFields(projectKey, epic.id)).values ?? []
  const byName = (n: string) => meta.find((f) => f.name === n && f.required)
  const priority = byName('Priority')
  const primary = byName('Primary Component')
  const versions = await jira.versions(projectKey)
  const unreleased = versions.filter((v) => !v.released && !v.archived).map((v) => v.name).sort((a, b) => a.localeCompare(b))
  const primaryOptions = names(primary)
  const fields: EpicField[] = [
    { key: 'summary', label: 'Summary', type: 'string', required: true },
    { key: 'epic_name', label: 'Epic Name', type: 'string', required: !!byName('Epic Name') },
    { key: 'description', label: 'Description', type: 'text', required: !!byName('Description') },
    { key: 'priority', label: 'Priority', type: 'select', required: !!priority, options: names(priority) },
    {
      key: 'primary_component', label: 'Primary Component', type: 'select', required: !!primary,
      options: primaryOptions,
      value: componentName && primaryOptions.includes(componentName) ? componentName : undefined,
    },
    { key: 'fix_version', label: 'Fix Version/s', type: 'select', required: !!byName('Fix Version/s'), options: unreleased },
    { key: 'reporter', label: 'Reporter', type: 'string', required: !!byName('Reporter'), value: reporter ?? undefined },
  ]
  return { fields: fields.filter((f) => f.required || f.key === 'summary') }
}

/** The next unreleased versions whose release date is still ahead, soonest first. */
export async function nextReleases(projectKey: string, n = 4) {
  const versions = await jira.versions(projectKey)
  const today = new Date().toISOString().slice(0, 10)
  const upcoming = versions
    .filter((v) => v.name && !v.released && !v.archived && !!v.releaseDate && v.releaseDate >= today)
    .sort((a, b) => a.releaseDate!.localeCompare(b.releaseDate!) || a.name.localeCompare(b.name))
  return upcoming.slice(0, n).map((v) => ({
    id: String(v.id ?? v.name),
    name: v.name,
    releaseDate: v.releaseDate ?? null,
  }))
}

export async function searchEpics(projectKey: string, component: string | null, query: string) {
  const q = query.trim().replace(/"/g, '')
  const comp = (component ?? '').trim().replace(/"/g, '')
  const parts = [`project = ${projectKey}`, 'issuetype = Epic']
  if (comp) parts.push(`component = "${comp}"`)
  if (/^[A-Z][A-Z0-9]+-\d+$/.test(q)) parts.push(`key = ${q}`)
  else if (q) parts.push(`summary ~ "${q}*"`)
  parts.push('ORDER BY updated DESC')
  const res = await jira.search(parts.join(' AND ').replace(' AND ORDER', ' ORDER'), 20)
  return (res.issues ?? []).map((i) => ({
    key: i.key,
    summary: i.fields?.summary ?? '',
    description: typeof i.fields?.description === 'string' ? i.fields.description : '',
    status: i.fields?.status?.name ?? '',
  }))
}
