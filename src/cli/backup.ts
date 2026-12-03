/** npm run backup — wraps the §4.2 VACUUM INTO path. */
import { statSync } from 'node:fs'
import { open, close } from '../server/db/index.ts'
import { backup } from '../server/db/migrate.ts'

open()
const path = backup()
close()
if (!path) {
  console.error('no database to back up')
  process.exit(1)
}
const mb = (statSync(path).size / 1048576).toFixed(2)
console.log(`backup written: ${path} (${mb} MB)`)
