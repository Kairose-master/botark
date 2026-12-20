import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it } from 'vitest'
import { MuseChatChannel, streamChat } from './chat'
import type { MuseNativeGateway, SubscriptionHandle } from './gateway'

class SettleGateway extends EventEmitter {
  readonly cancelled: string[] = []
  /** When true, `chat.stream` stays open after the ack — the #237 hang. */
  holdStream = true
  private chatEmit?: (event: Record<string, unknown>) => void

  isReady(): boolean {
    return true
  }

  async connect(): Promise<void> {}

  async request(): Promise<unknown> {
    return { events: [] }
  }

  async subscribe(
    method: string,
    _params: Record<string, unknown>,
    onEvent: (event: Record<string, unknown>) => void,
    _signal?: AbortSignal,
    onDispatched?: () => void
  ): Promise<SubscriptionHandle> {
    if (method === 'chat.stream') {
      onDispatched?.()
      let release!: () => void
      const done = new Promise<void>((resolve) => { release = resolve })
      return {
        ack: Promise.resolve({ session_id: 'sess_1', message_id: 'usr_1' }),
        done: this.holdStream ? done : Promise.resolve(),
        cancel: () => {
          this.cancelled.push('stream')
          release()
        }
      }
    }
    this.chatEmit = onEvent
    let release!: () => void
    const done = new Promise<void>((resolve) => { release = resolve })
    return {
      ack: Promise.resolve({ ok: true }),
      done,
      cancel: () => {
        this.cancelled.push('subscribe')
        release()
      }
    }
  }

  push(name: string, payload: Record<string, unknown>, seq: number): void {
    this.chatEmit?.({
      type: 'event',
      event: name,
      seq,
      payload: { session_id: 'sess_1', ...payload }
    })
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('streamChat post-reply settle (#237)', () => {
  const channels: MuseChatChannel[] = []
  const controllers: AbortController[] = []

  afterEach(() => {
    for (const controller of controllers) controller.abort()
    for (const channel of channels) channel.stop()
    controllers.length = 0
    channels.length = 0
  })

  function startTurn(busySettleMs = 80) {
    const fake = new SettleGateway()
    const gateway = fake as unknown as MuseNativeGateway
    const channel = new MuseChatChannel(gateway)
    const controller = new AbortController()
    channels.push(channel)
    controllers.push(controller)
    const accepted = deferred()
    const updates: Array<{ text: string; done: boolean }> = []
    const turn = streamChat(gateway, channel, {
      text: 'hello', nodeId: 'dev', sessionId: 'sess_1', onAck: () => accepted.resolve()
    }, (update) => {
      updates.push({ text: update.text, done: update.done })
    }, { settleMs: 20, busySettleMs, timeoutMs: 500, signal: controller.signal })
    return { fake, accepted, updates, turn }
  }

  it('settles an idle reply without waiting for chat.stream to close', async () => {
    const run = startTurn()
    await run.accepted.promise
    run.fake.push('delta.message_done', {
      message_id: 'bot_1', status: 'completed', display_text: 'Room reply done.'
    }, 1)
    expect(run.updates.at(-1)).toMatchObject({ text: 'Room reply done.', done: true })
    await expect(run.turn).resolves.toMatchObject({ text: 'Room reply done.' })
    expect(run.fake.cancelled).toContain('stream')
  })

  it.each(['responding', 'working', 'waiting_for_subagents'] as const)(
    'settles after the busy grace when activity stays %s',
    async (activity) => {
      const run = startTurn(80)
      await run.accepted.promise
      let seq = 1
      run.fake.push('agent.status', { activity_code: activity }, seq++)
      run.fake.push('delta.message_done', {
        message_id: 'bot_1', status: 'completed', display_text: 'Room reply done.'
      }, seq++)
      expect(run.updates.some((update) => update.done && update.text === 'Room reply done.')).toBe(true)
      const heartbeats = setInterval(() => {
        run.fake.push('agent.status', { activity_code: activity }, seq++)
      }, 30)
      try {
        const outcome = await Promise.race([
          run.turn.then(() => 'settled' as const),
          wait(180).then(() => 'late' as const)
        ])
        // Repeated busy statuses must not refresh the grace, or this would still be waiting.
        expect(outcome).toBe('settled')
        await expect(run.turn).resolves.toMatchObject({ text: 'Room reply done.' })
      } finally {
        clearInterval(heartbeats)
      }
    }
  )

  it('waits out an open follow-up bubble and a tool delta before settling', async () => {
    const run = startTurn(60)
    await run.accepted.promise
    let seq = 1
    run.fake.push('agent.status', { activity_code: 'working' }, seq++)
    run.fake.push('delta.message_done', {
      message_id: 'bot_1', status: 'completed', display_text: 'First.'
    }, seq++)
    run.fake.push('delta.message_start', { message_id: 'bot_2' }, seq++)
    run.fake.push('delta.text_append', { message_id: 'bot_2', text: 'Second.' }, seq++)
    const whileOpen = await Promise.race([
      run.turn.then(() => 'settled' as const),
      wait(150).then(() => 'open' as const)
    ])
    expect(whileOpen).toBe('open')
    run.fake.push('delta.tool_start', { message_id: 'bot_2', tool_id: 'tool_1', name: 'search' }, seq++)
    run.fake.push('delta.message_done', {
      message_id: 'bot_2', status: 'completed', display_text: 'Second.'
    }, seq++)
    await expect(run.turn).resolves.toMatchObject({ text: 'First.\n\nSecond.' })
  })

  it('restarts the busy grace when a tool delta arrives after the reply bubble', async () => {
    const run = startTurn(80)
    await run.accepted.promise
    let seq = 1
    run.fake.push('agent.status', { activity_code: 'working' }, seq++)
    run.fake.push('delta.message_done', {
      message_id: 'bot_1', status: 'completed', display_text: 'Room reply done.'
    }, seq++)
    await wait(50)
    run.fake.push('delta.tool_start', { message_id: 'bot_1', tool_id: 'tool_1', name: 'search' }, seq++)
    const restarted = await Promise.race([
      run.turn.then(() => 'settled' as const),
      wait(50).then(() => 'waiting' as const)
    ])
    // The original 80ms grace would already have fired. The tool delta starts it over.
    expect(restarted).toBe('waiting')
    await expect(run.turn).resolves.toMatchObject({ text: 'Room reply done.' })
  })

  it('keeps the turn open while Muse is waiting for approval', async () => {
    const run = startTurn(40)
    await run.accepted.promise
    let seq = 1
    run.fake.push('agent.status', { activity_code: 'needs_approval' }, seq++)
    run.fake.push('delta.message_done', {
      message_id: 'bot_1', status: 'completed', display_text: 'Need a decision.'
    }, seq++)
    const waiting = await Promise.race([
      run.turn.then(() => 'settled' as const),
      wait(160).then(() => 'holding' as const)
    ])
    expect(waiting).toBe('holding')
    run.fake.push('agent.status', { activity_code: 'online' }, seq++)
    await expect(run.turn).resolves.toMatchObject({ text: 'Need a decision.' })
  })
})
