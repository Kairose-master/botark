import { describe, expect, it } from 'vitest'
import {
  canonicalMediaPath,
  isSameMediaPart,
  mediaPartIdentity,
  preferredMediaPath,
  stripUrlSignatureParams
} from './mediaIdentity'

describe('shared/mediaIdentity', () => {
  it('ignores rotating Azure SAS / oaiusercontent signature params while keeping distinct files separate', () => {
    const first = 'https://files.oaiusercontent.com/file-1/pelican-ride.html?st=2026-12-16T08%3A00%3A00Z&se=2026-12-16T12%3A00%3A00Z&sp=r&sv=2024-08-04&sr=b&rscd=attachment%3B%20filename%3Dpelican-ride.html&skoid=oid-1&sktid=tid-1&skt=2026-12-16T08%3A00%3A00Z&ske=2026-12-16T12%3A00%3A00Z&sks=b&skv=2024-08-04&sig=AAA%2F111%3D'
    const rotated = 'https://files.oaiusercontent.com/file-1/pelican-ride.html?sig=BBB%2F222%3D&se=2026-12-16T13%3A00%3A00Z&st=2026-12-16T09%3A00%3A00Z&sv=2024-08-04&sp=r&sr=b'
    const other = rotated.replace('file-1/pelican-ride.html', 'file-2/other.html')
    expect(stripUrlSignatureParams(first)).toBe('https://files.oaiusercontent.com/file-1/pelican-ride.html')
    expect(stripUrlSignatureParams(rotated)).toBe('https://files.oaiusercontent.com/file-1/pelican-ride.html')
    expect(isSameMediaPart({ path: first }, { path: rotated })).toBe(true)
    expect(isSameMediaPart({ path: rotated }, { path: other })).toBe(false)
    expect(mediaPartIdentity({ path: first })).toBe(mediaPartIdentity({ path: rotated }))
  })

  it('strips S3, GCS, CloudFront, and ChatGPT signed params while preserving resource query params', () => {
    const s3a = 'https://bucket.s3.amazonaws.com/exports/report.html?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=cred1&X-Amz-Date=20261216T080000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=sig1&response-content-disposition=attachment'
    const s3b = 'https://bucket.s3.amazonaws.com/exports/report.html?response-content-disposition=attachment&X-Amz-Signature=sig2&X-Amz-Date=20261216T090000Z&X-Amz-Expires=900'
    expect(stripUrlSignatureParams(s3a)).toBe('https://bucket.s3.amazonaws.com/exports/report.html')
    expect(stripUrlSignatureParams(s3b)).toBe('https://bucket.s3.amazonaws.com/exports/report.html')

    expect(stripUrlSignatureParams('https://storage.googleapis.com/bucket/a.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=c&X-Goog-Date=d&X-Goog-Expires=600&X-Goog-SignedHeaders=host&X-Goog-Signature=s'))
      .toBe('https://storage.googleapis.com/bucket/a.png')
    expect(stripUrlSignatureParams('https://cdn.cloudfront.net/a.pdf?Expires=1&Signature=s&Key-Pair-Id=k'))
      .toBe('https://cdn.cloudfront.net/a.pdf')

    const estuaryA = 'https://chatgpt.com/backend-api/estuary/content?sig=one&id=file_a&expires=100'
    const estuaryB = 'https://chatgpt.com/backend-api/estuary/content?id=file_a&expires=200&sig=two'
    const estuaryOther = 'https://chatgpt.com/backend-api/estuary/content?id=file_b&expires=200&sig=two'
    expect(stripUrlSignatureParams(estuaryA)).toBe('https://chatgpt.com/backend-api/estuary/content?id=file_a')
    expect(stripUrlSignatureParams(estuaryB)).toBe('https://chatgpt.com/backend-api/estuary/content?id=file_a')
    expect(isSameMediaPart({ path: estuaryB }, { path: estuaryOther })).toBe(false)
  })

  it('leaves unsigned query-param URLs and non-HTTP media refs untouched', () => {
    const cases = [
      'https://app.hark.com/api/files/file-id?download=1',
      'https://example.com/doc.html?page=1&version=2',
      'https://example.com/download?token=file-a',
      'https://example.com/download?id=7',
      'workspace/output/chart.png',
      'dotfile://file_123',
      'grokatt://report.pdf',
      'data:image/png;base64,AAAA'
    ]
    for (const raw of cases) expect(stripUrlSignatureParams(raw)).toBe(raw)
    expect(isSameMediaPart({ path: cases[0]! }, { path: 'https://app.hark.com/api/files/file-id?download=0' })).toBe(false)
    expect(isSameMediaPart({ path: cases[1]! }, { path: 'https://example.com/doc.html?page=2&version=2' })).toBe(false)
    expect(isSameMediaPart({ path: cases[2]! }, { path: 'https://example.com/download?token=file-b' })).toBe(false)
  })

  it('matches by stable file id across dotfile:// and signed HTTPS refs', () => {
    const local = { path: 'dotfile://file_123', imageId: 'file_123' }
    const remote = { path: 'https://files.oaiusercontent.com/file_123/a.html?sig=rotated&se=999', imageId: 'file_123' }
    const different = { path: 'dotfile://file_456', imageId: 'file_456' }
    expect(isSameMediaPart(local, remote)).toBe(true)
    expect(isSameMediaPart(local, different)).toBe(false)
    expect(mediaPartIdentity({ path: '', imageId: 'file_123', name: 'a.html' })).toBe('id:file_123')
    expect(mediaPartIdentity({ path: '', name: 'a.html' })).toBe('a.html')
  })

  it('canonicalizes Muse workspace, fs/raw, VM home, and signed URLs to one identity (#169)', () => {
    const variants = [
      'workspace/generated/park.png',
      '/workspace/generated/park.png',
      'fs/raw/workspace/generated/park.png',
      '/fs/raw/workspace/generated/park.png',
      '/home/muse/workspace/generated/park.png',
      'file:///home/muse/workspace/generated/park.png',
      'https://muse.ai/fs/raw/workspace/generated/park.png?sig=rotated-1&expires=100',
      'https://muse.ai/fs/raw/workspace/generated/park.png?sig=rotated-2&expires=200'
    ]
    for (const raw of variants) {
      expect(canonicalMediaPath(raw)).toBe('workspace/generated/park.png')
      expect(isSameMediaPart({ path: variants[0]! }, { path: raw })).toBe(true)
      expect(mediaPartIdentity({ path: raw })).toBe('workspace/generated/park.png')
    }
    expect(isSameMediaPart({ path: 'workspace/generated/park.png' }, { path: 'workspace/generated/park-2.png' })).toBe(false)
    expect(preferredMediaPath(variants[6]!, 'workspace/generated/park.png')).toBe('workspace/generated/park.png')
    expect(preferredMediaPath('workspace/generated/park.png', variants[6]!)).toBe('workspace/generated/park.png')
    expect(preferredMediaPath('https://files.oaiusercontent.com/a.html?sig=1', 'https://files.oaiusercontent.com/a.html?sig=2'))
      .toBe('https://files.oaiusercontent.com/a.html?sig=2')
  })

  it('matches percent-encoded Muse fs/raw URLs against decoded CJK workspace paths and normalizes data URIs', () => {
    expect(canonicalMediaPath('https://muse.ai/fs/raw/workspace/%E5%85%AC%E5%9B%AD.png?sig=s&se=1'))
      .toBe('workspace/公园.png')
    expect(isSameMediaPart(
      { path: 'https://muse.ai/fs/raw/workspace/%E5%85%AC%E5%9B%AD.png?sig=s&se=1' },
      { path: '/home/muse/workspace/公园.png' }
    )).toBe(true)
    expect(isSameMediaPart(
      { path: 'data:image/png;base64,iVBORw0KGgo\nAAAA' },
      { path: 'data:image/png;base64,iVBORw0KGgoAAAA' }
    )).toBe(true)
  })
})
