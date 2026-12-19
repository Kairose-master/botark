import { describe, expect, it, vi } from 'vitest'
import {
  MuseArtifactUnavailableError,
  buildMuseArtifactUri,
  extractArtifactCandidates,
  isSafeMuseDownloadUrl,
  parseMuseArtifactRef,
  resolveMuseArtifactFile,
  sanitizeDownloadFilename,
  selectArtifactCandidate,
  type MuseArtifactResolverDeps
} from './artifacts'
import { parseMediaParts, parseRichWidgets } from './chatExtractors'

const TXT = 'http://127.0.0.1:17901 | 节点A\nhttp://127.0.0.1:17902 | 节点B\n'

function makeDeps(overrides: Partial<MuseArtifactResolverDeps> = {}): MuseArtifactResolverDeps {
  return {
    download: false,
    request: vi.fn(async () => ({})),
    requestBinary: vi.fn(async () => {
      throw Object.assign(new Error('HTTP 404'), { status: 404 })
    }),
    httpFetch: vi.fn(async () => new Response('not found', { status: 404 })),
    ...overrides
  }
}

describe('Muse artifact reference & filename helpers (#166)', () => {
  it('parses muse-artifact URIs, workspace paths, and explicit metadata', () => {
    expect(parseMuseArtifactRef('muse-artifact://art_123', { name: '节点列表' })).toEqual({
      path: undefined, artifactId: 'art_123', name: '节点列表', mimeType: undefined, sessionId: undefined
    })
    expect(parseMuseArtifactRef(buildMuseArtifactUri({ name: '节点列表' }))).toMatchObject({ name: '节点列表' })
    expect(parseMuseArtifactRef('workspace/out/nodes.txt')).toMatchObject({ path: 'workspace/out/nodes.txt', name: 'nodes.txt' })
  })

  it('sanitizes download filenames, infers text extension, and blocks traversal/reserved names', () => {
    expect(sanitizeDownloadFilename('节点列表', 'workspace/generated/nodes_1.txt', 'text/plain')).toBe('节点列表.txt')
    expect(sanitizeDownloadFilename('../../etc/passwd', undefined, 'text/plain')).toBe('passwd.txt')
    expect(sanitizeDownloadFilename('..\\..\\evil?.txt')).toBe('evil_.txt')
    expect(sanitizeDownloadFilename('CON', undefined, 'text/plain')).toBe('_CON.txt')
    expect(sanitizeDownloadFilename('.hidden')).toBe('hidden')
    const long = sanitizeDownloadFilename(`${'文'.repeat(200)}.txt`)
    expect(Array.from(long).length).toBeLessThanOrEqual(120)
    expect(long.endsWith('.txt')).toBe(true)
  })

  it('accepts only credential-free HTTPS download URLs and blocks loopback/private hosts', () => {
    expect(isSafeMuseDownloadUrl('https://muse.ai/api/artifacts/download?id=1')).toBe(true)
    expect(isSafeMuseDownloadUrl('https://cdn.example.com/exports/nodes.txt?sig=abc')).toBe(true)
    expect(isSafeMuseDownloadUrl('http://muse.ai/insecure')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://user:pass@muse.ai/file')).toBe(false)
    expect(isSafeMuseDownloadUrl('file:///etc/passwd')).toBe(false)
    expect(isSafeMuseDownloadUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://127.0.0.1:8080/steal')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://192.168.1.5/internal')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://localhost/file')).toBe(false)
    expect(isSafeMuseDownloadUrl('https://[::1]/file')).toBe(false)
  })
})

describe('Muse artifact presentation extraction (#166)', () => {
  it('turns a pathless artifact presentation ("节点列表") into a downloadable file part instead of dropping it', () => {
    const payload = {
      display_text: '节点列表',
      presentations: [
        {
          kind: 'artifact',
          widget_id: 'w_art',
          title: '节点列表',
          data: { artifact_id: 'art_123', title: '节点列表', mime_type: 'text/plain' }
        }
      ]
    }
    expect(parseMediaParts(payload)).toEqual([
      { kind: 'file', path: 'muse-artifact://art_123', name: '节点列表', mimeType: 'text/plain', imageId: 'art_123' }
    ])
    expect(parseRichWidgets(payload)).toEqual([])
  })

  it('supports name-only generated_file widgets and keeps inline markdown documents as rich widgets', () => {
    expect(parseMediaParts({
      widgets: [{ kind: 'generated_file', widget_id: 'w2', data: { name: '节点列表' } }]
    })).toMatchObject([
      { kind: 'file', path: buildMuseArtifactUri({ name: '节点列表' }), name: '节点列表' }
    ])
    const mdPayload = {
      widgets: [{ kind: 'document', widget_id: 'w3', data: { title: 'Report', markdown: '# Hello' } }]
    }
    expect(parseMediaParts(mdPayload)).toEqual([])
    expect(parseRichWidgets(mdPayload)).toMatchObject([{ kind: 'markdown', title: 'Report', markdown: '# Hello' }])
  })
})

describe('resolveMuseArtifactFile (#166)', () => {
  it('reads direct workspace paths via fs.raw and falls back to fs.read', async () => {
    const byteLen = Buffer.byteLength(TXT, 'utf8')
    const viaRaw = makeDeps({
      requestBinary: vi.fn(async (_m, params) => ({
        status: params['_range'] ? 206 : 200,
        contentRange: params['_range'] ? `bytes 0-${byteLen - 1}/${byteLen}` : undefined,
        contentType: 'text/plain',
        body: Buffer.from(TXT, 'utf8'),
        truncated: false
      }))
    })
    const file = await resolveMuseArtifactFile('workspace/nodes.txt', viaRaw)
    expect(file.mimeType).toBe('text/plain')
    expect(Buffer.from(file.dataBase64, 'base64').toString('utf8')).toBe(TXT)

    const viaRead = makeDeps({
      request: vi.fn(async (method) => method === 'fs.read' ? { content: TXT, mime_type: 'text/plain' } : {})
    })
    const fallback = await resolveMuseArtifactFile('workspace/nodes.txt', viaRead)
    expect(Buffer.from(fallback.dataBase64, 'base64').toString('utf8')).toBe(TXT)
  })

  it('resolves pathless artifact IDs via artifacts.fetch_url presigned HTTPS URL using partition fetch', async () => {
    const httpFetch = vi.fn(async () => new Response(TXT, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' }
    }))
    const deps = makeDeps({
      download: true,
      request: vi.fn(async (method, params) => {
        if (method === 'artifacts.fetch_url') {
          expect(params).toEqual({ artifact_id: 'art_123', id: 'art_123' })
          return { ok: true, result: { download_url: 'https://cdn.muse.ai/artifacts/art_123/nodes.txt?sig=xyz' } }
        }
        return {}
      }),
      httpFetch
    })
    const file = await resolveMuseArtifactFile('muse-artifact://art_123', deps)
    expect(httpFetch).toHaveBeenCalledExactlyOnceWith('https://cdn.muse.ai/artifacts/art_123/nodes.txt?sig=xyz', { method: 'GET' })
    expect(Buffer.from(file.dataBase64, 'base64').toString('utf8')).toBe(TXT)
    expect(file.truncated).toBe(false)
  })

  it('falls back to artifacts.list and fs.list by artifact ID or session-scoped file name ("节点列表")', async () => {
    const depsById = makeDeps({
      request: vi.fn(async (method) => {
        if (method === 'artifacts.list') {
          return { artifacts: [{ id: 'art_123', name: '节点列表.txt', path: 'workspace/节点列表.txt' }] }
        }
        return {}
      }),
      requestBinary: vi.fn(async (_m, params) => {
        expect(params['path']).toBe('workspace/节点列表.txt')
        return { status: 200, contentType: 'text/plain', body: Buffer.from(TXT, 'utf8'), truncated: false }
      })
    })
    const byId = await resolveMuseArtifactFile({ artifactId: 'art_123', name: '节点列表' }, depsById)
    expect(Buffer.from(byId.dataBase64, 'base64').toString('utf8')).toBe(TXT)

    const candidates = extractArtifactCandidates({
      entries: [
        { name: '节点列表.txt', path: 'workspace/old/节点列表.txt', session_id: 'other', updated_at_ms: 100 },
        { name: '节点列表.txt', path: 'workspace/curr/节点列表.txt', session_id: 'sess_1', updated_at_ms: 50 }
      ]
    })
    expect(selectArtifactCandidate(candidates, { name: '节点列表', sessionId: 'sess_1' })?.path)
      .toBe('workspace/curr/节点列表.txt')
  })

  it('rejects path traversal before any network call and surfaces a clear error when bytes are unavailable', async () => {
    const deps = makeDeps()
    await expect(resolveMuseArtifactFile('workspace/../secret.txt', deps)).rejects.toThrow('unsafe fs path')
    expect(deps.requestBinary).not.toHaveBeenCalled()
    expect(deps.httpFetch).not.toHaveBeenCalled()

    await expect(resolveMuseArtifactFile(buildMuseArtifactUri({ artifactId: 'art_missing', name: '节点列表' }), deps))
      .rejects.toThrow(MuseArtifactUnavailableError)
    await expect(resolveMuseArtifactFile({ artifactId: 'art_missing', name: '节点列表' }, deps))
      .rejects.toThrow('Muse 暂未提供产物「节点列表」的文件内容下载接口')
  })
})
