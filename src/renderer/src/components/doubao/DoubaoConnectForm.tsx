import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useState } from 'react'
import { DOUBAO_MODEL, DOUBAO_MODELS, type DoubaoConfig } from '@shared/doubao'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'

export const doubaoField = 'mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink'

export function DoubaoConnectForm({ accountId, initial, onSaved }: {
  accountId: string
  initial?: DoubaoConfig | null
  onSaved: () => void | Promise<void>
}) {
  useDesktopLocale()
  const t = useT()
  const [apiKey, setKey] = useState('')
  const [model, setModel] = useState(initial?.model ?? DOUBAO_MODEL)
  const [instruction, setInstruction] = useState(initial?.systemInstruction ?? '')
  const [verified, setVerified] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (save: boolean) => {
    setBusy(true)
    setError('')
    try {
      const api = getBridge()?.doubao
      if (!api) throw new Error(t('Doubao requires the desktop app'))
      const draft = { apiKey: apiKey || undefined, model, systemInstruction: instruction }
      if (save) {
        await api.configure(accountId, draft)
        setKey('')
        await onSaved()
      } else {
        await api.verifyAndListModels(accountId, draft)
        setVerified(true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return <fieldset disabled={busy} className="space-y-3 py-2 text-sm text-ink-secondary">
    <label className="block">API Key
      <input className={doubaoField} type="password" autoComplete="off" spellCheck={false}
        value={apiKey} placeholder={initial ? t('Keep saved API key') : 'API Key'}
        onChange={(e) => { setKey(e.target.value); setVerified(false) }} />
    </label>
    <a className="text-accent-600 hover:underline" href="https://ark.volcengine.com/region:cn-beijing/apikey" target="_blank" rel="noreferrer">
      {t('Get a key from Volcengine Ark')}
    </a>
    <label className="block">{t('Model')}
      <Select aria-label={t('Model')} value={model} onValueChange={(value) => { setModel(value); setVerified(false) }}
        options={DOUBAO_MODELS.map((item) => ({ value: item.id, label: item.label, description: item.id }))} />
    </label>
    <p className="text-xs">{t('Activate the model in the Ark console before testing.')}</p>
    <Button size="sm" disabled={busy || (!apiKey.trim() && !initial)} onClick={() => void run(false)}>
      {t('Test connection')}
    </Button>
    {verified && <>
      <label className="block">{t('System instruction')}
        <textarea className={doubaoField} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      </label>
      <Button variant="primary" disabled={busy} onClick={() => void run(true)}>{t('Save')}</Button>
    </>}
    {error && <p role="alert" className="text-status-error">{desktopNotice(error)}</p>}
  </fieldset>
}
