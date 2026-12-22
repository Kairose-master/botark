import { useState } from 'react'
import type { DoubaoConfig } from '@shared/doubao'
import { Button } from '@/components/ui/Button'
import { StatusBadge } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { BotAccount } from '@/types'
import { DoubaoConnectForm } from './DoubaoConnectForm'

function AccountSettings({ account }: { account: BotAccount }) {
  const t = useT()
  const [initial, setInitial] = useState<DoubaoConfig | null>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action() } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }
  const store = useBotStore.getState()
  return <section className="space-y-3 rounded-xl border border-line p-4">
    <div className="flex items-center gap-2"><strong>{account.displayName}</strong><StatusBadge status={account.status} /></div>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={busy} onClick={() => void run(async () => {
        const api = getBridge()?.doubao
        if (!api) throw new Error(t('Doubao requires the desktop app'))
        setInitial(await api.config(account.id))
      })}>{t('Configure Doubao connection')}</Button>
      <Button size="sm" disabled={busy || account.pending} onClick={() => void run(() => store.connectAccount(account.id))}>
        {t('Test connection')}
      </Button>
      <Button size="sm" variant="danger" disabled={busy || account.pending} onClick={() => {
        if (window.confirm(t('Delete the saved Doubao credentials?'))) void run(async () => {
          setInitial(undefined)
          await store.signOutAccount(account.id)
        })
      }}>{t('Delete credentials')}</Button>
    </div>
    {initial !== undefined && <DoubaoConnectForm accountId={account.id} initial={initial} onSaved={async () => {
      setInitial(undefined)
      await store.connectAccount(account.id)
    }} />}
    {(error || account.statusDetail) && <p role="status" className="text-xs text-ink-secondary">{error || account.statusDetail}</p>}
  </section>
}

export function DoubaoAccountsSettingsPanel() {
  const t = useT()
  const accounts = useBotStore((s) => s.accounts)
  return <div className="space-y-3">
    <Button onClick={() => {
      useBotStore.getState().setSettingsOpen(false)
      useBotStore.getState().setAddBotOpen(true, 'doubao')
    }}>{t('Add Doubao account')}</Button>
    {Object.values(accounts).filter((account) => account.platformId === 'doubao').map((account) => <AccountSettings key={account.id} account={account} />)}
  </div>
}
