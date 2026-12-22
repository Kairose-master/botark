import { create } from 'zustand'

export type WatchTarget =
  | { kind: 'bot'; botId: string; accountId: string; name: string }
  | { kind: 'room'; roomId: string; name: string }

export interface WatchEntry {
  key: string
  target: WatchTarget
  armedAt: number
  /** Transcript/room markers captured when armed so only new progress fires the one-shot watch. */
  baselineReplyId?: string
  baselineFinalId?: string
  baselineError?: string
}

export function watchKeyFor(target: WatchTarget): string {
  return target.kind === 'bot' ? `bot:${target.botId}` : `room:${target.roomId}`
}

interface WatchStoreState {
  watches: Record<string, WatchEntry>
  arm: (target: WatchTarget, baseline?: Omit<WatchEntry, 'key' | 'target' | 'armedAt'>) => void
  toggle: (target: WatchTarget, baseline?: Omit<WatchEntry, 'key' | 'target' | 'armedAt'>) => boolean
  disarm: (key: string) => void
  take: (key: string) => WatchEntry | undefined
}

export const useWatchStore = create<WatchStoreState>()((set, get) => ({
  watches: {},

  arm: (target, baseline) => {
    const key = watchKeyFor(target)
    set((state) => {
      const next = Object.assign(Object.create(null), state.watches) as Record<string, WatchEntry>
      Object.defineProperty(next, key, {
        value: { key, target, armedAt: Date.now(), ...baseline },
        writable: true,
        enumerable: true,
        configurable: true
      })
      return { watches: next }
    })
  },

  toggle: (target, baseline) => {
    const key = watchKeyFor(target)
    if (Object.hasOwn(get().watches, key)) {
      get().disarm(key)
      return false
    }
    get().arm(target, baseline)
    return true
  },

  disarm: (key) =>
    set((state) => {
      if (!Object.hasOwn(state.watches, key)) return state
      const next = { ...state.watches }
      delete next[key]
      return { watches: next }
    }),

  take: (key) => {
    const current = get().watches
    if (!Object.hasOwn(current, key)) return undefined
    const entry = current[key]!
    get().disarm(key)
    return entry
  }
}))

export const selectIsWatched =
  (key: string) =>
  (state: Pick<WatchStoreState, 'watches'>): boolean =>
    Object.hasOwn(state.watches, key)
