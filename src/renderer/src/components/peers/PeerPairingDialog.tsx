import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { usePeerSelection } from '@/services/peerSelection'
import { usePeerSyncState } from '@/services/peerSyncBridge'

/** Paste or show a `botark://peer-invite` token. Acceptance still requires both owners. */
export function PeerPairingDialog() {
  const tr = useT()
  const open = usePeerSelection((s) => s.pairingOpen)
  const setOpen = usePeerSelection((s) => s.setPairingOpen)
  const state = usePeerSyncState()
  const [token, setToken] = useState('')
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

  if (!open) return null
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
    <div className="fixed inset-0 z-40 grid place-items-center bg-ink/20 p-4">
      <div className="w-full max-w-md rounded-2xl bg-surface p-4 shadow-soft">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-[15px] font-semibold text-ink">{tr('Pair a desktop')}</h2>
          <button type="button" className="text-[12px] text-ink-secondary" onClick={() => setOpen(false)}>{tr('Close')}</button>
        </div>
        {state?.disabledReason && (
          <p className="mb-3 text-[13px] text-status-error">{state.disabledReason}</p>
        )}
        {qr && <img src={qr} alt={tr('Peer invite QR')} className="mx-auto mb-3 size-[220px] rounded-xl bg-white p-2" />}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy || !sync} onClick={() => sync && void run(() => sync.start())}>{tr('Listen')}</Button>
          <Button size="sm" disabled={busy || !sync} onClick={() => sync && void run(() => sync.rotateInvite())}>{tr('New invite')}</Button>
        </div>
        <label className="mt-3 block text-[12px] font-medium text-ink-secondary" htmlFor="peer-invite-token">
          {tr('Invite from the other desktop')}
        </label>
        <textarea
          id="peer-invite-token"
          value={token}
          onChange={(event) => setToken(event.target.value)}
          className="mt-1 h-20 w-full rounded-xl border border-line bg-main px-3 py-2 text-[12px] text-ink"
          placeholder="botark://peer-invite?..."
        />
        <div className="mt-2 flex justify-end">
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !sync || token.trim() === ''}
            onClick={() => sync && void run(async () => {
              await sync.pair(token.trim())
              setToken('')
              setOpen(false)
            })}
          >
            {tr('Pair')}
          </Button>
        </div>
        {error && <p className="mt-2 text-[12px] text-status-error">{error}</p>}
      </div>
    </div>
  )
}
