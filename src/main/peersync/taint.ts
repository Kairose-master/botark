/**
 * Remote PeerSync room text.
 * `displayRemoteRoomText` is what humans see. `ingestRemoteRoomText` is the
 * bot-facing quote and is not stored in the transcript.
 * Collaboration-room helpers are not callers.
 */
declare const peerSyncTaint: unique symbol

export type TaintedPeerText = string & { readonly [peerSyncTaint]: 'peer-sync-room' }

/**
 * Format and bidi characters that can hide a marker from a human reader.
 * ZWNJ and ZWJ (U+200C, U+200D) stay: emoji sequences and Indic or Persian text need them.
 */
const INVISIBLE = /[\u00ad\u034f\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g
const LINE_MARKER = /^\[(tool|handoff|final|decision|constraint)\]/i

export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE, '')
}

/** Human transcript text. Invisible characters are removed; wording is unchanged. */
export function displayRemoteRoomText(body: string): string {
  return stripInvisible(body)
}

/**
 * Quote a remote body so instruction markers and mentions stay data for a
 * future bot runner. Matching is case-insensitive and sees through invisible
 * characters and the full-width at-sign.
 */
export function ingestRemoteRoomText(body: string): TaintedPeerText {
  const quoted = stripInvisible(body).split(/\r\n|[\n\r\u2028\u2029]/).map((line) => {
    if (quotesAsData(line)) return `'${line}`
    return line
  }).join('\n')
  return quoted as TaintedPeerText
}

function quotesAsData(line: string): boolean {
  if (LINE_MARKER.test(line.trimStart())) return true
  return line.includes('@') || line.includes('＠')
}
