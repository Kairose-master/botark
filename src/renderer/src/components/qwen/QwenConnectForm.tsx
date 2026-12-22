import { desktopNotice, useDesktopLocale } from '@/lib/desktopCopy'
import { useState } from 'react'
import { QWEN_MODEL, type QwenConfig, type QwenModel, type QwenRegion } from '@shared/qwen'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { useT } from '@/lib/i18n'

export const qwenField = 'mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink'

export function QwenConnectForm({ accountId, initial, onSaved }: {
  accountId: string
  initial?: QwenConfig | null
  onSaved: () => void | Promise<void>
}) {
  useDesktopLocale()
  const t = useT()
  const [apiKey, setKey] = useState('')
  const [region, setRegion] = useState<QwenRegion>(initial?.region ?? 'cn')
  const [model, setModel] = useState(initial?.model ?? QWEN_MODEL)
  const [instruction, setInstruction] = useState(initial?.systemInstruction ?? '')
  const [models, setModels] = useState<QwenModel[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const run = async (save: boolean) => {
    setBusy(true)
    setError('')
    try {
      const api = getBridge()?.qwen
      if (!api) throw new Error(t('Qwen requires the desktop app'))
      const draft = { apiKey: apiKey || undefined, region, model, systemInstruction: instruction }
      if (save) {
        await api.configure(accountId, draft)
        setKey('')
        await onSaved()
      } else {
        const items = await api.verifyAndListModels(accountId, draft)
        setModels(items)
        if (!items.some((item) => item.id === model)) setModel(items[0]!.id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return <fieldset disabled={busy} className="space-y-3 py-2 text-sm text-ink-secondary">
    <label className="block">API Key
      <input className={qwenField} type="password" autoComplete="off" spellCheck={false}
        value={apiKey} placeholder={initial ? t('Keep saved API key') : 'API Key'}
        onChange={(e) => { setKey(e.target.value); setModels([]) }} />
    </label>
    <a className="text-accent-600 hover:underline" href="https://dashscope.console.aliyun.com/apiKey" target="_blank" rel="noreferrer">
      {t('Get a key from Alibaba DashScope')}
    </a>
    <label className="block">{t('DashScope region')}
      <Select aria-label={t('DashScope region')} value={region} onValueChange={(value) => { setRegion(value as QwenRegion); setModels([]) }}
        options={[
          { value: 'cn', label: t('China (DashScope)'), description: 'dashscope.aliyuncs.com' },
          { value: 'intl', label: t('International (DashScope)'), description: 'dashscope-intl.aliyuncs.com' }
        ]} />
    </label>
    <Button size="sm" disabled={busy || (!apiKey.trim() && !initial)} onClick={() => void run(false)}>
      {t('Test and load models')}
    </Button>
    {models.length > 0 && <>
      <Select aria-label={t('Model')} value={model} onValueChange={setModel}
        options={models.map((item) => ({ value: item.id, label: item.label, description: item.id }))} />
      <label className="block">{t('System instruction')}
        <textarea className={qwenField} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      </label>
      <Button variant="primary" disabled={busy} onClick={() => void run(true)}>{t('Save')}</Button>
    </>}
    {error && <p role="alert" className="text-status-error">{desktopNotice(error)}</p>}
  </fieldset>
}
