import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'

/** Settings tab beside mobile sync. The QR is a peer invite, not a phone pairing code. */
export function PeerSyncSettingsPanel() {
  const tr = useT()
  const state = usePeerSyncState()
  const [qr, setQr] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let cancelled = false
    if (!state?.inviteToken) {
      setQr('')
      return
    }
    void QRCode.toDataURL(state.inviteToken, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 220,
      color: { dark: '#0f172a', light: '#ffffff' }
    }).then((url) => {
      if (!cancelled) setQr(url)
    }).catch(() => {
      if (!cancelled) setQr('')
    })
    return () => {
      cancelled = true
    }
  }, [state?.inviteToken])
  const sync = getBridge()?.peerSync
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-[18px] font-semibold text-ink">{tr('Peer Sync')}</h2>
        <p className="mt-1 max-w-xl text-[13px] text-ink-secondary">
          {tr('Pair another BotArk desktop on your LAN or Tailscale network. Human messages stay on that direct socket. Platform logins never leave this machine.')}
        </p>
      </div>
      {state?.disabledReason && (
        <p className="rounded-xl border border-status-error/25 bg-status-error/8 px-3 py-2 text-[13px] text-status-error">
          {state.disabledReason} {tr('PeerSync stays disabled until the OS keychain can store the identity. There is no plaintext key file.')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !sync || Boolean(state?.disabledReason)} onClick={() => sync && void run(() => state?.running ? sync.stop() : sync.start())}>
          {state?.running ? tr('Stop') : tr('Start')}
        </Button>
        <Button size="sm" disabled={busy || !sync || !state?.running} onClick={() => sync && void run(() => sync.rotateInvite())}>
          {tr('New invite')}
        </Button>
      </div>
      {state?.running && (
        <p className="text-[12px] text-ink-secondary">
          {state.hosts.length > 0 ? state.hosts.join(', ') : tr('No private LAN or Tailscale address is available. PeerSync will not listen on all interfaces.')}
          {state.port ? `:${state.port}` : ''}
        </p>
      )}
      {qr && <img src={qr} alt={tr('Peer invite QR')} className="size-[220px] rounded-xl bg-white p-2" />}
      <ul className="space-y-2">
        {(state?.peers ?? []).map((peer) => (
          <li key={peer.peerId} className="flex items-center justify-between rounded-xl border border-line px-3 py-2">
            <div>
              <div className="text-[13px] font-medium text-ink">{peer.label || peer.peerId.slice(0, 10)}</div>
              <div className="text-[12px] text-ink-secondary">{peerStatusLabel(tr, peer.status)}{peer.sas ? ` · ${tr('SAS')} ${peer.sas}` : ''}</div>
            </div>
            {sync && peer.status !== 'revoked' && (
              <Button size="sm" variant="danger" onClick={() => void run(() => sync.revoke(peer.peerId))}>{tr('Revoke')}</Button>
            )}
          </li>
        ))}
      </ul>
      {error && <p className="text-[12px] text-status-error">{error}</p>}
    </section>
  )
}

function peerStatusLabel(tr: (text: string) => string, status: 'pending' | 'paired' | 'revoked'): string {
  if (status === 'pending') return tr('Pending')
  if (status === 'paired') return tr('Paired')
  return tr('Revoked')
}
