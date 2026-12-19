import type { PeerSyncPendingSas } from '@shared/peerSync'
import { Button } from '@/components/ui/Button'
import { useT } from '@/lib/i18n'

export function SasConfirmDialog({
  pending,
  busy,
  onConfirm,
  onReject
}: {
  pending: PeerSyncPendingSas
  busy: boolean
  onConfirm: () => void
  onReject: () => void
}) {
  const tr = useT()
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-ink/30 px-4" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="peer-sas-title"
        className="w-full max-w-[420px] rounded-2xl border border-line bg-surface p-5 shadow-soft"
      >
        <div className="flex items-center gap-2">
          <h2 id="peer-sas-title" className="text-[15px] font-semibold text-ink">{tr('Confirm pairing')}</h2>
          <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary">{tr('Experimental')}</span>
        </div>
        <p className="mt-2 text-[13px] leading-5 text-ink-secondary">
          {tr('Confirm this safety number on both desktops before accepting.')}
        </p>
        <p className="mt-4 text-[12px] text-ink-muted">{pending.displayName}</p>
        <p className="mt-1 font-mono text-[28px] font-semibold tracking-[0.18em] text-ink">{pending.sas}</p>
        <p className="mt-3 text-[11px] uppercase tracking-wide text-ink-muted">{tr('Safety number')}</p>
        <p className="mt-1 font-mono text-[13px] leading-6 text-ink">{pending.safetyNumber}</p>
        <p className="mt-3 text-[12px] text-ink-secondary">{tr('SAS')}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button size="sm" variant="danger" disabled={busy} onClick={onReject}>{tr('Reject')}</Button>
          <Button size="sm" variant="primary" disabled={busy} onClick={onConfirm}>{tr('Confirm pairing')}</Button>
        </div>
      </div>
    </div>
  )
}
