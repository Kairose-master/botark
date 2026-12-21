/**
 * The only main-process ingest for remote PeerSync room text.
 * The brand cannot be forged by a JSON `tainted` flag. Callers that persist
 * or render remote room bodies must take the return value of this function.
 * Collaboration-room helpers are not callers.
 */
declare const peerSyncTaint: unique symbol

export type TaintedPeerText = string & { readonly [peerSyncTaint]: 'peer-sync-room' }

const LINE_MARKERS = ['[TOOL]', '[HANDOFF]', '[FINAL]']

/** Quote a remote body so line-leading instruction markers stay data. */
export function ingestRemoteRoomText(body: string): TaintedPeerText {
  const quoted = body.split('\n').map((line) => {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('@') || LINE_MARKERS.some((marker) => trimmed.startsWith(marker))) {
      return `'${line}`
    }
    return line
  }).join('\n')
  return quoted as TaintedPeerText
}
