import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

function files(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...files(path))
    else if (/\.(ts|tsx)$/.test(name)) out.push(path)
  }
  return out
}

function importSpecifiers(source: string): string {
  return [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '').join('\n')
}

describe('PeerSync module boundary', () => {
  const root = join(import.meta.dirname, '../../..')

  it('does not let peerSync and mobileSync import each other', () => {
    const peerFiles = files(join(root, 'src/main/peerSync'))
    const mobileFiles = files(join(root, 'src/main/mobileSync'))
    expect(peerFiles.length).toBeGreaterThan(0)
    expect(mobileFiles.length).toBeGreaterThan(0)
    for (const file of peerFiles) {
      expect(importSpecifiers(readFileSync(file, 'utf8')), file).not.toMatch(/mobileSync/)
    }
    for (const file of mobileFiles) {
      expect(importSpecifiers(readFileSync(file, 'utf8')), file).not.toMatch(/peerSync/)
    }
    const shared = readFileSync(join(root, 'src/shared/peerSync.ts'), 'utf8')
    expect(importSpecifiers(shared)).not.toMatch(/mobileSync/)
    const peersDir = join(root, 'src/renderer/src/components/peers')
    for (const file of files(peersDir)) {
      const source = readFileSync(file, 'utf8')
      expect(importSpecifiers(source), file).not.toMatch(/mobile-sync|mobileSync/)
      expect(source, file).not.toMatch(/useRooms|botark-collaboration-rooms|rooms\/roomStore/)
    }
    for (const file of peerFiles.filter((path) => !path.endsWith('.test.ts'))) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/botark-collaboration-rooms|renderer\/src\/rooms/)
    }
  })
})
