import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

register('./peer-sync-relay-loader.mjs', pathToFileURL('./scripts/'))
await import('../src/main/peersync/relay/cli.ts')
