import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { desktopNotice } from '@/lib/desktopCopy'
import { usePrefsStore } from '@/store/prefsStore'
import { useBotStore } from '@/store/botStore'
import { fetchPlatformMediaBytes, isMuseArtifactRef, MediaPreview, shouldAutoPreviewFile } from './MediaPreview'

describe('Muse chat artifact preview & download (#166)', () => {
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    useBotStore.setState({
      accounts: {
        acc_muse: { id: 'acc_muse', platformId: 'meta-muse', status: 'online', handle: '@muse', displayName: 'Muse' }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    usePrefsStore.setState({ locale: originalLocale })
  })

  it('detects pathless Muse artifact references and selects safe inline text auto-preview', () => {
    expect(isMuseArtifactRef('muse-artifact://art_123')).toBe(true)
    expect(isMuseArtifactRef('workspace/a.txt')).toBe(false)
    expect(shouldAutoPreviewFile({ kind: 'file', path: 'muse-artifact://art_123', name: '节点列表' })).toBe(true)
    expect(shouldAutoPreviewFile({ kind: 'file', path: 'workspace/report.txt' })).toBe(true)
    expect(shouldAutoPreviewFile({ kind: 'file', path: 'workspace/archive.zip' })).toBe(false)
    expect(shouldAutoPreviewFile({ kind: 'file', path: 'muse-artifact://art_9', name: 'slides.pdf' })).toBe(false)
  })

  it('fetches artifact preview bytes via previewWorkspaceFile with artifactId, name, and sessionId', async () => {
    const previewWorkspaceFile = vi.fn(async () => ({
      path: 'workspace/节点列表.txt',
      mimeType: 'text/plain',
      dataBase64: Buffer.from('http://127.0.0.1:17901 | A').toString('base64'),
      byteLength: 26
    }))
    vi.stubGlobal('window', { electron: { muse: { previewWorkspaceFile } } })

    const bytes = await fetchPlatformMediaBytes('acc_muse', {
      kind: 'file',
      path: 'muse-artifact://art_123',
      name: '节点列表',
      imageId: 'art_123',
      mimeType: 'text/plain'
    }, { sessionId: 'sess_1' })

    expect(previewWorkspaceFile).toHaveBeenCalledExactlyOnceWith('acc_muse', 'muse-artifact://art_123', {
      artifactId: 'art_123',
      name: '节点列表',
      sessionId: 'sess_1'
    })
    expect(Buffer.from(bytes!.dataBase64, 'base64').toString('utf8')).toBe('http://127.0.0.1:17901 | A')
  })

  it('renders file artifact cards with Preview and Download affordances without leaking internal URIs', () => {
    usePrefsStore.setState({ locale: 'zh' })
    const html = renderToStaticMarkup(
      createElement(MediaPreview, {
        accountId: 'acc_muse',
        parts: [{ kind: 'file', path: 'muse-artifact://art_123', name: '节点列表', imageId: 'art_123', mimeType: 'text/plain' }]
      })
    )
    expect(html).toContain('节点列表')
    expect(html).toContain('预览')
    expect(html).toContain('下载')
    expect(html).not.toContain('muse-artifact://')
  })

  it('localizes the platform-bytes-unavailable error in English', () => {
    usePrefsStore.setState({ locale: 'en' })
    expect(desktopNotice('Muse 暂未提供产物「节点列表」的文件内容下载接口，请在内置网页会话或 Muse 网页端获取'))
      .toBe('Muse does not expose downloadable file bytes for artifact “节点列表” yet. Open the built-in web session or Muse on the web to get the file.')
  })
})
