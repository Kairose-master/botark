import { spawnSync } from 'node:child_process'
import { register } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const major = Number(process.versions.node.split('.')[0])
const needsStripFlag = major < 23
  && !process.execArgv.includes('--experimental-strip-types')
  && !process.execArgv.includes('--experimental-transform-types')

if (needsStripFlag && process.env.BOTARK_RELAY_STRIP !== '1') {
  const result = spawnSync(
    process.execPath,
    ['--experimental-strip-types', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit', env: { ...process.env, BOTARK_RELAY_STRIP: '1' } }
  )
  process.exit(result.status ?? 1)
}

register(pathToFileURL(join(here, 'peer-sync-relay-loader.mjs')).href, pathToFileURL(here))
await import(pathToFileURL(join(here, '../src/main/peersync/relay/cli.ts')).href)
