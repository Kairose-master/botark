import { describe, expect, it } from 'vitest'
import { runIsolatedDispatch } from './bot-runner'

describe('isolated dispatch timeout', () => {
  it('aborts a hanging model call and returns a clear timeout', async () => {
    const started = Date.now()
    await expect(runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
      timeoutMs: 30,
      model: { complete: () => new Promise(() => undefined) }
    })).rejects.toThrow(/timed out/)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('cancels when the caller aborts and ignores a late model reply', async () => {
    const abort = new AbortController()
    let release: ((text: string) => void) | undefined
    const pending = new Promise<string>((resolve) => { release = resolve })
    const run = runIsolatedDispatch({
      roomId: 'room-a',
      messages: [{ roomId: 'room-a', from: 'p', body: 'hello' }],
      timeoutMs: 5_000,
      signal: abort.signal,
      model: { complete: () => pending }
    })
    abort.abort()
    await expect(run).rejects.toThrow(/cancelled/)
    release!('late')
  })
})
