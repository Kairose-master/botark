/**
 * Move a corrupt PeerSync JSON file aside so startup can continue.
 * Matches the relay.json quarantine pattern: the bad file is kept for
 * inspection and the store starts from a safe empty default.
 */
import { renameSync } from 'node:fs'

export function quarantineCorruptFile(path: string): void {
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
  } catch {
    /* best effort */
  }
}
