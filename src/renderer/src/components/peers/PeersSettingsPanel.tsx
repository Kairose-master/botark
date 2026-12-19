import { useCallback, useEffect, useState } from 'react'
import type { PeerStatus, PeerSyncStateView } from '@shared/peerSync'
import { Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT, type TFn } from '@/lib/i18n'
import { SasConfirmDialog } from './SasConfirmDialog'

function statusLabel(tr: TFn, status: PeerStatus): string {
  switch (status) {
    case 'handshaking':
      return tr('Handshaking')
    case 'awaiting_sas':
      return tr('Awaiting confirmation')
    case 'paired':
      return tr('Paired')
    case 'revoked':
      return tr('Revoked')
    case 'revoked_by_peer':
      return tr('Revoked by peer')
  }
}

export function PeersSettingsPanel() {
  const tr = useT()
  const [state, setState] = useState<PeerSyncStateView | null>(null)
  const [name, setName] = useState('')
  const [invite, setInvite] = useState('')
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState<string>()

  const apply = useCallback((next: PeerSyncStateView) => {
    setState(next)
    setName((current) => current || next.displayName)
  }, [])

  useEffect(() => {
    const sync = getBridge()?.peerSync
    if (!sync) return
    let cancelled = false
    void sync.getState().then((next) => {
      if (!cancelled) apply(next)
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err))
    })
    return sync.onStateChanged((next) => apply(next))
  }, [apply])

  const run = async (action: () => Promise<PeerSyncStateView>) => {
    setBusy(true)
    setError(undefined)
    try {
      apply(await action())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const sync = getBridge()?.peerSync
  const enabled = state?.enabled ?? false

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-[18px] font-semibold tracking-tight text-ink">{tr('Peers')}</h2>
            <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">{tr('Experimental')}</span>
          </div>
          <p className="mt-1 max-w-[560px] text-[13px] leading-5 text-ink-secondary">
            {tr('Pair two BotArk desktops on your LAN or Tailscale. Platform logins stay on this machine.')}
          </p>
        </div>
        <SwitchPill
          checked={enabled}
          disabled={busy || !sync}
          aria-label={tr('Peers')}
          onCheckedChange={(next) => {
            if (!sync) return
            void run(() => sync.setEnabled({ enabled: next, displayName: name.trim() || undefined }))
          }}
        />
      </div>

      {state?.disabledReason && (
        <div role="alert" className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[13px] text-status-error">
          {tr(state.disabledReason)}
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-xl border border-status-error/25 bg-status-error/8 px-3.5 py-2.5 text-[13px] text-status-error">
          {tr(error)}
        </div>
      )}

      <div className="flex items-center justify-between gap-4 rounded-2xl border border-line/70 bg-surface p-4 shadow-soft">
        <div className="min-w-0">
          <p className="text-[13px] font-medium text-ink">{tr('Send read receipts')}</p>
          <p className="mt-1 max-w-[460px] text-[12.5px] leading-5 text-ink-secondary">
            {tr('When this is off, peers are not told that you read a message.')}
          </p>
        </div>
        <SwitchPill
          checked={state?.readReceipts ?? false}
          disabled={busy || !sync || !enabled}
          aria-label={tr('Send read receipts')}
          onCheckedChange={(next) => {
            if (!sync) return
            void run(() => sync.setReadReceipts({ enabled: next }))
          }}
        />
      </div>

      <div className="grid gap-3 rounded-2xl border border-line/70 bg-surface p-4 shadow-soft">
        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink">
          {tr('Display name')}
          <input
            value={name}
            maxLength={64}
            onChange={(event) => setName(event.target.value)}
            className="h-9 rounded-xl border border-line bg-main px-3 text-[13px] font-normal text-ink outline-none focus:border-accent-600"
          />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !sync}
            onClick={() => sync && void run(() => sync.setEnabled({ enabled, displayName: name.trim() || undefined }))}
          >
            {tr('Save')}
          </Button>
          {state?.peerId && (
            <span className="font-mono text-[12px] text-ink-secondary">
              {tr('Your peer id')} {state.peerId}
            </span>
          )}
        </div>
      </div>

      <div className="grid gap-3 rounded-2xl border border-line/70 bg-surface p-4 shadow-soft md:grid-cols-2">
        <div className="flex flex-col gap-2">
          <Button size="sm" variant="primary" disabled={busy || !enabled || !sync} onClick={() => sync && void run(() => sync.createInvite())}>
            {tr('Create invite link')}
          </Button>
          {state?.inviteUri && (
            <>
              <p className="break-all font-mono text-[11px] leading-4 text-ink-secondary">{state.inviteUri}</p>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (!state.inviteUri) return
                  void navigator.clipboard.writeText(state.inviteUri).then(() => {
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  })
                }}
              >
                {copied ? <Check className="size-3.5 text-status-online" /> : <Copy className="size-3.5" />}
                {copied ? tr('Copied') : tr('Copy invite link')}
              </Button>
              {state.inviteExpiresAtSec && (
                <p className="text-[12px] text-ink-muted">
                  {tr('Invite link expires at {time}', {
                    time: new Date(state.inviteExpiresAtSec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                  })}
                </p>
              )}
            </>
          )}
        </div>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-ink">
            {tr('Paste an invite link')}
            <textarea
              value={invite}
              onChange={(event) => setInvite(event.target.value)}
              rows={3}
              className="resize-none rounded-xl border border-line bg-main px-3 py-2 font-mono text-[12px] font-normal text-ink outline-none focus:border-accent-600"
            />
          </label>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !enabled || !sync || invite.trim().length === 0}
            onClick={() => sync && void run(async () => {
              const next = await sync.acceptInvite({ uri: invite.trim() })
              setInvite('')
              return next
            })}
          >
            {tr('Pair')}
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="text-[13.5px] font-semibold text-ink">{tr('Peers')}</h3>
        {!state || state.peers.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-line/70 bg-surface/40 px-6 py-7 text-center text-[12.5px] text-ink-muted">
            {tr('No peers yet')}
          </div>
        ) : (
          <ul className="divide-y divide-line/60 overflow-hidden rounded-2xl border border-line/70 bg-surface shadow-soft">
            {state.peers.map((peer) => (
              <li key={peer.peerId} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-medium text-ink">{peer.displayName}</p>
                  <p className="font-mono text-[11px] text-ink-muted">{peer.peerId}</p>
                  <p className={cn('text-[12px]', peer.status === 'paired' ? 'text-status-online' : 'text-ink-secondary')}>
                    {statusLabel(tr, peer.status)}
                  </p>
                  {peer.safetyNumber && (
                    <p className="mt-1 font-mono text-[11px] leading-4 text-ink-secondary">
                      {tr('Safety number')} {peer.safetyNumber}
                    </p>
                  )}
                </div>
                {(peer.status === 'paired' || peer.status === 'awaiting_sas' || peer.status === 'handshaking') && (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={busy || !sync}
                    onClick={() => sync && void run(() => sync.revoke({ peerId: peer.peerId }))}
                  >
                    {tr('Revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {state?.pendingSas && sync && (
        <SasConfirmDialog
          pending={state.pendingSas}
          busy={busy}
          onConfirm={() => void run(() => sync.confirmSas({ peerId: state.pendingSas!.peerId }))}
          onReject={() => void run(() => sync.rejectSas({ peerId: state.pendingSas!.peerId }))}
        />
      )}
    </div>
  )
}
