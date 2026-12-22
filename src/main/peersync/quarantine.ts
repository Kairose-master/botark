/**
 * Move a corrupt PeerSync JSON file aside so startup can continue.
 * Matches the relay.json quarantine pattern: the bad file is kept for
 * inspection and the store starts from a safe empty default.
 */
import { renameSync } from 'node:fs'
import { PeerSyncError } from './errors'

/**
 * `cause` is the error that made the file unusable. A file that could not be
 * read (locked, no permission, I/O error) may still be healthy. It stays in
 * place and the error is rethrown, so an empty store never replaces it.
 */
export function quarantineCorruptFile(path: string, cause: unknown): void {
  if (isReadFailure(cause)) {
    if (cause instanceof PeerSyncError) throw cause
    throw new PeerSyncError('store-corrupt', 'PeerSync state file is unreadable', { cause })
  }
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
  } catch {
    /* best effort */
  }
}

/** Node sets `syscall` on file-system errors. Parse and shape errors have none. */
function isReadFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 4; current = current.cause, depth += 1) {
    if (typeof (current as NodeJS.ErrnoException).syscall === 'string') return true
  }
  return false
}
