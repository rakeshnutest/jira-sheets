/** Issue keys (PROJ-123) in commit messages, PR titles, and branch names. */
const KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g

export function extractIssueKeys(...parts: Array<string | null | undefined>): string[] {
  const found = new Set<string>()
  for (const part of parts) {
    if (!part) continue
    for (const key of part.match(KEY_RE) ?? []) found.add(key)
  }
  return [...found]
}
