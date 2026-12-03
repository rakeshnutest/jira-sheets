/**
 * Static file serving from an explicit allowlist.
 *
 * Deliberately NOT @fastify/static: that package has unfixed path-traversal
 * and route-guard-bypass advisories in its 8.x line, and the admin dashboard
 * is the one enforced boundary in v1 (§12.1). An allowlist map joins no user
 * input into a path, so traversal is impossible by construction rather than
 * by validation.
 */
import { readFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web')

const ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app': { file: 'workspace.html', type: 'text/html; charset=utf-8' },
  '/workspace.html': { file: 'workspace.html', type: 'text/html; charset=utf-8' },
  '/workspace.js': { file: 'workspace.js', type: 'text/javascript; charset=utf-8' },
  '/workspace.css': { file: 'workspace.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
}

/**
 * Cached by (mtime, size) rather than blindly, so an edited asset is always
 * served fresh. A plain in-memory cache keyed on filename silently serves stale
 * bytes after every edit — which looks exactly like a bug in the app.
 */
const cache = new Map<string, { tag: string; buf: Buffer }>()

/** Combined mtime of the versioned assets — changes whenever any of them does. */
function assetVersion(): string {
  let acc = 0
  for (const f of ['workspace.js', 'workspace.css', 'app.js', 'style.css']) {
    try { acc = (acc * 31 + Math.floor(statSync(join(WEB, f)).mtimeMs)) % 2147483647 } catch { /* optional */ }
  }
  return acc.toString(36)
}

export function registerStatic(app: FastifyInstance) {
  for (const [route, { file, type }] of Object.entries(ASSETS)) {
    app.get(route, async (req, reply) => {
      const abs = join(WEB, file)
      if (!existsSync(abs)) return reply.code(404).send({ error: { code: 'not_found', message: file } })
      const st = statSync(abs)
      const tag = `W/"${st.size}-${st.mtimeMs}"`
      let entry = cache.get(file)
      if (!entry || entry.tag !== tag) {
        let text: Buffer | string = readFileSync(abs)
        // HTML gets its asset URLs stamped with a version derived from the
        // assets' own mtimes, so a changed script can never be served from a
        // stale browser cache — the URL itself changes.
        if (type.startsWith('text/html')) {
          text = String(text).replaceAll('__ASSETV__', assetVersion())
        }
        entry = { tag, buf: Buffer.isBuffer(text) ? text : Buffer.from(text) }
        cache.set(file, entry)
      }
      if (type.startsWith('text/html')) {
        // The HTML itself must always be revalidated; the versioned assets it
        // points at are safe to cache hard.
        reply.header('cache-control', 'no-store')
      } else {
        reply.header('etag', tag).header('cache-control', 'no-cache')
        if (req.headers['if-none-match'] === tag) return reply.code(304).send()
      }
      return reply.type(type).send(entry.buf)
    })
  }
}
