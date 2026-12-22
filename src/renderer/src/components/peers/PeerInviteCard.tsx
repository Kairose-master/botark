import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { formatInviteCountdown, inviteSecondsLeft } from '@/lib/peerInvite'

interface PeerInviteCardProps {
  token: string
  expiresAt: number
  className?: string
}

/** This desktop's invite: QR, copy button, and time left. An expired invite is hidden, not shown as usable. */
export function PeerInviteCard({ token, expiresAt, className }: PeerInviteCardProps) {
  const tr = useT()
  const [qr, setQr] = useState('')
  const [secondsLeft, setSecondsLeft] = useState(() => inviteSecondsLeft(expiresAt))
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    let cancelled = false
    setQr('')
    setCopyState('idle')
    void QRCode.toDataURL(token, {
      errorCorrectionLevel: 'M',
      margin: 1,
      width: 220,
      color: { dark: '#0f172a', light: '#ffffff' }
    }).then((url) => {
      if (!cancelled) setQr(url)
    }).catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [token])

  useEffect(() => {
    const tick = () => {
      const left = inviteSecondsLeft(expiresAt)
      setSecondsLeft(left)
      if (left === 0) clearInterval(timer)
    }
    const timer = setInterval(tick, 1000)
    tick()
    return () => clearInterval(timer)
  }, [expiresAt])

  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = setTimeout(() => setCopyState('idle'), 1600)
    return () => clearTimeout(timer)
  }, [copyState])

  if (secondsLeft === 0) {
    return <p className={cn('text-[12px] text-ink-secondary', className)}>{tr('This invite expired. Create a new one.')}</p>
  }

  const copy = () => {
    const written = navigator.clipboard?.writeText(token) ?? Promise.reject(new Error('Clipboard unavailable'))
    void written.then(
      () => setCopyState('copied'),
      () => setCopyState('failed')
    )
  }

  return (
    <div className={cn('flex w-[220px] flex-col items-center gap-2', className)}>
      {qr && <img src={qr} alt={tr('Peer invite QR')} className="size-[220px] rounded-xl bg-white p-2" />}
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <span className="text-[12px] text-ink-secondary tabular-nums">
          {tr('Expires in {time}', { time: formatInviteCountdown(secondsLeft) })}
        </span>
        <Button size="sm" onClick={copy}>{copyState === 'copied' ? tr('Copied') : tr('Copy invite')}</Button>
      </div>
      {copyState === 'failed' && (
        <p className="text-[12px] text-status-error">{tr('Could not copy the invite')}</p>
      )}
    </div>
  )
}
