/**
 * The only main-process ingest for peer envelopes.
 * Remote bytes become a branded tainted value here. Callers that need a plain
 * string have to unwrap it, so a tainted payload cannot be passed where a
 * local collaboration message is expected.
 */
import { PEER_ENVELOPE_MAX_BYTES, type PeerEnvelope } from '@shared/peerSync'
import { parseEnvelope, type EnvelopeIssue, type ParseOptions } from './envelope'

const taintedTextBrand = Symbol('TaintedPeerText')
const taintedEnvelopeBrand = Symbol('TaintedPeerEnvelope')

export type TaintedPeerText = {
  readonly [taintedTextBrand]: 'TaintedPeerText'
  readonly text: string
}

export type TaintedPeerEnvelope = {
  readonly [taintedEnvelopeBrand]: 'TaintedPeerEnvelope'
  readonly tainted: true
  readonly envelope: PeerEnvelope
  readonly text?: TaintedPeerText
}

export interface IngestOk {
  ok: true
  envelope: TaintedPeerEnvelope
}

export interface IngestBad {
  ok: false
  error: EnvelopeIssue
  id?: string
  from?: string
}

export function decodePeerUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export function taintPeerText(text: string): TaintedPeerText {
  return { [taintedTextBrand]: 'TaintedPeerText', text }
}

export function unwrapTaintedText(value: TaintedPeerText): string {
  return value.text
}

export function unwrapTaintedEnvelope(value: TaintedPeerEnvelope): PeerEnvelope {
  return value.envelope
}

function brand(envelope: PeerEnvelope): TaintedPeerEnvelope {
  const raw = envelope.body.text
  const text = typeof raw === 'string' ? taintPeerText(raw) : undefined
  return {
    [taintedEnvelopeBrand]: 'TaintedPeerEnvelope',
    tainted: true,
    envelope,
    text
  }
}

/**
 * Strict UTF-8, then the hand-written envelope parser.
 * Invalid encoding is a schema failure. The function does not throw.
 */
export function ingestPeerEnvelope(bytes: Uint8Array, options: ParseOptions = {}): IngestOk | IngestBad {
  if (bytes.byteLength > PEER_ENVELOPE_MAX_BYTES) return { ok: false, error: 'too_large' }
  let decoded: string
  try {
    decoded = decodePeerUtf8(bytes)
  } catch {
    return { ok: false, error: 'schema' }
  }
  const parsed = parseEnvelope(decoded, { ...options, rawBytes: bytes.byteLength })
  if (!parsed.ok) return { ok: false, error: parsed.error, id: parsed.id, from: parsed.from }
  return { ok: true, envelope: brand(parsed.envelope) }
}
