/**
 * Starts the Jira sync and git sync processes beside the web server.
 * Only when CHIA_WORKERS=1, which `npm start` sets. Tests launch index.ts
 * directly and do not get these children.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { log } from './log.ts'

const kids = new Map<string, ChildProcess>()
let stopping = false

function launch(name: string, script: string) {
  const child = spawn(process.execPath, [
    '--no-warnings=ExperimentalWarning',
    '--experimental-strip-types',
    script,
  ], {
    stdio: 'inherit',
    env: { ...process.env, CHIA_WORKERS: '0' },
    cwd: process.cwd(),
  })
  kids.set(name, child)
  log.info('worker started', { name, pid: child.pid })
  child.on('exit', (code, signal) => {
    if (kids.get(name) === child) kids.delete(name)
    if (stopping) return
    log.warn('worker exited — restarting', { name, code, signal })
    setTimeout(() => { if (!stopping) launch(name, script) }, 3000)
  })
}

export function startWorkers() {
  if (process.env.CHIA_WORKERS !== '1') return
  const dir = fileURLToPath(new URL('./sync/', import.meta.url))
  launch('jira-sync', join(dir, 'jira.ts'))
  launch('git-sync', join(dir, 'git.ts'))
}

export function stopWorkers() {
  stopping = true
  for (const child of kids.values()) {
    if (!child.killed) child.kill('SIGTERM')
  }
}
